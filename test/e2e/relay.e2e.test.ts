/**
 * UNSAFE TEST KEYS. A private send relayed end to end on a local Anvil chain: the contracts deployed as on a live chain
 * (proxies, reserve beacon, Governance, registry with its relay router and fee forwarder), except for the UNSAFE verifier,
 * mock tokens and a fixed-price swap venue; this relayer service in its own process with Anvil account 5 as its hot
 * wallet, registered and staked with the operator CLI; Alice's wallet built with @moor/shielded and sent through the
 * relayer with RelayClient. Then two failovers against a broken relayer, the second one at a higher fee the user
 * confirms, a declined fee increase, a Private Swap, and fees taken out of the amount by a wallet that holds no native
 * coin in the pool (ADR-0049). Run with `pnpm test:e2e`.
 */
import { createServer } from 'node:http';
import type { Server } from 'node:http';

import { moorPoolAbi, moorRelayAbi, moorRelayersAbi, moorReserveAbi } from '@moor/contracts';
import {
  KEY_ROOT_MESSAGE,
  MemoryStore,
  NATIVE_FEE_KEY,
  RelayClient,
  Scanner,
  TransactionBuilder,
  accountImplementationOf,
  depositFeeOf,
  enteredFor,
  deriveShieldedKeys,
  encodeAddress,
  evmChain,
  keyRootFromSignature,
  moorFeeOf,
  newPaymentAddress,
  poolReader,
  readPoolContext,
  releaseProver,
  rpcEventSource,
  snarkjsProver,
  tokenAssetId,
  walletSubmitter,
} from '@moor/shielded';
import type {
  FeeForwarderRef,
  FeeIncrease,
  PoolContext,
  Prover,
  RelayProgress,
  RelayerListing,
  ShieldedKeys,
} from '@moor/shielded';
import {
  createPublicClient,
  createWalletClient,
  http,
  encodePacked,
  erc20Abi,
  getAddress,
  parseAbi,
  parseEther,
  parseEventLogs,
  toHex,
  zeroAddress,
} from 'viem';
import type { Account, Address, Chain, Hex, PublicClient, Transport, WalletClient } from 'viem';
import { mnemonicToAccount, privateKeyToAccount } from 'viem/accounts';
import { foundry } from 'viem/chains';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { connect, register, relayerState } from '../../src/registry';
import { deployPool, deployRegistry } from './deploy';
import {
  forgeBuild,
  forgeBytecode,
  startAnvil,
  startRelayer,
  unsafeProvingArtifacts,
} from './local-chain';
import type { Process } from './local-chain';

type Wallet = WalletClient<Transport, Chain, Account>;

/** Anvil's well-known development mnemonic; these accounts exist only on a local node. */
const ANVIL_MNEMONIC = 'test test test test test test test test test test test junk';
const USDC_UNIT = 1_000_000n;
const STAKE_UNIT = 10n ** 18n;
const MIN_STAKE = 100n * STAKE_UNIT;
const STAKE_SUPPLY = 1_000n * MIN_STAKE;
/** Above the minimum, so that the stake each relayed transaction burns does not delist a relayer. */
const STAKE = 2n * MIN_STAKE;
/** A tenth of each relayer fee, paid in stake at one stake token per native coin. */
const BURN_BPS = 1_000;
const SEVEN_DAYS = 7n * 24n * 3600n;
const RELAYER_FEE = parseEther('0.003');
const CHEAP_FEE = parseEther('0.002');

const mintAbi = [
  {
    type: 'function',
    name: 'mint',
    inputs: [
      { name: 'to', type: 'address' },
      { name: 'amount', type: 'uint256' },
    ],
    outputs: [],
    stateMutability: 'nonpayable',
  },
] as const;

let anvil: Process;
let relayerProcess: Process | undefined;
let broken:
  { server: Server; url: string; mode: 'error' | 'silent'; fee: bigint; posts: number } | undefined;
