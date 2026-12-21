import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';

import type { Logger } from './log';
import { isPaused } from './pause';
import { RateLimiter } from './rate-limit';
import { HTTP_STATUS, RelayError } from './relayer';
import type { ChainRuntime, Job, Relayer } from './relayer';
import { MAX_BODY_BYTES, ValidationError, parseRelayRequest } from './validate';

export const API_VERSION = 'v1';

export interface ServerOptions {
  relayer: Relayer;
  chains: ReadonlyMap<number, ChainRuntime>;
  relayRateLimit: number;
  readRateLimit: number;
  trustProxyHops: number;
  log: Logger;
  /** While this file exists, relay requests are refused with `paused`. */
  pauseFile?: string | null;
}

const HEALTH_CACHE_MS = 15_000;
const JOB_ID = /^[0-9a-f]{32}$/;

const BASE_HEADERS = {
  'content-type': 'application/json; charset=utf-8',
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  // Any page may call a relayer; no cookies or credentials are ever accepted, so a wildcard is safe.
  'access-control-allow-origin': '*',
};

const PREFLIGHT_HEADERS = {
  ...BASE_HEADERS,
  'access-control-allow-methods': 'GET, POST, OPTIONS',
  'access-control-allow-headers': 'content-type',
  'access-control-max-age': '86400',
};

/**
 * The HTTP API of docs/api.md on node:http. Never logs a client address, a header or a body; the address is used only
 * for the in-memory rate limit (rate-limit.ts).
 */
export function createRelayServer(options: ServerOptions): Server {
  const relayLimit = new RateLimiter(options.relayRateLimit);
  const readLimit = new RateLimiter(options.readRateLimit);
  const health = healthCheck(options.chains);
  const paused = () => isPaused(options.pauseFile ?? null);

  const server = createServer((req, res) => {
    handle(req, res).catch((error: unknown) => {
      options.log.error('unhandled', { error: error instanceof Error ? error.name : 'unknown' });
      if (!res.headersSent) sendError(res, new RelayError('internal', 'internal error'));
      else res.destroy();
    });
  });
  server.headersTimeout = 10_000;
  server.requestTimeout = 60_000;
  server.keepAliveTimeout = 5_000;
  server.maxHeadersCount = 50;

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const path = new URL(req.url ?? '/', 'http://relayer').pathname.replace(/\/+$/, '') || '/';
    const method = req.method ?? 'GET';
    if (method === 'OPTIONS') {
      res.writeHead(204, PREFLIGHT_HEADERS);
      res.end();
      return;
    }

    const isRelay = path === `/${API_VERSION}/relay`;
    const wait = (isRelay ? relayLimit : readLimit).take(clientOf(req, options.trustProxyHops));
    if (wait > 0) {
      res.setHeader('retry-after', String(wait));
      return sendError(res, new RelayError('rate_limited', 'too many requests; try again later'));
    }

    if (isRelay) {
      if (method !== 'POST') return methodNotAllowed(res, 'POST');
      if (paused()) {
        req.resume();
        return sendError(res, new RelayError('paused', 'this relayer is paused; try another'));
      }
      return relay(req, res);
    }
    if (method !== 'GET') return methodNotAllowed(res, 'GET');
    if (path === '/fees') {
      return send(res, 200, options.relayer.feeDocument(), {
        'cache-control': 'public, max-age=60',
      });
    }
    if (path === '/health') {
      const body = await health();
      // Read on every request rather than cached, so a pause shows at once.
      return send(res, 200, paused() ? { ...body, status: 'degraded', paused: true } : body);
    }
    const status = path.match(/^\/v1\/status\/([^/]+)$/);
    if (status) {
      const id = status[1]!;
      const job = JOB_ID.test(id) ? options.relayer.job(id) : undefined;
      if (!job)
        return sendError(
          res,
          new RelayError('not_found', 'no such job (jobs are kept for an hour)'),
        );
      return send(res, 200, statusOf(job));
    }
    sendError(res, new RelayError('not_found', 'not found'));
  }

  async function relay(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const type = req.headers['content-type'] ?? '';
    if (!/^application\/json(\s*;|$)/i.test(type)) {
      req.resume();
      return sendError(res, new RelayError('unsupported_media_type', 'send application/json'));
    }
    const text = await readBody(req, MAX_BODY_BYTES);
    if (text === null) {
      // The rest of the body is never read, so the connection cannot be reused.
      res.setHeader('connection', 'close');
      return sendError(
        res,
        new RelayError('payload_too_large', `the body is over ${MAX_BODY_BYTES} bytes`),
      );
    }
    let request;
    try {
      request = parseRelayRequest(JSON.parse(text));
    } catch (error) {
      const message =
        error instanceof ValidationError ? error.message : 'the body is not valid JSON';
      return sendError(res, new RelayError('bad_request', message));
    }
    try {
      const job = await options.relayer.relay(request);
      send(res, 200, { id: job.id, txHash: job.txHash });
    } catch (error) {
      if (!(error instanceof RelayError)) throw error;
      options.log.info('refused', {
        chainId: request.chainId,
        code: error.code,
        reason: error.details.reason,
      });
      sendError(res, error);
    }
  }

  return server;
}

