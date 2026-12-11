/**
 * UNSAFE TEST KEYS. A private send relayed end to end on a local Anvil chain: Pool, mock USDC, the UNSAFE verifier, a
 * mock stake token and RelayerRegistry; this relayer service in its own process with Anvil account 5 as its hot wallet,
 * registered and staked with the operator CLI; Alice's wallet built with @moor/shielded and sent through the relayer
 * with RelayClient. Then two failovers against a broken relayer, the second one at a higher fee the user confirms,
 * and a declined fee increase. Run with `pnpm test:e2e`.
 */
import { createServer } from 'node:http';
import type { Server } from 'node:http';

import { relayerRegistryAbi, poolAbi, vaultAbi } from '@moor/contracts';
import {
  MemoryStore,
  NATIVE_FEE_KEY,
  RelayClient,
  Scanner,
  TransactionBuilder,
  deriveShieldedKeys,
  encodeAddress,
  evmChain,
  keyRootFromSignature,
  keyRootTypedData,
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
  parseAbi,
  parseEther,
  toHex,
  zeroAddress,
} from 'viem';
import type {
  Abi,
  Account,
  Address,
  Chain,
  Hex,
  PublicClient,
  Transport,
  WalletClient,
} from 'viem';
import { mnemonicToAccount } from 'viem/accounts';
import { foundry } from 'viem/chains';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { connect, register, relayerState } from '../../src/cli/registry';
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
let prover: Prover;

function privateKeyOf(index: number): Hex {
  const key = mnemonicToAccount(ANVIL_MNEMONIC, { addressIndex: index }).getHdKey().privateKey;
  if (!key) throw new Error('no key');
  return toHex(key);
}