let client: PublicClient;
let wallets: Wallet[];
let pool: PoolContext;
let usdc: Address;
let registry: Address;
let router: Address;
let weth: Address;
let forwarder: FeeForwarderRef;
let prover: Prover;

function privateKeyOf(index: number): Hex {
  const key = mnemonicToAccount(ANVIL_MNEMONIC, { addressIndex: index }).getHdKey().privateKey;
  if (!key) throw new Error('no key');
  return toHex(key);
}

async function deploy(bytecode: Hex): Promise<Address> {
  const hash = await wallets[0]!.deployContract({ abi: [], bytecode });
  const receipt = await client.waitForTransactionReceipt({ hash });
  if (receipt.status !== 'success' || !receipt.contractAddress)
    throw new Error('deployment failed');
  return getAddress(receipt.contractAddress);
}

/** TEST ONLY router and WETH9 of moor-core's PrivateSwapMocks.sol: a fixed 1 ETH = 3,000 USDC, from its own balance. */
const swapMockAbi = parseAbi([
  'function setRate(address tokenIn, address tokenOut, uint256 numerator, uint256 denominator)',
  'function deposit() payable',
  'function transfer(address to, uint256 amount) returns (bool)',
]);

async function call(
  address: Address,
  functionName: 'setRate' | 'deposit' | 'transfer',
  args: readonly unknown[],
  value = 0n,
) {
  await client.waitForTransactionReceipt({
    hash: await wallets[0]!.writeContract({
      address,
      abi: swapMockAbi,
      functionName,
      args,
      value,
    } as never),
  });
}

async function deploySwapVenue(): Promise<{ weth: Address; swapRouter: Address }> {
  const weth = await deploy(forgeBytecode('PrivateSwapMocks.sol', 'MockWETH9'));
  const swapRouter = await deploy(forgeBytecode('PrivateSwapMocks.sol', 'MockSwapRouter02'));
  await call(swapRouter, 'setRate', [weth, usdc, 3_000n * USDC_UNIT, 10n ** 18n]);
  await call(swapRouter, 'setRate', [usdc, weth, 10n ** 18n, 3_000n * USDC_UNIT]);
  await mint(usdc, swapRouter, 1_000_000n * USDC_UNIT);
  await call(weth, 'deposit', [], parseEther('100'));
  await call(weth, 'transfer', [swapRouter, parseEther('100')]);
  return { weth, swapRouter };
}

async function mint(token: Address, to: Address, amount: bigint) {
  await client.waitForTransactionReceipt({
    hash: await wallets[0]!.writeContract({
      address: token,
      abi: mintAbi,
      functionName: 'mint',
      args: [to, amount],
    }),
  });
}

async function signIn(wallet: Wallet): Promise<ShieldedKeys> {
  const signature = await wallet.signMessage({ message: KEY_ROOT_MESSAGE });
  return deriveShieldedKeys(keyRootFromSignature(signature), evmChain(foundry.id));
}

function scannerFor(keys: ShieldedKeys): Promise<Scanner> {
  return Scanner.open({
    confirmations: 0n,
    keys,
    domain: pool.domain,
    source: rpcEventSource(client, pool.address),
    store: new MemoryStore(),
  });
}

/**
 * What the app does: active relayers from the registry, the URL and stake each registered, and the fees it publishes.
 */
async function relayersFromRegistry(): Promise<RelayerListing[]> {
  const active = await client.readContract({
    address: registry,
    abi: moorRelayersAbi,
    functionName: 'activeRelayers',
    args: [0n, 50n],
  });
  return Promise.all(
    active.map(async (address) => {
      const { url } = await client.readContract({
        address: registry,
        abi: moorRelayersAbi,
        functionName: 'relayerInfo',
        args: [address],
      });
      const doc = (await (await fetch(`${url}/fees`)).json()) as {
        version: number;
        fees: Record<string, Record<string, string>>;
      };
      expect(doc.version).toBe(1);
      const feeByChain = Object.fromEntries(
        Object.entries(doc.fees).map(([chain, fees]) => [
          chain,
          Object.fromEntries(Object.entries(fees).map(([token, fee]) => [token, BigInt(fee)])),
        ]),
      );
      return { address, url, feeByChain };
    }),
  );
}