function statusOf(job: Job) {
  return {
    id: job.id,
    status: job.status,
    ...(job.txHash ? { txHash: job.txHash } : {}),
    ...(job.blockNumber !== undefined ? { blockNumber: job.blockNumber.toString() } : {}),
    ...(job.code ? { code: job.code } : {}),
    ...(job.reason ? { reason: job.reason } : {}),
  };
}

/**
 * The client address used for the rate limit. Behind `hops` trusted reverse proxies it is the X-Forwarded-For entry
 * the outermost trusted proxy added; entries further left were written by the client and could be anything.
 */
export function clientOf(req: IncomingMessage, hops: number): string {
  const direct = req.socket.remoteAddress ?? 'unknown';
  if (hops === 0) return direct;
  const header = req.headers['x-forwarded-for'];
  const entries = (Array.isArray(header) ? header.join(',') : (header ?? ''))
    .split(',')
    .map((e) => e.trim())
    .filter(Boolean);
  return entries[entries.length - hops] ?? direct;
}

interface HealthBody {
  status: 'ok' | 'degraded';
  api: string;
  relayer: string | undefined;
  chains: { chainId: number; pools: readonly string[]; fee: string; ready: boolean }[];
}

function healthCheck(chains: ReadonlyMap<number, ChainRuntime>) {
  let cached: { at: number; body: HealthBody } | undefined;
  return async (): Promise<HealthBody> => {
    if (cached && Date.now() - cached.at < HEALTH_CACHE_MS) return cached.body;
    const entries = await Promise.all(
      [...chains.values()].map(async ({ config, backend }) => {
        let ready: boolean;
        try {
          const [balance, fees] = await Promise.all([backend.balance(), backend.fees()]);
          ready = balance > config.minBalance && fees.gasPrice <= config.maxGasPrice;
        } catch {
          ready = false;
        }
        return { chainId: config.chainId, pools: config.pools, fee: config.fee.toString(), ready };
      }),
    );
    const relayer = [...chains.values()][0]?.backend.relayerAddress;
    const body: HealthBody = {
      status: entries.every((e) => e.ready) ? 'ok' : 'degraded',
      api: API_VERSION,
      relayer,
      chains: entries,
    };
    cached = { at: Date.now(), body };
    return body;
  };
}

/** The body as text, or null when it passes `max` bytes (the rest is drained, not kept). */
function readBody(req: IncomingMessage, max: number): Promise<string | null> {
  return new Promise((resolve, reject) => {
    if (Number(req.headers['content-length'] ?? 0) > max) {
      resolve(null);
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    const onData = (chunk: Buffer) => {
      size += chunk.length;
      if (size <= max) {
        chunks.push(chunk);
        return;
      }
      // Stop reading at the limit instead of draining whatever the sender keeps streaming.
      req.off('data', onData);
      req.pause();
      resolve(null);
    };
    req.on('data', onData);
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function send(
  res: ServerResponse,
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
) {
  res.writeHead(status, { ...BASE_HEADERS, ...headers });
  res.end(
    JSON.stringify(body, (_key, value: unknown) =>
      typeof value === 'bigint' ? value.toString() : value,
    ),
  );
}

function sendError(res: ServerResponse, error: RelayError) {
  send(res, HTTP_STATUS[error.code], {
    error: {
      code: error.code,
      message: error.message,
      ...(error.details.reason ? { reason: error.details.reason } : {}),
      ...(error.details.requiredFee !== undefined
        ? { requiredFee: error.details.requiredFee.toString() }
        : {}),
    },
  });
}

function methodNotAllowed(res: ServerResponse, allow: string) {
  res.setHeader('allow', `${allow}, OPTIONS`);
  sendError(res, new RelayError('method_not_allowed', `use ${allow}`));
}
