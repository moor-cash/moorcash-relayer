/** Reads of RelayerRegistry, and the calls a relayer makes there for itself. Shared by the relayer and the operator CLI. */
import { relayerRegistryAbi } from '@moor/contracts';
import { createPublicClient, createWalletClient, defineChain, erc20Abi } from 'viem';
import type { Account, Address, Chain, Hex, PublicClient, Transport, WalletClient } from 'viem';

import { ConfigError } from './config';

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

/** `beforeSend` runs once nothing but the transaction itself is left to go wrong. */
export async function stake(
  ctx: RegistryContext,
  amount: bigint,
  beforeSend: () => void = () => undefined,
): Promise<Hex> {
  await approveStake(ctx, amount);
  await ctx.client.simulateContract({
    account: ctx.wallet.account,
    address: ctx.registry,
    abi: relayerRegistryAbi,
    functionName: 'stake',
    args: [amount],
  });
  beforeSend();
  return write(ctx, 'stake', [amount]);
}

export function setUrl(ctx: RegistryContext, url: string): Promise<Hex> {
  checkUrl(url);
  return write(ctx, 'setUrl', [url]);
}

export async function write(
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
  rpc: Transport,
  registry: Address,
  account: Account,
): Promise<RegistryContext> {
  const probe = createPublicClient({ transport: rpc });
  const id = await probe.getChainId();
  const chain = defineChain({
    id,
    name: `chain-${id}`,
    nativeCurrency: { name: 'native', symbol: 'NATIVE', decimals: 18 },
    rpcUrls: { default: { http: [] } },
  });
  return {
    client: createPublicClient({ chain, transport: rpc }),
    wallet: createWalletClient({ account, chain, transport: rpc }),
    registry,
  };
}