/** A relayer that is listed and staked, quotes `fee`, and answers every relay with HTTP 500, or never answers at all. */
async function startBrokenRelayer(): Promise<NonNullable<typeof broken>> {
  const state = {
    server: undefined as unknown as Server,
    url: '',
    mode: 'error' as 'error' | 'silent',
    fee: RELAYER_FEE,
    posts: 0,
  };
  state.server = createServer((req, res) => {
    if (req.url?.endsWith('/fees')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          version: 1,
          fees: { [foundry.id]: { [NATIVE_FEE_KEY]: state.fee.toString() } },
        }),
      );
      return;
    }
    // Wallets knock before they hand anything over; this one is up, and breaks on the transaction.
    if (req.url?.endsWith('/health')) {
      res.writeHead(200).end();
      return;
    }
    req.resume();
    state.posts++;
    if (state.mode === 'silent') return;
    res.writeHead(500, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { code: 'internal', message: 'broken on purpose' } }));
  });
  await new Promise<void>((resolve) => state.server.listen(0, '127.0.0.1', resolve));
  const address = state.server.address();
  if (typeof address !== 'object' || !address) throw new Error('no port');
  state.url = `http://127.0.0.1:${address.port}`;
  return state;
}

async function nativeBalance(address: Address) {
  return client.getBalance({ address });
}

async function stakeOf(relayer: Address): Promise<bigint> {
  const { staked } = await client.readContract({
    address: registry,
    abi: moorRelayersAbi,
    functionName: 'relayerInfo',
    args: [relayer],
  });
  return staked;
}

async function nativeReserveFees(): Promise<bigint> {
  const reserve = await client.readContract({
    address: pool.address,
    abi: moorPoolAbi,
    functionName: 'reserveOf',
    args: [zeroAddress],
  });
  return client.readContract({
    address: reserve,
    abi: moorReserveAbi,
    functionName: 'accruedFees',
  });
}

