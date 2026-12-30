/**
 * The agent on a local chain, as its own process with the relayer as its child: it lists the relayer once the wallet
 * holds the stake, sets the fee from gas, adds stake up to the daily limit, and does all of it past a dead RPC.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { moorRelayersAbi } from '@moor/contracts';
import { NATIVE_FEE_KEY } from '@moor/shielded';
import {
  createPublicClient,
  createWalletClient,
  getAddress,
  http,
  parseAbi,
  parseEther,
  toHex,
  zeroAddress,
} from 'viem';
import type { Address, Hex } from 'viem';
import { mnemonicToAccount } from 'viem/accounts';
import { foundry } from 'viem/chains';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { RELAY_GAS } from '../../src/fee';
import { deployPool, deployRegistry } from './deploy';
import { forgeBuild, forgeBytecode, startAgent, startAnvil } from './local-chain';
import type { Process } from './local-chain';

/** Anvil's well-known development mnemonic; these accounts exist only on a local node. */
const MNEMONIC = 'test test test test test test test test test test test junk';
const deployer = mnemonicToAccount(MNEMONIC);
const hotWallet = mnemonicToAccount(MNEMONIC, { addressIndex: 7 });
const UNIT = 10n ** 18n;
const MIN_STAKE = 100n * UNIT;
const DAILY_LIMIT = 10n * UNIT;
const MIN_FEE = 1_000_000_000_000n;
const stakeTokenAbi = parseAbi(['function mintSupply(address to, uint256 amount)']);

