import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';

import { solanaAddress, toBase58 } from '@moor/shielded/solana';
import type { SolanaAddress } from '@moor/shielded/solana';
import { hexToBytes, zeroAddress } from 'viem';

import type { Logger } from '../log';
import { RateLimiter } from '../rate-limit';
import { HTTP_STATUS, RelayError } from '../relayer';
import type {
  DepositRequest,
  SolanaFees,
  SolanaJob,
  SolanaRelayRequest,
  SolanaRelayer,
} from './relayer';

export interface SolanaServerOptions {
  relayer: SolanaRelayer;
  /** Named in every answer, so an app that talks to the wrong relayer finds out. */
  pool: SolanaAddress;
  chainId: number;
  /** Tokens it takes its fee in, besides SOL. */
  tokens: readonly SolanaAddress[];
  /** Transactions and deposits per client per minute. */
  relayRateLimit: number;
  readRateLimit: number;
  /** Reverse proxies in front, each of which adds one address to X-Forwarded-For. */
  trustProxyHops: number;
  log: Logger;
}

/** A payload with the longest route is under 5,000 bytes, twice that in hex, and its accounts come on top. */
const MAX_BODY_BYTES = 32_768;
const MAX_PATH = 200;
const PREFIX = '/v1/solana';
const JOB = new RegExp(`^${PREFIX}/jobs/([0-9a-f]{32})$`);

const HEADERS = {
  'content-type': 'application/json; charset=utf-8',
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  // Any page may call a relayer; no cookies or credentials are ever accepted, so a wildcard is safe.
  'access-control-allow-origin': '*',
};
const PREFLIGHT_HEADERS = {
  ...HEADERS,
  'access-control-allow-methods': 'GET, POST, OPTIONS',
  'access-control-allow-headers': 'content-type',
  'access-control-max-age': '86400',
};

/** The HTTP API of the Solana relayer. Like the other one it logs no address, header or body. */
export function createSolanaServer(options: SolanaServerOptions): Server {
  const { relayer, log } = options;
  const relayLimit = new RateLimiter(options.relayRateLimit);
  const readLimit = new RateLimiter(options.readRateLimit);

  async function route(req: IncomingMessage, path: string, client: string): Promise<unknown> {
    if (req.method === 'GET') {
      if (path === PREFIX) return terms();
      if (path === '/health') return { status: 'ok', ...(await relayer.status()) };
      const job = JOB.exec(path);
      const found = job && relayer.job(job[1]!);
      if (found) return shown(found);
      throw new RelayError(
        'not_found',
        job ? 'no such job (jobs are kept for an hour)' : 'not found',
      );
    }
    if (req.method !== 'POST') throw new RelayError('method_not_allowed', 'use GET or POST');
    if (path === `${PREFIX}/relay`)
      return shown(await relayer.relay(relayRequest(await json(req)), client));
    if (path === `${PREFIX}/deposit`) {
      const body = await json(req);
      const { address, writer } = await relayer.prepareDeposit(
        payloadOf(body),
        depositRequest(body),
        client,
      );
      return { envelope: toBase58(address), writer: toBase58(writer) };
    }
    throw new RelayError('not_found', 'not found');
  }

  async function terms() {
    const fees: Record<string, SolanaFees> = {};
    for (const mint of [zeroAddress, ...options.tokens]) {
      const asked = await relayer.fees(mint);
      if (asked) fees[toBase58(mint)] = asked;
    }
    return {
      version: 1,
      chainId: options.chainId,
      pool: toBase58(options.pool),
      relayer: toBase58(relayer.address),
      fees,
    };
  }

  /** Everything a request can go wrong with happens in here, so that it ends as an answer and never as an exception. */
  // Async, so that whatever is thrown in here becomes an answer.
  async function handle(req: IncomingMessage): Promise<unknown> {
    const client = clientOf(req, options.trustProxyHops);
    const seconds = (req.method === 'POST' ? relayLimit : readLimit).take(client);
    if (seconds > 0) {
      throw new RelayError('rate_limited', 'too many requests; try again later', {
        retryAfter: seconds,
      });
    }
    return await route(req, pathOf(req), client);
  }

  const server = createServer((req, res) => {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, PREFLIGHT_HEADERS);
      res.end();
      return;
    }
    handle(req)
      .catch((error: unknown) => {
        if (error instanceof RelayError) return error;
        log.error('unhandled', { error: error instanceof Error ? error.name : 'unknown' });
        return new RelayError('internal', 'internal error');
      })
      .then((body) => answer(res, body))
      .catch(() => res.destroy());
  });
  server.headersTimeout = 10_000;
  server.requestTimeout = 60_000;
  server.keepAliveTimeout = 5_000;
  server.maxHeadersCount = 50;
  return server;
}