describe('relayed private send on a local chain (UNSAFE test keys)', () => {
  beforeAll(async () => {
    prover = snarkjsProver(unsafeProvingArtifacts());
    forgeBuild();
    anvil = await startAnvil();
    const transport = http(anvil.url);
    client = createPublicClient({ chain: foundry, transport, pollingInterval: 100 });
    const accounts = await createWalletClient({ chain: foundry, transport }).getAddresses();
    wallets = accounts.map((address) =>
      createWalletClient({ account: address, chain: foundry, transport }),
    );
    expect(mnemonicToAccount(ANVIL_MNEMONIC, { addressIndex: 5 }).address).toBe(accounts[5]);

    const verifier = await deploy(
      forgeBytecode('JoinSplitVerifier_UNSAFE_TEST_KEYS.sol', 'JoinSplitVerifier_UNSAFE_TEST_KEYS'),
    );
    usdc = await deploy(forgeBytecode('MockTokens.sol', 'MockERC20'));
    const venue = await deploySwapVenue();
    weth = venue.weth;
    const deployed = await deployPool(deploy, accounts[0]!, {
      verifier,
      nativeDepositCap: parseEther('100'),
      tokens: [usdc],
      tokenDepositCaps: [1_000_000n * USDC_UNIT],
      maxRelayerFee: parseEther('0.01'),
      maxRefund: parseEther('0.001'),
      swapRouter: venue.swapRouter,
      wrappedNative: weth,
      // No sanctions oracle on the local chain (ADR-0037).
      sanctionsOracle: zeroAddress,
    });
    pool = await readPoolContext(client, deployed.pool);
    const stakeToken = await deploy(forgeBytecode('GovernanceMocks.sol', 'MockGovernanceToken'));
    await client.waitForTransactionReceipt({
      hash: await wallets[0]!.writeContract({
        address: stakeToken,
        abi: parseAbi(['function mintSupply(address to, uint256 amount)']),
        functionName: 'mintSupply',
        args: [accounts[0]!, STAKE_SUPPLY],
      }),
    });
    const listing = await deployRegistry(deploy, {
      pool: pool.address,
      governance: deployed.governance,
      stakeToken,
      unstakeDelay: SEVEN_DAYS,
      burnBps: BURN_BPS,
      swapRouter: venue.swapRouter,
      wrappedNative: weth,
    });
    registry = listing.registry;
    router = await client.readContract({
      address: registry,
      abi: moorRelayersAbi,
      functionName: 'router',
    });
    forwarder = {
      address: listing.forwarder,
      accountImplementation: accountImplementationOf(listing.forwarder),
      wrappedNative: weth,
    };
    await mint(usdc, accounts[1]!, 5_000n * USDC_UNIT);
    await mint(usdc, accounts[3]!, 1_000n * USDC_UNIT);
    await mint(stakeToken, accounts[5]!, STAKE);
    await mint(stakeToken, accounts[6]!, STAKE);

    relayerProcess = await startRelayer({
      RELAYER_CHAINS: String(foundry.id),
      RELAYER_31337_RPC_URL: anvil.url,
      RELAYER_31337_POOLS: pool.address,
      RELAYER_31337_ROUTER: router,
      RELAYER_31337_FEE: RELAYER_FEE.toString(),
      RELAYER_31337_MAX_GAS_PRICE: parseEther('0.0000001').toString(),
      RELAYER_PRIVATE_KEY: privateKeyOf(5),
      RELAYER_LOG_LEVEL: 'debug',
    });
    broken = await startBrokenRelayer();

    // Both operators list themselves with the CLI's register (approve, then register with the stake).
    const operator = await connect(http(anvil.url), registry, privateKeyToAccount(privateKeyOf(5)));
    await register(operator, relayerProcess.url, STAKE);
    const brokenOperator = await connect(
      http(anvil.url),
      registry,
      privateKeyToAccount(privateKeyOf(6)),
    );
    await register(brokenOperator, broken.url, STAKE);
  });

  afterAll(async () => {
    await releaseProver();
    relayerProcess?.stop();
    if (broken) {
      broken.server.closeAllConnections();
      broken.server.close();
    }
    anvil?.stop();
  });

  it("relays Alice's private send: the relayer pays the gas and earns the fee, the reserve accrues the MOOR fee", async () => {
    const hotWallet = wallets[5]!.account.address;
    const state = await relayerState({ client, registry }, hotWallet);
    expect(state).toMatchObject({
      registered: true,
      active: true,
      staked: STAKE,
      url: relayerProcess!.url,
    });

    const health = (await (await fetch(`${relayerProcess!.url}/health`)).json()) as Record<
      string,
      unknown
    >;
    expect(health).toMatchObject({ status: 'ok', relayer: hotWallet });

    const [aliceWallet, bobWallet] = [wallets[1]!, wallets[2]!];
    const alice = await signIn(aliceWallet);
    const bob = await signIn(bobWallet);
    const aliceScanner = await scannerFor(alice);
    const alicePool = new TransactionBuilder({ keys: alice, pool, scanner: aliceScanner, prover });
    const selfSubmit = walletSubmitter(aliceWallet, client);
    const usdcAsset = tokenAssetId(pool.chain, usdc);

    await selfSubmit.submit(
      await alicePool.deposit({ token: zeroAddress, amount: parseEther('1') }),
    );
    await selfSubmit.submit(await alicePool.deposit({ token: usdc, amount: 1_000n * USDC_UNIT }));
    await aliceScanner.sync();
    const depositedEth = parseEther('1') - depositFeeOf(parseEther('1'));
    const depositedUsdc = 1_000n * USDC_UNIT - depositFeeOf(1_000n * USDC_UNIT);
    expect(aliceScanner.balance(pool.feeAsset)).toBe(depositedEth);

    // Only the real relayer this time, the way the app lists it from the registry.
    const listed = await relayersFromRegistry();
    expect(listed.map((r) => r.address)).toEqual([hotWallet, wallets[6]!.account.address]);
    const real = listed.filter((r) => r.address === hotWallet);

    const bobAddress = encodeAddress(newPaymentAddress(bob));
    const balanceBefore = await nativeBalance(hotWallet);
    const reserveBefore = await nativeReserveFees();
    const events: RelayProgress['type'][] = [];
    // What the app would pass: its own RPC to check outcomes, and http allowed only because this is localhost.
    const onChain = {
      chainId: foundry.id,
      pool: poolReader(client, pool.address, router),
      allowHttp: true,
    };
    const result = await new RelayClient({
      ...onChain,
      relayers: real,
      onProgress: (e) => events.push(e.type),
    }).submit({
      prepare: (relay) =>
        alicePool.send({ to: bobAddress, token: usdc, amount: 250n * USDC_UNIT, relay }),
      release: (tx) => alicePool.release(tx),
    });
    expect(events).toEqual(['preparing', 'sending', 'submitted', 'confirmed']);

    const receipt = await client.getTransactionReceipt({ hash: result.txHash });
    expect(receipt.status).toBe('success');
    expect(receipt.from.toLowerCase()).toBe(hotWallet.toLowerCase());
    expect(receipt.from.toLowerCase()).not.toBe(aliceWallet.account.address.toLowerCase());
    expect(receipt.to?.toLowerCase()).toBe(router.toLowerCase());

    const { relayerFee } = result.tx.fees;
    expect(relayerFee).toBe(RELAYER_FEE);
    const gasCost = receipt.gasUsed * receipt.effectiveGasPrice;
    expect((await nativeBalance(hotWallet)) - balanceBefore).toBe(relayerFee - gasCost);
    const burn = (RELAYER_FEE * BigInt(BURN_BPS)) / 10_000n;
    expect(await stakeOf(hotWallet)).toBe(STAKE - burn);
    // No MOOR fee on the relayer fee (ADR-0033 F1).
    expect((await nativeReserveFees()) - reserveBefore).toBe(0n);

    const bobScanner = await scannerFor(bob);
    const found = await bobScanner.sync();
    expect(found.found.map((n) => n.note.value)).toEqual([250n * USDC_UNIT]);
    await aliceScanner.sync();
    expect(aliceScanner.balance(usdcAsset)).toBe(depositedUsdc - 250n * USDC_UNIT);
    expect(aliceScanner.balance(pool.feeAsset)).toBe(depositedEth - relayerFee);

    console.warn(
      `relayed send: sender ${receipt.from}, relayer fee ${relayerFee} wei, gas ${receipt.gasUsed} x ` +
        `${receipt.effectiveGasPrice} = ${gasCost} wei, relayer net ${relayerFee - gasCost} wei`,
    );

    // The relayer's log has the job and the hash, and none of the request.
    const log = relayerProcess!.output.join('\n');
    expect(log).toContain(result.txHash);
    expect(log).not.toContain(bobAddress);
    expect(log.toLowerCase()).not.toContain(aliceWallet.account.address.slice(2).toLowerCase());

    // Failover 1: a relayer at the same fee answers 500; the same proof goes to the next one, without asking the user.
    // The draw is between the two, whatever each has staked; it is pinned to 0, the first listed (the broken one).
    broken!.mode = 'error';
    broken!.fee = RELAYER_FEE;
    const fallback = await relayersFromRegistry();
    const sameFee = [
      fallback.find((r) => r.url === broken!.url)!,
      fallback.find((r) => r.address === hotWallet)!,
    ];
    const prepared: bigint[] = [];
    const drawBounds: bigint[] = [];
    const asked: FeeIncrease[] = [];
    const confirmFeeIncrease = (increase: FeeIncrease) => {
      asked.push(increase);
      return Promise.resolve(true);
    };
    const first = await new RelayClient({
      ...onChain,
      relayers: sameFee,
      randomBelow: (bound) => {
        drawBounds.push(bound);
        return 0n;
      },
      confirmFeeIncrease,
    }).submit({
      prepare: (relay) => {
        prepared.push(relay.relayerFee);
        return alicePool.send({ to: bobAddress, token: usdc, amount: 100n * USDC_UNIT, relay });
      },
      release: (tx) => alicePool.release(tx),
    });
    expect(prepared).toEqual([RELAYER_FEE]);
    expect(drawBounds).toEqual([2n]);
    expect(asked).toEqual([]);
    expect(broken!.posts).toBe(1);
    expect(first.relayer.address).toBe(hotWallet);
    expect((await client.getTransactionReceipt({ hash: first.txHash })).from.toLowerCase()).toBe(
      hotWallet.toLowerCase(),
    );
    await aliceScanner.sync();

    // Failover 2: the broken relayer now quotes less. The real relayer's fee is 1.5 times that, outside the 1.2x
    // band, so the broken one is the only band member and goes first, whatever the draw. It never answers;
    // after the timeout the user is asked to accept the higher fee, and the transaction is proved again with it.
    broken!.mode = 'silent';
    broken!.fee = CHEAP_FEE;
    const cheapFirst = await relayersFromRegistry();
    const second = await new RelayClient({
      ...onChain,
      relayers: cheapFirst,
      ackTimeoutMs: 3_000,
      confirmFeeIncrease,
    }).submit({
      prepare: (relay) => {
        prepared.push(relay.relayerFee);
        return alicePool.send({ to: bobAddress, token: usdc, amount: 50n * USDC_UNIT, relay });
      },
      release: (tx) => alicePool.release(tx),
    });
    expect(prepared).toEqual([RELAYER_FEE, CHEAP_FEE, RELAYER_FEE]);
    expect(broken!.posts).toBe(2);
    expect(second.relayer.address).toBe(hotWallet);
    expect(second.tx.fees.relayerFee).toBe(RELAYER_FEE);
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatchObject({ previousFee: CHEAP_FEE, newFee: RELAYER_FEE });
    expect(asked[0]!.relayer.address).toBe(hotWallet);

    await bobScanner.sync();
    expect(bobScanner.balance(usdcAsset)).toBe(400n * USDC_UNIT);
    await aliceScanner.sync();
    expect(aliceScanner.balance(usdcAsset)).toBe(depositedUsdc - 400n * USDC_UNIT);

    // A declined increase: the cheap relayer answers 500, the user refuses the real relayer's higher fee, and nothing
    // reaches it. The notes are freed, since no relayer holds the transaction.
    broken!.mode = 'error';
    const declinedNonce = await client.getTransactionCount({ address: hotWallet });
    const declinedReleases: bigint[] = [];
    await expect(
      new RelayClient({
        ...onChain,
        relayers: await relayersFromRegistry(),
        confirmFeeIncrease: () => Promise.resolve(false),
      }).submit({
        prepare: (relay) =>
          alicePool.send({ to: bobAddress, token: usdc, amount: 5n * USDC_UNIT, relay }),
        release: (tx) => {
          declinedReleases.push(tx.fees.relayerFee);
          alicePool.release(tx);
        },
      }),
    ).rejects.toMatchObject({ code: 'fee_increase_declined' });
    expect(declinedReleases).toEqual([CHEAP_FEE]);
    expect(broken!.posts).toBe(3);
    expect(await client.getTransactionCount({ address: hotWallet })).toBe(declinedNonce);
    await aliceScanner.sync();
    expect(aliceScanner.balance(usdcAsset)).toBe(depositedUsdc - 400n * USDC_UNIT);

    // A native-coin payout to a contract that turns it down is refused before any gas is spent. This one reverts
    // unless tx.gasprice is zero: it would pass a simulation that names no gas price, and revert once mined.
    const trap = '0x00000000000000000000000000000000000ba1e5';
    await client.request({
      method: 'anvil_setCode' as never,
      params: [trap, '0x3a15600957600080fd5b00'] as never,
    });
    const nonceBefore = await client.getTransactionCount({ address: hotWallet });
    const released: bigint[] = [];
    await expect(
      new RelayClient({ ...onChain, relayers: real }).submit({
        prepare: (relay) =>
          alicePool.withdraw({
            recipient: trap,
            token: usdc,
            amount: 10n * USDC_UNIT,
            relay: { ...relay, refund: parseEther('0.0005') },
          }),
        release: (tx) => {
          released.push(tx.fees.relayerFee);
          alicePool.release(tx);
        },
      }),
    ).rejects.toMatchObject({ code: 'simulation_failed' });
    expect(released).toEqual([RELAYER_FEE]);
    expect(await client.getTransactionCount({ address: hotWallet })).toBe(nonceBefore);

    // A Private Swap through the relayer: Pool.swap with its swap data, the relayer fee from the fee lane.
    const ethBefore = aliceScanner.balance(pool.feeAsset);
    const amount = 30n * USDC_UNIT;
    const swapFee = await client.readContract({
      address: pool.address,
      abi: moorPoolAbi,
      functionName: 'swapFee',
      args: [amount],
    });
    const ethOut = ((amount - swapFee) * 10n ** 18n) / (3_000n * USDC_UNIT);
    const swapWith = (minOut: bigint) =>
      new RelayClient({ ...onChain, relayers: real }).submit({
        prepare: (relay) =>
          alicePool.swap({
            tokenIn: usdc,
            tokenOut: zeroAddress,
            amount,
            minOut,
            route: { fees: [3000] },
            relay,
          }),
        release: (tx) => alicePool.release(tx),
      });
    // A minOut at the quote itself would revert on any price move before inclusion; eth_simulateV1 shows it.
    await expect(swapWith(ethOut)).rejects.toMatchObject({
      code: 'simulation_failed',
      reason: 'slippage_too_tight',
    });
    expect(await client.getTransactionCount({ address: hotWallet })).toBe(nonceBefore);
    const swapped = await swapWith((ethOut * 99n) / 100n);
    const swapReceipt = await client.getTransactionReceipt({ hash: swapped.txHash });
    expect(swapReceipt.from.toLowerCase()).toBe(hotWallet.toLowerCase());
    expect(swapped.tx.kind).toBe('swap');
    await aliceScanner.sync();
    expect(aliceScanner.balance(usdcAsset)).toBe(depositedUsdc - 430n * USDC_UNIT);
    expect(aliceScanner.balance(pool.feeAsset)).toBe(
      ethBefore - swapped.tx.fees.relayerFee + ethOut,
    );
    expect(aliceScanner.swaps()).toHaveLength(1);
    console.warn(`relayed swap: gas ${swapReceipt.gasUsed}`);

    // A wallet delegated under EIP-7702 to a contract that takes coin is paid like a plain account.
    const [smartWallet, delegate] = [`0x${'5a'.repeat(20)}`, `0x${'de'.repeat(20)}`] as const;
    for (const [address, code] of [
      [delegate, '0x00'],
      [smartWallet, `0xef0100${delegate.slice(2)}`],
    ]) {
      await client.request({ method: 'anvil_setCode' as never, params: [address, code] as never });
    }
    const paid = await new RelayClient({ ...onChain, relayers: real }).submit({
      prepare: (relay) =>
        alicePool.withdraw({
          recipient: smartWallet,
          token: usdc,
          amount: 10n * USDC_UNIT,
          relay: { ...relay, refund: parseEther('0.0005') },
        }),
      release: (tx) => alicePool.release(tx),
    });
    await client.waitForTransactionReceipt({ hash: paid.txHash });
    expect(await client.getBalance({ address: smartWallet })).toBe(parseEther('0.0005'));
  });

  it('relays for a wallet with no native coin in the pool, taking the fee out of the amount', async () => {
    const hotWallet = wallets[5]!.account.address;
    const carolWallet = wallets[3]!;
    const carol = await signIn(carolWallet);
    const scanner = await scannerFor(carol);
    const builder = new TransactionBuilder({ keys: carol, pool, scanner, prover });
    const usdcAsset = tokenAssetId(pool.chain, usdc);
    await walletSubmitter(carolWallet, client).submit(
      await builder.deposit({ token: usdc, amount: 1_000n * USDC_UNIT }),
    );
    await scanner.sync();
    const start = scanner.balance(usdcAsset);
    expect(scanner.balance(pool.feeAsset)).toBe(0n);

    // 10 USDC raise 0.00333 ETH, enough for the 0.003 ETH fee; what is left over goes with it.
    const sold = 10n * USDC_UNIT;
    const path = encodePacked(['address', 'uint24', 'address'], [usdc, 3000, weth]);
    const fromAmount = { forwarder, sale: { sold, path } };
    const relayers = (await relayersFromRegistry()).filter((r) => r.address === hotWallet);
    const relayClient = new RelayClient({
      relayers,
      chainId: foundry.id,
      pool: poolReader(client, pool.address, router),
      allowHttp: true,
    });
    const release = (tx: Parameters<typeof builder.release>[0]) => builder.release(tx);

    const recipient = '0x00000000000000000000000000000000000ca501';
    const stakeBefore = await stakeOf(hotWallet);
    const balanceBefore = await nativeBalance(hotWallet);
    const amount = 200n * USDC_UNIT;
    const withdrawn = await relayClient.submit({
      prepare: (relay) =>
        builder.withdraw({ recipient, token: usdc, amount, relay: { ...relay, fromAmount } }),
      release,
    });
    const receipt = await client.getTransactionReceipt({ hash: withdrawn.txHash });
    expect(receipt.from.toLowerCase()).toBe(hotWallet.toLowerCase());
    expect(receipt.to?.toLowerCase()).toBe(router.toLowerCase());
    const [relayed] = parseEventLogs({
      abi: moorRelayAbi,
      eventName: 'Relayed',
      logs: receipt.logs,
    });
    const earned = relayed!.args.relayerFee;
    expect(earned).toBeGreaterThanOrEqual(RELAYER_FEE);
    const gasCost = receipt.gasUsed * receipt.effectiveGasPrice;
    expect((await nativeBalance(hotWallet)) - balanceBefore).toBe(earned - gasCost);
    expect(relayed!.args.burned).toBe((earned * BigInt(BURN_BPS)) / 10_000n);
    expect(await stakeOf(hotWallet)).toBe(stakeBefore - relayed!.args.burned);
    const received = await client.readContract({
      address: usdc,
      abi: erc20Abi,
      functionName: 'balanceOf',
      args: [recipient],
    });
    expect(received).toBe(amount - moorFeeOf(amount) - sold);
    await scanner.sync();
    expect(scanner.balance(usdcAsset)).toBe(start - amount);

    // A private send withdraws just enough of the same token to pay for itself; the recipient gets the whole amount.
    const dave = await signIn(wallets[4]!);
    const daveScanner = await scannerFor(dave);
    const sent = await relayClient.submit({
      prepare: (relay) =>
        builder.send({
          to: encodeAddress(newPaymentAddress(dave)),
          token: usdc,
          amount: 50n * USDC_UNIT,
          relay: { ...relay, fromAmount },
        }),
      release,
    });
    expect((await client.getTransactionReceipt({ hash: sent.txHash })).status).toBe('success');
    await daveScanner.sync();
    expect(daveScanner.balance(usdcAsset)).toBe(50n * USDC_UNIT);
    await scanner.sync();
    expect(scanner.balance(usdcAsset)).toBe(start - amount - 50n * USDC_UNIT - enteredFor(sold));
    console.warn(
      `withdrawal paying its own fee: gas ${receipt.gasUsed}, relayer paid ${earned} wei`,
    );
  });
});
