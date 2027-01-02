import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';

import {
  LARGE_TRANSACTION_BYTES,
  SolanaNodeError,
  SolanaRpcError,
  solanaAddress,
  toBase58,
} from '@moor/shielded/solana';
import type { SolanaAddress } from '@moor/shielded/solana';
import { bytesToHex, hexToBytes, zeroAddress } from 'viem';

import type { Logger } from '../log';
import { isPaused } from '../pause';
import { RateLimiter } from '../rate-limit';
import { HTTP_STATUS, RelayError } from '../relayer';
import { clientOf, quietTime } from '../server';
import type { Coin } from './coins';
import type { SolanaFees } from './fees';
import type { History } from './history';
import type { DepositRequest, SolanaJob, SolanaRelayRequest, SolanaRelayer } from './relayer';
import type { Departure, WaitingDeposit } from './waiting';

export interface SolanaServerOptions {
  relayer: SolanaRelayer;
  /** Named in every answer, so an app that talks to the wrong relayer finds out. */
  pool: SolanaAddress;
  chainId: number;
  /** Tokens it takes its fee in now, besides SOL. */
  tokens: () => readonly SolanaAddress[];
  /** Any other token, looked up on the market. */
  coin: (mint: SolanaAddress, client: string) => Promise<Pick<Coin, 'pools'>>;
  /** What wallets read to find their notes. */
  history: Pick<History, 'page'>;
  /** Transactions and deposits per client per minute. */
  relayRateLimit: number;
  readRateLimit: number;
  /** Reverse proxies in front, each of which adds one address to X-Forwarded-For. */
  trustProxyHops: number;
  /** While this file exists, payments and deposits are refused with `paused`. */
  pauseFile?: string | null;
  log: Logger;
}

/** A payload with the longest route is under 5,000 bytes, twice that in hex, and its accounts come on top. */
const MAX_BODY_BYTES = 32_768;
const MAX_PATH = 200;
const PREFIX = '/v1/solana';
const JOB = new RegExp(`^${PREFIX}/jobs/([0-9a-f]{32})$`);
const JOB_ID = /^[0-9a-f]{32}$/;
const MAX_U64 = 2n ** 64n - 1n;
const TOKEN = new RegExp(`^${PREFIX}/tokens/([1-9A-HJ-NP-Za-km-z]{32,44})$`);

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
  const paused = () => isPaused(options.pauseFile ?? null);
  let isProxyKnown = options.trustProxyHops > 0;

  async function route(req: IncomingMessage, client: string): Promise<unknown> {
    const { path, query } = targetOf(req);
    if (req.method === 'GET') {
      if (path === PREFIX) return terms();
      if (path === '/health') return health();
      if (path === `${PREFIX}/history`) return options.history.page(leafOf(query.get('from')));
      const token = TOKEN.exec(path);
      if (token) return coin(addressOf(token[1]), client);
      const job = JOB.exec(path);
      const found = job && relayer.job(job[1]!);
      if (found) return shown(found);
      throw new RelayError(
        'not_found',
        job ? 'no such job (jobs are kept for an hour)' : 'not found',
      );
    }
    if (req.method !== 'POST') throw new RelayError('method_not_allowed', 'use GET or POST');
    if (paused()) throw new RelayError('paused', 'this relayer is paused; try another');
    if (path === `${PREFIX}/relay`) {
      const canWait = query.get('queue') === '1';
      return shown(await relayer.relay(relayRequest(await json(req)), client, canWait));
    }
    if (path === `${PREFIX}/sponsor`) {
      const body = await json(req);
      if (body.nonce === undefined && body.waitsFor === undefined)
        return shown(await relayer.sponsor(transactionOf(body)));
      const { id } = relayer.waiting.add(waitingDeposit(body));
      return { id, status: 'waiting' };
    }
    if (path === `${PREFIX}/nonce`) {
      const { nonce, value } = await relayer.waiting.lend(departureOf(await json(req)));
      return { nonce: toBase58(nonce), value: toBase58(bytesToHex(value)) };
    }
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

  async function health() {
    const { ready, ...numbers } = await relayer.health();
    const status = ready && !paused() ? 'ok' : 'degraded';
    return { status, ready, ...(paused() && { paused: true }), ...numbers };
  }

  async function terms() {
    const fees: Record<string, SolanaFees> = {};
    const perSol: Record<string, bigint> = {};
    for (const mint of [zeroAddress, ...options.tokens()]) {
      const [asked, rate] = await Promise.all([relayer.fees(mint), relayer.perSol(mint)]);
      if (asked) fees[toBase58(mint)] = asked;
      if (rate) perSol[toBase58(mint)] = rate;
    }
    return {
      version: 1,
      chainId: options.chainId,
      pool: toBase58(options.pool),
      relayer: toBase58(relayer.address),
      fees,
      sponsor: { perSol, priorityFee: relayer.priorityFee },
      middles: Object.fromEntries(
        [...relayer.middles].map(([mint, addresses]) => [toBase58(mint), addresses.map(toBase58)]),
      ),
    };
  }

  async function coin(mint: SolanaAddress, client: string) {
    const { pools } = await options.coin(mint, client);
    const fees = await relayer.fees(mint);
    return {
      mint: toBase58(mint),
      pools: pools.map(({ venue, address }) => ({ venue, address: toBase58(address) })),
      ...(fees && { fees }),
    };
  }

  /** Everything a request can go wrong with is thrown in here. It is async, so all of that becomes an answer. */
  async function handle(req: IncomingMessage): Promise<unknown> {
    const client = clientOf(req, options.trustProxyHops);
    if (!isProxyKnown && req.headers['x-forwarded-for'] !== undefined) {
      isProxyKnown = true;
      log.warn(
        'a proxy is in front: until RELAYER_TRUST_PROXY_HOPS counts it, all share one limit',
      );
    }
    const seconds = (req.method === 'POST' ? relayLimit : readLimit).take(client);
    if (seconds > 0) {
      throw new RelayError('rate_limited', 'too many requests; try again later', {
        retryAfter: seconds,
      });
    }
    return await route(req, client);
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
        if (error instanceof SolanaNodeError || error instanceof SolanaRpcError) {
          return new RelayError('unavailable', 'no node of the network answers; try again');
        }
        log.error('unhandled', { error: error instanceof Error ? error.name : 'unknown' });
        return new RelayError('internal', 'internal error');
      })
      .then((body) => answer(res, body))
      .catch(() => res.destroy());
  });
  server.headersTimeout = 10_000;
  server.requestTimeout = 60_000;
  server.keepAliveTimeout = quietTime(options.trustProxyHops);
  server.maxHeadersCount = 50;
  return server;
}

