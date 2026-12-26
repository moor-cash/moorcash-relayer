/**
 * What the agent may ask of the relayer process, over the channel between parent and child process: no port, so nothing
 * outside the container can reach it. The relayer holds the key and keeps the operator's limits itself, so the worst an
 * order can do is bounded here and not by the agent.
 */
import type { Hex } from 'viem';

export type Order =
  | {
      type: 'settings';
      /** Fee to quote per chain, in wei. */
      fees: Record<string, string>;
      /** RPC endpoints to ask first per chain, by their place in the configuration. */
      rpc: Record<string, number[]>;
    }
  | { type: 'stake'; id: number; action: 'join' | 'add'; amount: string };

export type StakeResult =
  { type: 'staked'; id: number; txHash: Hex } | { type: 'staked'; id: number; error: string };

export interface OrderHandlers {
  setFee(chainId: number, fee: bigint): void;
  preferRpc(chainId: number, order: number[]): void;
  stake(action: 'join' | 'add', amount: bigint): Promise<Hex>;
}

/** Carries out one order and returns the answer it calls for, if any. A message that is not an order is ignored. */
export async function carryOut(
  message: unknown,
  handlers: OrderHandlers,
): Promise<StakeResult | undefined> {
  const order = message as Order;
  if (order?.type === 'settings') {
    for (const [chainId, fee] of Object.entries(order.fees)) {
      handlers.setFee(Number(chainId), BigInt(fee));
    }
    for (const [chainId, rpc] of Object.entries(order.rpc)) {
      handlers.preferRpc(Number(chainId), rpc);
    }
    return undefined;
  }
  if (order?.type === 'stake') {
    const { id } = order;
    try {
      const txHash = await handlers.stake(order.action, BigInt(order.amount));
      return { type: 'staked', id, txHash };
    } catch (error) {
      return { type: 'staked', id, error: shortReason(error) };
    }
  }
  return undefined;
}

/** The first line only: viem's messages go on to quote the RPC URL, which often holds an API key. */
function shortReason(error: unknown): string {
  if (!(error instanceof Error)) return 'unknown error';
  const { shortMessage } = error as { shortMessage?: string };
  const line = (shortMessage ?? error.message).split('\n')[0]!;
  return /https?:|wss?:/.test(line) ? error.name : line.slice(0, 200);
}
