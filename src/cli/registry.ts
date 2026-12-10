/**
 * Operator commands for RelayerRegistry: list this relayer with its URL and stake, top up, change the URL, unstake.
 * The signing key is the one the relayer uses (RELAYER_PRIVATE_KEY or RELAYER_PRIVATE_KEY_FILE), so the registered
 * address is the hot wallet that receives the fees. Amounts are in the stake token's base units.
 *
 *   pnpm registry status           --rpc <url> --registry <0x...> [--relayer <0x...>]
 *   pnpm registry register         --rpc <url> --registry <0x...> --url <https://...> --amount <units>
 *   pnpm registry stake            --rpc <url> --registry <0x...> --amount <units>
 *   pnpm registry set-url          --rpc <url> --registry <0x...> --url <https://...>
 *   pnpm registry request-unstake  --rpc <url> --registry <0x...> --amount <units>
 *   pnpm registry cancel-unstake   --rpc <url> --registry <0x...>
 *   pnpm registry withdraw         --rpc <url> --registry <0x...>
 *
 * --rpc and --registry fall back to REGISTRY_RPC_URL and REGISTRY_ADDRESS.
 */
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

import { relayerRegistryAbi } from '@moor/contracts';
import {
  createPublicClient,
  createWalletClient,
  defineChain,
  erc20Abi,
  getAddress,
  http,
  isAddress,
} from 'viem';
import type { Account, Address, Chain, Hex, PublicClient, Transport, WalletClient } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import { ConfigError, readPrivateKey } from '../config';

export type OperatorWallet = WalletClient<Transport, Chain, Account>;

export interface RegistryContext {
  client: PublicClient;
  wallet: OperatorWallet;
  registry: Address;
}

export interface RelayerState {
  relayer: Address;
  registered: boolean;
  active: boolean;
  url: string;
  staked: bigint;
  pending: bigint;
  unlockAt: bigint;
  minStake: bigint;
  stakeToken: Address;
}

export async function relayerState(
  { client, registry }: Pick<RegistryContext, 'client' | 'registry'>,
  relayer: Address,
): Promise<RelayerState> {
  const [info, active, minStake, stakeToken] = await Promise.all([
    client.readContract({
      address: registry,
      abi: relayerRegistryAbi,
      functionName: 'relayerInfo',
      args: [relayer],
    }),
    client.readContract({
      address: registry,
      abi: relayerRegistryAbi,
      functionName: 'isActive',
      args: [relayer],
    }),
    client.readContract({ address: registry, abi: relayerRegistryAbi, functionName: 'minStake' }),
    client.readContract({ address: registry, abi: relayerRegistryAbi, functionName: 'stakeToken' }),
  ]);
  return {
    relayer,
    registered: info.registered,
    active,
    url: info.url,
    staked: info.staked,
    pending: info.pending,
    unlockAt: info.unlockAt,
    minStake,
    stakeToken,
  };
}

/** Approves exactly what the registry will pull, when the current allowance is short. */
async function approveStake(ctx: RegistryContext, amount: bigint): Promise<void> {
  if (amount === 0n) return;
  const token = await ctx.client.readContract({
    address: ctx.registry,
    abi: relayerRegistryAbi,
    functionName: 'stakeToken',
  });
  const allowance = await ctx.client.readContract({
    address: token,
    abi: erc20Abi,
    functionName: 'allowance',
    args: [ctx.wallet.account.address, ctx.registry],
  });
  if (allowance >= amount) return;
  await confirm(
    ctx,
    await ctx.wallet.writeContract({
      address: token,
      abi: erc20Abi,
      functionName: 'approve',
      args: [ctx.registry, amount],
    }),
  );
}

async function confirm(ctx: RegistryContext, hash: Hex): Promise<Hex> {
  const receipt = await ctx.client.waitForTransactionReceipt({ hash });
  if (receipt.status !== 'success') throw new Error(`transaction ${hash} reverted`);
  return hash;
}

/** Lists the hot wallet with `url` and stakes `amount` (approving it first). */
export async function register(ctx: RegistryContext, url: string, amount: bigint): Promise<Hex> {
  checkUrl(url);
  await approveStake(ctx, amount);
  return confirm(
    ctx,
    await ctx.wallet.writeContract({
      address: ctx.registry,
      abi: relayerRegistryAbi,
      functionName: 'register',
      args: [url, amount],
    }),
  );
}

export async function stake(ctx: RegistryContext, amount: bigint): Promise<Hex> {
  await approveStake(ctx, amount);
  return write(ctx, 'stake', [amount]);
}