function shown({ id, status, signature, slot, departs, error }: SolanaJob) {
  return { id, status, signature, slot, departs, error };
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

/** What was asked for. A request line can hold anything, also what is no address at all. */
function targetOf(req: IncomingMessage): { path: string; query: URLSearchParams } {
  let target: URL;
  try {
    target = new URL(req.url ?? '/', 'http://relayer');
  } catch {
    throw new RelayError('bad_request', 'the request line names no path');
  }
  const { pathname: path, searchParams: query } = target;
  // Longer than any path here, and a long one is dear to clean up.
  if (path.length > MAX_PATH) throw new RelayError('not_found', 'not found');
  return { path: path.replace(/\/+$/, ''), query };
}

/** A note's place in the tree, which has 2^32 of them. */
function leafOf(text: string | null): number {
  if (text === null) return 0;
  if (!/^\d{1,10}$/.test(text)) throw new RelayError('bad_request', 'from is a number');
  return Number(text);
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

/** A transaction as Solana's nodes take it. */
function transactionOf({ transaction }: Record<string, unknown>): Uint8Array {
  if (typeof transaction === 'string' && /^[A-Za-z0-9+/]+={0,2}$/.test(transaction)) {
    const bytes = Buffer.from(transaction, 'base64');
    if (bytes.length <= LARGE_TRANSACTION_BYTES) return new Uint8Array(bytes);
  }
  throw new RelayError('bad_request', 'transaction is base64');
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

/** The swap whose last step is to be signed ahead. */
function departureOf({ from, job }: Record<string, unknown>): Departure {
  if (typeof job !== 'string' || !JOB_ID.test(job))
    throw new RelayError('bad_request', 'job is the id of a job');
  if (from === undefined) return { job };
  if (!Number.isSafeInteger(from) || Number(from) <= 0)
    throw new RelayError('bad_request', 'from is the number of a chain');
  return { from: Number(from), job };
}

function waitingDeposit(body: Record<string, unknown>): WaitingDeposit {
  const { account, amount } = (body.waitsFor ?? {}) as Record<string, unknown>;
  const least = typeof amount === 'string' && /^\d{1,20}$/.test(amount) ? BigInt(amount) : 0n;
  if (least === 0n || least > MAX_U64)
    throw new RelayError('bad_request', 'waitsFor.amount is what has to be there, in units');
  return {
    nonce: addressOf(body.nonce),
    transaction: transactionOf(body),
    waitsFor: { account: addressOf(account), amount: least },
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
