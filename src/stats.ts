import { createServer } from 'node:http';
import type { Server } from 'node:http';

import type { Address } from 'viem';

import { isPaused } from './pause';
import type { Relayer } from './relayer';

export const STATS_HOST = '127.0.0.1';

export interface StatsOptions {
  relayer: Relayer;
  relayerAddress: Address | undefined;
  chainIds: readonly number[];
  pauseFile: string | null;
}

/**
 * GET /stats for the agent running next to the relayer: the address the relayer signs with, whether it is paused, and
 * how its recent transactions ended. Read-only and served on loopback only (see main.ts); it changes nothing, so a
 * pause is still set and cleared through the file alone. Holds no request data.
 */
export function createStatsServer(options: StatsOptions): Server {
  const server = createServer((req, res) => {
    const path = new URL(req.url ?? '/', 'http://stats').pathname;
    if (req.method !== 'GET' || path !== '/stats') {
      res.writeHead(404, { 'content-type': 'application/json; charset=utf-8' });
      res.end('{"error":{"code":"not_found"}}');
      return;
    }
    res.writeHead(200, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    });
    res.end(
      JSON.stringify({
        relayer: options.relayerAddress ?? null,
        chains: options.chainIds,
        paused: isPaused(options.pauseFile),
        ...options.relayer.stats(),
      }),
    );
  });
  server.headersTimeout = 5_000;
  server.requestTimeout = 5_000;
  return server;
}