let dir: string;
let anvil: Process;
let agent: Process | undefined;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'relayer-agent-e2e-'));
  forgeBuild();
});
afterAll(async () => {
  agent?.stop();
  anvil?.stop();
  // The agent stops its child first; its files are free after that.
  await new Promise((resolve) => setTimeout(resolve, 1_000));
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

it('runs a relayer from an unlisted wallet to a listed, staked one', async () => {
  anvil = await startAnvil();
  const transport = http(anvil.url);
  const client = createPublicClient({ chain: foundry, transport, pollingInterval: 100 });
  const wallet = createWalletClient({ account: deployer, chain: foundry, transport });
  const deploy = async (bytecode: Hex): Promise<Address> => {
    const hash = await wallet.deployContract({ abi: [], bytecode });
    return getAddress((await client.waitForTransactionReceipt({ hash })).contractAddress!);
  };
  const contract = (file: string, name: string) => deploy(forgeBytecode(file, name));

  const wrappedNative = await contract('PrivateSwapMocks.sol', 'MockWETH9');
  const swapRouter = await contract('PrivateSwapMocks.sol', 'MockSwapRouter02');
  const token = await contract('MockTokens.sol', 'MockERC20');
  const stakeToken = await contract('GovernanceMocks.sol', 'MockGovernanceToken');
  const { pool, governance } = await deployPool(deploy, deployer.address, {
    verifier: await contract(
      'JoinSplitVerifier_UNSAFE_TEST_KEYS.sol',
      'JoinSplitVerifier_UNSAFE_TEST_KEYS',
    ),
    nativeDepositCap: parseEther('100'),
    tokens: [token],
    tokenDepositCaps: [UNIT],
    maxRelayerFee: parseEther('0.1'),
    maxRefund: parseEther('0.001'),
    swapRouter,
    wrappedNative,
    sanctionsOracle: zeroAddress,
  });
  const send = async (hash: Promise<Hex>) => {
    await client.waitForTransactionReceipt({ hash: await hash });
  };
  const give = (amount: bigint, to: Address = hotWallet.address) =>
    send(
      wallet.writeContract({
        address: stakeToken,
        abi: stakeTokenAbi,
        functionName: 'mintSupply',
        args: [to, amount],
      }),
    );
  await give(1_000n * MIN_STAKE, deployer.address);
  const { registry } = await deployRegistry(deploy, {
    pool,
    governance,
    stakeToken,
    unstakeDelay: 7n * 24n * 3600n,
    burnBps: 1_000,
    swapRouter,
    wrappedNative,
  });
  const listing = { address: registry, abi: moorRelayersAbi } as const;
  const router = await client.readContract({ ...listing, functionName: 'router' });
  const state = () =>
    client.readContract({ ...listing, functionName: 'relayerInfo', args: [hotWallet.address] });

  const keyFile = join(dir, 'key');
  writeFileSync(keyFile, toHex(hotWallet.getHdKey().privateKey!));
  agent = await startAgent({
    RELAYER_CHAINS: String(foundry.id),
    // Nothing listens on the first.
    RELAYER_31337_RPC_URL: `http://127.0.0.1:1,${anvil.url}`,
    RELAYER_31337_POOLS: pool,
    RELAYER_31337_ROUTER: router,
    RELAYER_31337_FEE: MIN_FEE.toString(),
    RELAYER_31337_FEE_MIN: MIN_FEE.toString(),
    RELAYER_31337_FEE_MAX: parseEther('0.05').toString(),
    RELAYER_31337_MAX_GAS_PRICE: parseEther('0.0000001').toString(),
    RELAYER_PRIVATE_KEY_FILE: keyFile,
    RELAYER_PAUSE_FILE: join(dir, 'paused'),
    RELAYER_STAKE_DAILY_LIMIT: DAILY_LIMIT.toString(),
    REGISTRY_RPC_URL: `http://127.0.0.1:1,${anvil.url}`,
    REGISTRY_ADDRESS: registry,
    AGENT_RELAYER_ADDRESS: hotWallet.address,
    AGENT_CHECK_INTERVAL_SECONDS: '10',
  });
  const { url, output } = agent;
  const until = async (what: string, done: () => Promise<boolean> | boolean) => {
    for (let i = 0; i < 300; i++) {
      if (await done()) return;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    throw new Error(`waited too long for ${what}:\n${output.join('\n')}`);
  };
  const said = (event: string) => output.some((line) => line.includes(`"event":"${event}"`));

  await until('the call for a stake', () => said('stake_wanted'));
  expect(said('rpc_endpoint_failing')).toBe(true);
  expect((await state()).registered).toBe(false);

  await give(105n * UNIT);
  await until('the listing', async () => (await state()).registered);
  expect(await state()).toMatchObject({ url, staked: 105n * UNIT });

  // Relays burn it down to 95, under the minimum and still listed: 15 short of the target of 110, and a day allows 10.
  await give(500n * UNIT);
  await client.request({ method: 'anvil_impersonateAccount', params: [router] } as never);
  await client.request({ method: 'anvil_setBalance', params: [router, toHex(UNIT)] } as never);
  await send(
    wallet.writeContract({
      ...listing,
      account: router,
      functionName: 'burnFor',
      args: [hotWallet.address, 10n * UNIT],
    }),
  );
  await until('the top-up', async () => (await state()).staked > 95n * UNIT);
  // The agent writes it down once its order is answered, a moment after the chain shows it.
  await until('the note about it', () => said('stake_burned_down'));
  expect(said('stake_below_minimum')).toBe(false);
  expect((await state()).staked).toBe(95n * UNIT + DAILY_LIMIT);

  const quoted = async () => {
    const { fees } = (await (await fetch(`${url}/fees`)).json()) as {
      fees: Record<string, Record<string, string>>;
    };
    return BigInt(fees[foundry.id]![NATIVE_FEE_KEY]!);
  };
  const gasPrice = await client.getGasPrice();
  expect(await quoted()).toBeGreaterThan(RELAY_GAS * gasPrice);
  expect(await quoted()).toBeLessThan(2n * RELAY_GAS * gasPrice);
  expect(said('paused')).toBe(false);
  expect(output.join('\n')).not.toContain(toHex(hotWallet.getHdKey().privateKey!).slice(2));
});