async function deploy(
  bytecode: Hex,
  abi: Abi = [],
  args: readonly unknown[] = [],
): Promise<Address> {
  const hash = await wallets[0]!.deployContract({ abi, bytecode, args });
  const receipt = await client.waitForTransactionReceipt({ hash });
  if (receipt.status !== 'success' || !receipt.contractAddress)
    throw new Error('deployment failed');
  return receipt.contractAddress;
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

async function deploySwapVenue(): Promise<{ weth: Address; router: Address }> {
  const weth = await deploy(forgeBytecode('PrivateSwapMocks.sol', 'MockWETH9'));
  const router = await deploy(forgeBytecode('PrivateSwapMocks.sol', 'MockSwapRouter02'));
  await call(router, 'setRate', [weth, usdc, 3_000n * USDC_UNIT, 10n ** 18n]);
  await call(router, 'setRate', [usdc, weth, 10n ** 18n, 3_000n * USDC_UNIT]);
  await mint(usdc, router, 1_000_000n * USDC_UNIT);
  await call(weth, 'deposit', [], parseEther('100'));
  await call(weth, 'transfer', [router, parseEther('100')]);
  return { weth, router };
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
  const signature = await wallet.signTypedData(keyRootTypedData(foundry.id));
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
    abi: relayerRegistryAbi,
    functionName: 'activeRelayers',
    args: [0n, 50n],
  });
  return Promise.all(
    active.map(async (address) => {
      const { url, staked } = await client.readContract({
        address: registry,
        abi: relayerRegistryAbi,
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
      return { address, url, stake: staked, feeByChain };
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

async function nativeVaultFees(): Promise<bigint> {
  const vault = await client.readContract({
    address: pool.address,
    abi: poolAbi,
    functionName: 'vaultOf',
    args: [zeroAddress],
  });
  return client.readContract({ address: vault, abi: vaultAbi, functionName: 'accruedFees' });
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
    const poolAddress = await deploy(forgeBytecode('Pool.sol', 'Pool'), poolAbi, [
      verifier,
      parseEther('100'),
      [usdc],
      [1_000_000n * USDC_UNIT],
      parseEther('0.01'),
      parseEther('0.001'),
      venue.router,
      venue.weth,
    ]);
    pool = await readPoolContext(client, poolAddress);
    const stakeToken = await deploy(forgeBytecode('MockTokens.sol', 'MockERC20'));
    registry = await deploy(
      forgeBytecode('RelayerRegistry.sol', 'RelayerRegistry'),
      relayerRegistryAbi,
      [stakeToken, MIN_STAKE, SEVEN_DAYS],
    );
    await mint(usdc, accounts[1]!, 5_000n * USDC_UNIT);
    await mint(stakeToken, accounts[5]!, MIN_STAKE);
    await mint(stakeToken, accounts[6]!, MIN_STAKE);

    relayerProcess = await startRelayer({
      RELAYER_CHAINS: String(foundry.id),
      RELAYER_31337_RPC_URL: anvil.url,
      RELAYER_31337_POOLS: pool.address,
      RELAYER_31337_FEE: RELAYER_FEE.toString(),
      RELAYER_31337_MAX_GAS_PRICE: parseEther('0.0000001').toString(),
      RELAYER_PRIVATE_KEY: privateKeyOf(5),
      RELAYER_LOG_LEVEL: 'debug',
    });
    broken = await startBrokenRelayer();

    // Both operators list themselves with the CLI's register (approve, then register with the stake).
    const operator = await connect(anvil.url, registry, privateKeyOf(5));
    await register(operator, relayerProcess.url, MIN_STAKE);
    const brokenOperator = await connect(anvil.url, registry, privateKeyOf(6));
    await register(brokenOperator, broken.url, MIN_STAKE);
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

  it("relays Alice's private send: the relayer pays the gas and earns the fee, the vault accrues the MOOR fee", async () => {
    const hotWallet = wallets[5]!.account.address;
    const state = await relayerState({ client, registry }, hotWallet);
    expect(state).toMatchObject({
      registered: true,
      active: true,
      staked: MIN_STAKE,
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
    expect(aliceScanner.balance(pool.feeAsset)).toBe(parseEther('1'));

    // Only the real relayer this time, the way the app lists it from the registry.
    const listed = await relayersFromRegistry();
    expect(listed.map((r) => r.address)).toEqual([hotWallet, wallets[6]!.account.address]);
    expect(listed.map((r) => r.stake)).toEqual([MIN_STAKE, MIN_STAKE]);
    const real = listed.filter((r) => r.address === hotWallet);

    const bobAddress = encodeAddress(newPaymentAddress(bob));
    const balanceBefore = await nativeBalance(hotWallet);
    const vaultBefore = await nativeVaultFees();
    const events: RelayProgress['type'][] = [];
    // What the app would pass: its own RPC to check outcomes, and http allowed only because this is localhost.
    const onChain = {
      chainId: foundry.id,
      pool: poolReader(client, pool.address),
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
    expect(receipt.to?.toLowerCase()).toBe(pool.address.toLowerCase());

    const { relayerFee, feeLaneMoorFee } = result.tx.fees;
    expect(relayerFee).toBe(RELAYER_FEE);
    const expectedMoorFee = await client.readContract({
      address: pool.address,
      abi: poolAbi,
      functionName: 'moorFee',
      args: [relayerFee + feeLaneMoorFee],
    });
    expect(feeLaneMoorFee).toBe(expectedMoorFee);
    const gasCost = receipt.gasUsed * receipt.effectiveGasPrice;
    expect((await nativeBalance(hotWallet)) - balanceBefore).toBe(relayerFee - gasCost);
    expect((await nativeVaultFees()) - vaultBefore).toBe(feeLaneMoorFee);

    const bobScanner = await scannerFor(bob);
    const found = await bobScanner.sync();
    expect(found.found.map((n) => n.note.value)).toEqual([250n * USDC_UNIT]);
    await aliceScanner.sync();
    expect(aliceScanner.balance(usdcAsset)).toBe(750n * USDC_UNIT);
    expect(aliceScanner.balance(pool.feeAsset)).toBe(parseEther('1') - relayerFee - feeLaneMoorFee);

    console.warn(
      `relayed send: sender ${receipt.from}, relayer fee ${relayerFee} wei, gas ${receipt.gasUsed} x ` +
        `${receipt.effectiveGasPrice} = ${gasCost} wei, relayer net ${relayerFee - gasCost} wei, ` +
        `fee-lane MOOR fee ${feeLaneMoorFee} wei to the native vault`,
    );

    // The relayer's log has the job and the hash, and none of the request.
    const log = relayerProcess!.output.join('\n');
    expect(log).toContain(result.txHash);
    expect(log).not.toContain(bobAddress);
    expect(log.toLowerCase()).not.toContain(aliceWallet.account.address.slice(2).toLowerCase());

    // Failover 1: a relayer at the same fee answers 500; the same proof goes to the next one, without asking the user.
    // Both are in the price band with equal stakes, so the stake-weighted draw is a point below their total stake;
    // it is pinned to 0, which lands on the first listed (the broken one).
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
    expect(drawBounds).toEqual([2n * MIN_STAKE]);
    expect(asked).toEqual([]);
    expect(broken!.posts).toBe(1);
    expect(first.relayer.address).toBe(hotWallet);
    expect((await client.getTransactionReceipt({ hash: first.txHash })).from.toLowerCase()).toBe(
      hotWallet.toLowerCase(),
    );
    await aliceScanner.sync();

    // Failover 2: the broken relayer now quotes less. The real relayer's fee is 1.5 times that, outside the 1.2x
    // band, so the broken one is the only band member and goes first, whatever the draw and the stakes. It never answers;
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
    expect(aliceScanner.balance(usdcAsset)).toBe(600n * USDC_UNIT);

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
    expect(aliceScanner.balance(usdcAsset)).toBe(600n * USDC_UNIT);

    // A native-coin payout to a contract is refused before any gas is spent. Here it is the refund of a USDC
    // withdrawal, to a contract that reverts unless tx.gasprice is zero: it would pass a plain simulation and revert
    // once mined.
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
    ).rejects.toMatchObject({ code: 'unsupported_transaction', reason: 'contract_recipient' });
    expect(released).toEqual([RELAYER_FEE]);
    expect(await client.getTransactionCount({ address: hotWallet })).toBe(nonceBefore);

    // A Private Swap through the relayer: Pool.swap with its swap data, the relayer fee from the fee lane.
    const ethBefore = aliceScanner.balance(pool.feeAsset);
    const amount = 30n * USDC_UNIT;
    const swapFee = await client.readContract({
      address: pool.address,
      abi: poolAbi,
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
    expect(aliceScanner.balance(usdcAsset)).toBe(570n * USDC_UNIT);
    expect(aliceScanner.balance(pool.feeAsset)).toBe(
      ethBefore - swapped.tx.fees.relayerFee - swapped.tx.fees.feeLaneMoorFee + ethOut,
    );
    expect(aliceScanner.swaps()).toHaveLength(1);
    console.warn(`relayed swap: gas ${swapReceipt.gasUsed}`);
  });
});
