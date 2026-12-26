import type { Hex } from 'viem';

import type { Order, StakeResult } from '../orders';

const STAKE_TIMEOUT_MS = 3 * 60_000;

/** The part of a ChildProcess the link uses. */
export interface Peer {
  readonly connected: boolean;
  send(message: Order): boolean;
  on(event: 'message', listener: (message: unknown) => void): unknown;
}

/** The agent's end of the channel to the relayer process it started. */
export class RelayerLink {
  private peer: Peer | null = null;
  private nextId = 1;
  private lastSettings: Order | null = null;
  private readonly waiting = new Map<number, (result: StakeResult) => void>();

  /** Called for every relayer process. One that replaces another starts with the settings the other had. */
  attach(peer: Peer): void {
    this.peer = peer;
    peer.on('message', (message) => {
      const result = message as StakeResult;
      if (result?.type !== 'staked') return;
      this.waiting.get(result.id)?.(result);
      this.waiting.delete(result.id);
    });
    if (this.lastSettings) this.send(this.lastSettings);
  }

  settings(fees: ReadonlyMap<number, bigint>, rpc: ReadonlyMap<number, number[]>): void {
    this.lastSettings = {
      type: 'settings',
      fees: Object.fromEntries([...fees].map(([id, fee]) => [id, fee.toString()])),
      rpc: Object.fromEntries(rpc),
    };
    this.send(this.lastSettings);
  }

  stake(action: 'join' | 'add', amount: bigint): Promise<Hex> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiting.delete(id);
        reject(new Error('no answer from the relayer'));
      }, STAKE_TIMEOUT_MS);
      this.waiting.set(id, (result) => {
        clearTimeout(timer);
        if ('txHash' in result) resolve(result.txHash);
        else reject(new Error(result.error));
      });
      if (!this.send({ type: 'stake', id, action, amount: amount.toString() })) {
        clearTimeout(timer);
        this.waiting.delete(id);
        reject(new Error('the relayer is not running'));
      }
    });
  }

  private send(order: Order): boolean {
    if (!this.peer?.connected) return false;
    this.peer.send(order);
    return true;
  }
}