export function setUrl(ctx: RegistryContext, url: string): Promise<Hex> {
  checkUrl(url);
  return write(ctx, 'setUrl', [url]);
}

async function write(
  ctx: RegistryContext,
  functionName: 'stake' | 'setUrl' | 'requestUnstake' | 'cancelUnstake' | 'withdraw',
  args: readonly unknown[],
): Promise<Hex> {
  return confirm(
    ctx,
    await ctx.wallet.writeContract({
      address: ctx.registry,
      abi: relayerRegistryAbi,
      functionName,
      args: args as never,
    }),
  );
}

/** The registry checks only length and printable ASCII; clients also require https outside local testing. */
function checkUrl(url: string): void {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new ConfigError('--url is not a URL');
  }
  const local = parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1';
  if (parsed.protocol !== 'https:' && !(local && parsed.protocol === 'http:')) {
    throw new ConfigError('--url must be https (http only for localhost)');
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new ConfigError('--url must not carry credentials, a query or a fragment');
  }
  if (url.length > 256) throw new ConfigError('--url is longer than 256 characters');
}

export async function connect(
  rpcUrl: string,
  registry: Address,
  privateKey: Hex,
): Promise<RegistryContext> {
  const probe = createPublicClient({ transport: http(rpcUrl) });
  const id = await probe.getChainId();
  const chain = defineChain({
    id,
    name: `chain-${id}`,
    nativeCurrency: { name: 'native', symbol: 'NATIVE', decimals: 18 },
    rpcUrls: { default: { http: [rpcUrl] } },
  });
  const transport = http(rpcUrl);
  return {
    client: createPublicClient({ chain, transport }),
    wallet: createWalletClient({ account: privateKeyToAccount(privateKey), chain, transport }),
    registry,
  };
}

function amountOf(value: string | undefined): bigint {
  if (value === undefined || !/^(0|[1-9]\d{0,77})$/.test(value)) {
    throw new ConfigError('--amount must be a whole number of base units');
  }
  return BigInt(value);
}

function addressOf(value: string | undefined, name: string): Address {
  if (!value || !isAddress(value, { strict: false }))
    throw new ConfigError(`${name} must be a 0x address`);
  return getAddress(value);
}

function print(value: unknown): void {
  const json = JSON.stringify(
    value,
    (_k, v: unknown) => (typeof v === 'bigint' ? v.toString() : v),
    2,
  );
  process.stdout.write(`${json}\n`);
}

async function cli(argv: string[]): Promise<void> {
  const { positionals, values } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      rpc: { type: 'string' },
      registry: { type: 'string' },
      url: { type: 'string' },
      amount: { type: 'string' },
      relayer: { type: 'string' },
    },
  });
  const command = positionals[0];
  const rpc = values.rpc ?? process.env.REGISTRY_RPC_URL;
  if (!rpc) throw new ConfigError('--rpc or REGISTRY_RPC_URL is required');
  const registry = addressOf(values.registry ?? process.env.REGISTRY_ADDRESS, '--registry');

  if (command === 'status' && values.relayer) {
    const client = createPublicClient({ transport: http(rpc) }) as PublicClient;
    return print(await relayerState({ client, registry }, addressOf(values.relayer, '--relayer')));
  }
  const ctx = await connect(rpc, registry, readPrivateKey(process.env));
  const self = ctx.wallet.account.address;
  switch (command) {
    case 'status':
      return print(await relayerState(ctx, self));
    case 'register':
      print({ registered: await register(ctx, values.url ?? '', amountOf(values.amount)) });
      return print(await relayerState(ctx, self));
    case 'stake':
      print({ staked: await stake(ctx, amountOf(values.amount)) });
      return print(await relayerState(ctx, self));
    case 'set-url':
      print({ urlUpdated: await setUrl(ctx, values.url ?? '') });
      return print(await relayerState(ctx, self));
    case 'request-unstake':
      print({ unstakeRequested: await write(ctx, 'requestUnstake', [amountOf(values.amount)]) });
      return print(await relayerState(ctx, self));
    case 'cancel-unstake':
      print({ unstakeCancelled: await write(ctx, 'cancelUnstake', []) });
      return print(await relayerState(ctx, self));
    case 'withdraw':
      print({ withdrawn: await write(ctx, 'withdraw', []) });
      return print(await relayerState(ctx, self));
    default:
      throw new ConfigError(
        'command must be status, register, stake, set-url, request-unstake, cancel-unstake or withdraw',
      );
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  cli(process.argv.slice(2)).catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  });
}