function shown({ id, status, signature, slot, error }: SolanaJob) {
  return { id, status, signature, slot, error };
}

function answer(res: ServerResponse, body: unknown) {
  const refused = body instanceof RelayError;
  if (refused && body.details.retryAfter !== undefined) {
    res.setHeader('retry-after', String(body.details.retryAfter));
  }
  const content = refused
    ? { error: { code: body.code, message: body.message, ...body.details } }
    : body;
  res.writeHead(refused ? HTTP_STATUS[body.code] : 200, HEADERS);
  res.end(
    JSON.stringify(content, (_key, value: unknown) =>
      typeof value === 'bigint' ? value.toString() : value,
    ),
  );
}

/** The path that was asked for. A request line can hold anything, also what is no address at all. */
function pathOf(req: IncomingMessage): string {
  let path: string;
  try {
    path = new URL(req.url ?? '/', 'http://relayer').pathname;
  } catch {
    throw new RelayError('bad_request', 'the request line names no path');
  }
  // Longer than any path here, and a long one is dear to clean up.
  if (path.length > MAX_PATH) throw new RelayError('not_found', 'not found');
  return path.replace(/\/+$/, '');
}

/** The client's address, for the rate limit and its share of the envelopes: the last one a trusted proxy added. */
function clientOf(req: IncomingMessage, hops: number): string {
  const forwarded = String(req.headers['x-forwarded-for'] ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return (hops > 0 ? forwarded.at(-hops) : undefined) ?? req.socket.remoteAddress ?? 'unknown';
}

async function json(req: IncomingMessage): Promise<Record<string, unknown>> {
  if (!String(req.headers['content-type'] ?? '').startsWith('application/json')) {
    throw new RelayError('unsupported_media_type', 'send application/json');
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) {
      throw new RelayError('payload_too_large', `the body is over ${MAX_BODY_BYTES} bytes`);
    }
    chunks.push(chunk);
  }
  try {
    const body: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (body && typeof body === 'object' && !Array.isArray(body)) {
      return body as Record<string, unknown>;
    }
  } catch {
    // Said below.
  }
  throw new RelayError('bad_request', 'the body is not a JSON object');
}

function payloadOf({ payload }: Record<string, unknown>): Uint8Array {
  if (typeof payload === 'string' && /^0x(?:[0-9a-f]{2})+$/.test(payload)) {
    return hexToBytes(payload as `0x${string}`);
  }
  throw new RelayError('bad_request', 'payload is lower-case hex');
}

function relayRequest(body: Record<string, unknown>): SolanaRelayRequest {
  const { accounts = [], tokenProgram, tokenProgramOut } = body;
  if (!Array.isArray(accounts) || accounts.length > 255) {
    throw new RelayError('bad_request', 'accounts is a list');
  }
  return {
    payload: payloadOf(body),
    accounts: accounts.map((a: unknown) => {
      const { address, writable } = (a ?? {}) as Record<string, unknown>;
      return { address: addressOf(address), writable: writable === true };
    }),
    ...(tokenProgram !== undefined && { tokenProgram: addressOf(tokenProgram) }),
    ...(tokenProgramOut !== undefined && { tokenProgramOut: addressOf(tokenProgramOut) }),
  };
}

function depositRequest({ depositor, tokenProgram }: Record<string, unknown>): DepositRequest {
  return {
    ...(depositor !== undefined && { depositor: addressOf(depositor) }),
    ...(tokenProgram !== undefined && { tokenProgram: addressOf(tokenProgram) }),
  };
}

function addressOf(value: unknown): SolanaAddress {
  try {
    return solanaAddress(String(value));
  } catch {
    throw new RelayError('bad_request', 'not a Solana address');
  }
}
