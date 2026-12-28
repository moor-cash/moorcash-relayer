import { moorRelayAbi, moorRelayersAbi } from '@moor/contracts';
import { createPublicClient, erc20Abi, http, webSocket } from 'viem';
import type { Address, Hex, PublicClient } from 'viem';

import type { ChainConfig } from '../config';
import { RpcPool } from '../rpc';
import type { AgentConfig } from './config';
import type {
  ChainReading,
  FeeDocument,
  Observation,
  RegistryReading,
  RpcState,
  StatsReading,
} from './decide';

const HTTP_TIMEOUT_MS = 10_000;
const PROBE_TIMEOUT_MS = 5_000;
/** An endpoint whose latest block is this much older than the newest one seen has stopped following the chain. */
const BEHIND_SECONDS = 60n;

interface Probe {
  timestamp: bigint;
  gasPrice: bigint;
}

/**
 * Reads everything one round looks at: the public URL's /fees, the relayer's loopback stats, and public chain state
 * through the configured RPCs. It only reads; nothing here signs or sends a transaction.
 */
export function createObserver(config: AgentConfig): () => Promise<Observation> {
  const chains = [...config.chains.values()].map((chain) => new ChainObserver(chain, config));
  const registryClient =
    config.registry &&
    createPublicClient({ transport: new RpcPool(config.registry.rpcUrls).transport() });
  let stakeToken: Address | null = null;
  // A transaction found once stays found; only a new one is looked up.
  let verified: Hex | null = null;

  async function lastConfirmed(stats: Observation['stats']): Promise<Observation['lastConfirmed']> {
    if (stats === 'unreachable' || !stats.lastConfirmed) return null;
    const { chainId, txHash } = stats.lastConfirmed;
    if (txHash === verified) return { chainId, txHash, onChain: true };
    const onChain = (await chains.find((c) => c.chainId === chainId)?.hasReceipt(txHash)) ?? null;
    if (onChain === null) return null;
    if (onChain) verified = txHash;
    return { chainId, txHash, onChain };
  }

  async function registry(): Promise<Observation['registry']> {
    if (!config.registry || !registryClient) return 'not_configured';
    const contract = { address: config.registry.address, abi: moorRelayersAbi } as const;
    try {
      stakeToken ??= await registryClient.readContract({ ...contract, functionName: 'stakeToken' });
      const [info, active, minStake, keepStake, held] = await Promise.all([
        registryClient.readContract({
          ...contract,
          functionName: 'relayerInfo',
          args: [config.relayerAddress],
        }),
        registryClient.readContract({
          ...contract,
          functionName: 'isActive',
          args: [config.relayerAddress],
        }),
        registryClient.readContract({ ...contract, functionName: 'minStake' }),
        registryClient.readContract({ ...contract, functionName: 'keepStake' }),
        registryClient.readContract({
          address: stakeToken,
          abi: erc20Abi,
          functionName: 'balanceOf',
          args: [config.relayerAddress],
        }),
      ]);
      const reading: RegistryReading = {
        registered: info.registered,
        url: info.url,
        staked: info.staked,
        pending: info.pending,
        unlockAt: BigInt(info.unlockAt),
        active,
        minStake,
        keepStake,
        held,
      };
      return reading;
    } catch {
      return 'unreachable';
    }
  }

  return async () => {
    const [publicFees, stats, readings, registryReading] = await Promise.all([
      fetchJson(`${config.publicUrl}/fees`).then(asFeeDocument),
      fetchJson(config.statsUrl).then(asStats),
      Promise.all(chains.map((chain) => chain.read())),
      registry(),
    ]);
    return {
      publicFees,
      stats,
      lastConfirmed: await lastConfirmed(stats),
      chains: readings,
      registry: registryReading,
    };
  };
}

/** Asks every endpoint of one chain each round, and reads the rest from the first that is well. */
class ChainObserver {
  readonly chainId: number;
  private readonly clients: readonly PublicClient[];
  /** Endpoints already seen to serve this chain. */
  private readonly rightChain = new Set<number>();
  private best = 0;

  constructor(
    private readonly chain: ChainConfig,
    private readonly config: AgentConfig,
  ) {
    this.chainId = chain.chainId;
    this.clients = chain.rpcUrls.map((url) => {
      const options = { timeout: PROBE_TIMEOUT_MS, retryCount: 1 };
      return createPublicClient({
        transport: url.startsWith('ws') ? webSocket(url, options) : http(url, options),
      });
    });
  }

  async read(): Promise<ChainReading> {
    const probes = await Promise.all(this.clients.map((client, i) => this.probe(client, i)));
    const rpc = rpcStates(probes);
    const best = rpc.indexOf('ok');
    if (best < 0) {
      return { chainId: this.chainId, balance: null, gasPrice: null, burnBps: null, rpc };
    }
    this.best = best;
    const client = this.clients[best]!;
    const { router } = this.chain;
    const [balance, burnBps] = await Promise.all([
      client.getBalance({ address: this.config.relayerAddress }).catch(() => null),
      router
        ? client
            .readContract({ address: router, abi: moorRelayAbi, functionName: 'burnBps' })
            .catch(() => null)
        : 0,
    ]);
    return { chainId: this.chainId, balance, gasPrice: probes[best]!.gasPrice, burnBps, rpc };
  }

  /** Null when the RPC failed, which shows up in the reading instead. */
  async hasReceipt(txHash: Hex): Promise<boolean | null> {
    try {
      // The raw call answers null for an unknown hash, which tells it apart from an RPC that failed.
      const receipt: unknown = await this.clients[this.best]!.request({
        method: 'eth_getTransactionReceipt',
        params: [txHash],
      });
      return receipt !== null;
    } catch {
      return null;
    }
  }

  private async probe(client: PublicClient, i: number): Promise<Probe | null> {
    try {
      if (!this.rightChain.has(i)) {
        if ((await client.getChainId()) !== this.chainId) return { timestamp: 0n, gasPrice: 0n };
        this.rightChain.add(i);
      }
      const [block, gasPrice] = await Promise.all([client.getBlock(), client.getGasPrice()]);
      return { timestamp: block.timestamp, gasPrice };
    } catch {
      return null;
    }
  }
}

export function rpcStates(probes: readonly (Pick<Probe, 'timestamp'> | null)[]): RpcState[] {
  const newest = probes.reduce((t, p) => (p && p.timestamp > t ? p.timestamp : t), 0n);
  return probes.map((probe) => {
    if (!probe) return 'down';
    const well = probe.timestamp > 0n && probe.timestamp + BEHIND_SECONDS >= newest;
    return well ? 'ok' : 'behind';
  });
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
  const amount = (value: unknown) => (/^\d+$/.test(String(value)) ? BigInt(String(value)) : 0n);
  return {
    relayer: typeof body.relayer === 'string' ? body.relayer : null,
    fees: isRecord(body.fees)
      ? Object.fromEntries(Object.entries(body.fees).map(([id, fee]) => [id, amount(fee)]))
      : {},
    confirmed: Number(body.confirmed ?? 0),
    failed: Number(body.failed ?? 0),
    consecutiveFailures: body.consecutiveFailures,
    earned: amount(body.earned),
    gasPaid: amount(body.gasPaid),
    stakedToday: amount(body.stakedToday),
    lastConfirmed:
      isRecord(last) && typeof last.chainId === 'number' && typeof last.txHash === 'string'
        ? { chainId: last.chainId, txHash: last.txHash as Hex }
        : null,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
