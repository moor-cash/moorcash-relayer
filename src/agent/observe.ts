import { relayerRegistryAbi } from '@moor/contracts';
import { createPublicClient, http, webSocket } from 'viem';
import type { Hex, PublicClient } from 'viem';

import type { AgentConfig } from './config';
import type {
  ChainReading,
  FeeDocument,
  Observation,
  RegistryReading,
  StatsReading,
} from './decide';

const HTTP_TIMEOUT_MS = 10_000;

/**
 * Reads everything one round looks at: the public URL's /fees, the relayer's loopback stats, and public chain state
 * through the configured RPCs. It only reads; nothing here signs or sends a transaction.
 */
export function createObserver(config: AgentConfig): () => Promise<Observation> {
  const clients = new Map<number, PublicClient>();
  for (const chain of config.chains.values()) clients.set(chain.chainId, client(chain.rpcUrl));
  const registryClient = config.registry ? client(config.registry.rpcUrl) : null;
  // A transaction found once stays found; only a new one is looked up.
  let verified: Hex | null = null;

  async function lastConfirmed(stats: Observation['stats']): Promise<Observation['lastConfirmed']> {
    if (stats === 'unreachable' || !stats.lastConfirmed) return null;
    const { chainId, txHash } = stats.lastConfirmed;
    if (txHash === verified) return { chainId, txHash, onChain: true };
    const chainClient = clients.get(chainId);
    if (!chainClient) return null;
    let receipt: unknown;
    try {
      // The raw call answers null for an unknown hash, which tells "no such receipt" apart from an RPC that failed;
      // the latter shows up as rpc_unreachable instead.
      receipt = await chainClient.request({
        method: 'eth_getTransactionReceipt',
        params: [txHash],
      });
    } catch {
      return null;
    }
    if (receipt === null) return { chainId, txHash, onChain: false };
    verified = txHash;
    return { chainId, txHash, onChain: true };
  }

  async function registry(): Promise<Observation['registry']> {
    if (!config.registry || !registryClient) return 'not_configured';
    const { address } = config.registry;
    try {
      const [info, minStake] = await Promise.all([
        registryClient.readContract({
          address,
          abi: relayerRegistryAbi,
          functionName: 'relayerInfo',
          args: [config.relayerAddress],
        }),
        registryClient.readContract({ address, abi: relayerRegistryAbi, functionName: 'minStake' }),
      ]);
      const reading: RegistryReading = {
        registered: info.registered,
        url: info.url,
        staked: info.staked,
        pending: info.pending,
        unlockAt: BigInt(info.unlockAt),
        minStake,
      };
      return reading;
    } catch {
      return 'unreachable';
    }
  }

  async function chain(chainId: number): Promise<ChainReading> {
    const chainClient = clients.get(chainId)!;
    const [balance, gasPrice] = await Promise.all([
      chainClient.getBalance({ address: config.relayerAddress }).catch(() => null),
      chainClient.getGasPrice().catch(() => null),
    ]);
    return { chainId, balance, gasPrice };
  }

  return async () => {
    const [publicFees, stats, chains, registryReading] = await Promise.all([
      fetchJson(`${config.publicUrl}/fees`).then(asFeeDocument),
      fetchJson(config.statsUrl).then(asStats),
      Promise.all([...config.chains.keys()].map(chain)),
      registry(),
    ]);
    return {
      publicFees,
      stats,
      lastConfirmed: await lastConfirmed(stats),
      chains,
      registry: registryReading,
    };
  };
}

function client(rpcUrl: string): PublicClient {
  const transport = rpcUrl.startsWith('ws')
    ? webSocket(rpcUrl)
    : http(rpcUrl, { timeout: HTTP_TIMEOUT_MS });
  return createPublicClient({ transport });
}

async function fetchJson(url: string): Promise<unknown> {
  try {
    const response = await fetch(url, {
      signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
      headers: { accept: 'application/json' },
    });
    if (!response.ok) return undefined;
    return (await response.json()) as unknown;
  } catch {
    return undefined;
  }
}

export function asFeeDocument(body: unknown): FeeDocument | 'unreachable' {
  if (!isRecord(body) || !isRecord(body.fees)) return 'unreachable';
  return { fees: body.fees as FeeDocument['fees'] };
}

export function asStats(body: unknown): StatsReading | 'unreachable' {
  if (!isRecord(body) || typeof body.consecutiveFailures !== 'number') return 'unreachable';
  const last = body.lastConfirmed;
  return {
    relayer: typeof body.relayer === 'string' ? body.relayer : null,
    consecutiveFailures: body.consecutiveFailures,
    lastConfirmed:
      isRecord(last) && typeof last.chainId === 'number' && typeof last.txHash === 'string'
        ? { chainId: last.chainId, txHash: last.txHash as Hex }
        : null,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
