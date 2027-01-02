import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';

import type { Address } from 'viem';

import type { ListKeeper } from './list/keeper';
import type { Logger } from './log';
import { isPaused } from './pause';
import { RateLimiter } from './rate-limit';
import { HTTP_STATUS, RelayError } from './relayer';
import type { ChainRuntime, Relayer } from './relayer';
import type { Forwarder } from './forwarder';
import { MAX_SEALED_BODY_BYTES, SEALED_TYPES, UnknownKeyError } from './sealing';
import type { OpenedRequest, Sealing, SignedDocument } from './sealing';
import { MAX_BODY_BYTES, ValidationError, parseRelayRequest } from './validate';
import type { RelayRequest, RunRequest, WaitingRequest } from './validate';
import { within } from './within';

export const API_VERSION = 'v1';

export interface ServerOptions {
  relayer: Relayer;
  chains: ReadonlyMap<number, ChainRuntime>;
  relayRateLimit: number;
  readRateLimit: number;
  trustProxyHops: number;
  log: Logger;
  /** Opens sealed requests and publishes the key they are sealed to (ADR-0050). */
  sealing: Sealing;
  /** Carries sealed requests to other relayers; null when this one does not. */
  forwarder: Forwarder | null;
  /** Requests to carry, per client per minute. */
  forwardRateLimit: number;
  /** Sealed requests per IP relay per minute; each one carries many wallets. */
  sealedRateLimit: number;
  /** Transactions per IP relay per minute, which are the sealed requests that cost a simulation. */
  sealedRelayRateLimit: number;
  /** While this file exists, relay requests are refused with `paused`. */
  pauseFile?: string | null;
  /** The short lists this relayer makes, by chain. */
  lists?: ReadonlyMap<number, Pick<ListKeeper, 'statement'>>;
}

const HEALTH_CACHE_MS = 15_000;
/**
 * A chain whose node takes longer is not ready. Apps wait four seconds for the whole answer, so a node that hangs on one
 * chain would otherwise take the relayer away on all of them.
 */
const HEALTH_WAIT_MS = 2_500;
const JOB_ID = /^[0-9a-f]{32}$/;
const FORWARD = new RegExp(`^/${API_VERSION}/forward/(0x[0-9a-fA-F]{40})$`);
const SEALED_REQUEST = SEALED_TYPES.request;
const SEALED_REPLY = SEALED_TYPES.reply;
/** The longest a transaction is held before it is sent. */
export const MAX_HOLD_SECONDS = 600;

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
  const forwardLimit = new RateLimiter(options.forwardRateLimit);
  const sealedLimit = new RateLimiter(options.sealedRateLimit);
  const sealedRelayLimit = new RateLimiter(options.sealedRelayRateLimit);
  const health = healthCheck(options.chains, options.relayer);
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
  server.keepAliveTimeout = quietTime(options.trustProxyHops);
  server.maxHeadersCount = 50;

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const { pathname, searchParams } = new URL(req.url ?? '/', 'http://relayer');
    const path = pathname.replace(/\/+$/, '') || '/';
    const method = req.method ?? 'GET';
    if (method === 'OPTIONS') {
      res.writeHead(204, PREFLIGHT_HEADERS);
      res.end();
      return;
    }

    const isRelay = path === `/${API_VERSION}/relay`;
    const isSealed = path === `/${API_VERSION}/sealed`;
    const forward = FORWARD.exec(path);
    const client = clientOf(req, options.trustProxyHops);
    const limit = isRelay
      ? relayLimit
      : isSealed
        ? sealedLimit
        : forward
          ? forwardLimit
          : readLimit;
    const wait = limit.take(client);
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
      return relay(req, res, searchParams.get('queue') === '1');
    }
    if (isSealed || forward) {
      if (method !== 'POST') return methodNotAllowed(res, 'POST');
      return forward ? carry(req, res, forward[1] as Address) : sealed(req, res, client);
    }
    if (method !== 'GET') return methodNotAllowed(res, 'GET');
    if (path === '/fees') {
      const body = { ...options.relayer.feeDocument(), ...(await options.sealing.document()) };
      return send(res, 200, body, { 'cache-control': 'public, max-age=60' });
    }
    if (path === `/${API_VERSION}/documents` && options.forwarder) {
      const documents: Record<string, SignedDocument> = await options.forwarder.documents();
      return send(res, 200, { version: 1, documents }, { 'cache-control': 'public, max-age=60' });
    }
    if (path === '/health') {
      const body = await health();
      // Read on every request rather than cached, so a pause shows at once.
      return send(res, 200, paused() ? { ...body, status: 'degraded', paused: true } : body);
    }
    const listed = path.match(/^\/v1\/list\/(\d{1,10})$/);
    if (listed) {
      const groups = searchParams.get('groups') ?? '';
      if (!/^[1-9]\d{0,8}$/.test(groups))
        return sendError(res, new RelayError('bad_request', 'groups must be a whole number'));
      const statement = await options.lists?.get(Number(listed[1]))?.statement(Number(groups));
      if (!statement) return sendError(res, new RelayError('not_found', 'no list to speak for'));
      return send(res, 200, statement);
    }
    const status = path.match(/^\/v1\/status\/([^/]+)$/);
    if (status) {
      try {
        return send(res, 200, jobStatus(status[1]!));
      } catch (error) {
        if (error instanceof RelayError) return sendError(res, error);
        throw error;
      }
    }
    sendError(res, new RelayError('not_found', 'not found'));
  }

  function jobStatus(id: string) {
    const job = JOB_ID.test(id) ? options.relayer.job(id) : undefined;
    if (!job) throw new RelayError('not_found', 'no such job (jobs are kept for an hour)');
    return statusOf(job);
  }

  /** A sealed body of the right type and size, or undefined once the refusal has been sent. */
  async function sealedBody(
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<Buffer | undefined> {
    if ((req.headers['content-type'] ?? '').split(';')[0]!.trim() !== SEALED_REQUEST) {
      req.resume();
      sendError(res, new RelayError('unsupported_media_type', `send ${SEALED_REQUEST}`));
      return undefined;
    }
    const body = await readBody(req, MAX_SEALED_BODY_BYTES);
    if (body !== null) return body;
    res.setHeader('connection', 'close');
    sendError(
      res,
      new RelayError('payload_too_large', `the body is over ${MAX_SEALED_BODY_BYTES} bytes`),
    );
    return undefined;
  }

  /** Another wallet's sealed request on its way to the relayer that can read it. */
  async function carry(req: IncomingMessage, res: ServerResponse, to: Address): Promise<void> {
    if (!options.forwarder) {
      req.resume();
      return sendError(res, new RelayError('not_found', 'this relayer does not carry requests'));
    }
    const body = await sealedBody(req, res);
    if (!body) return;
    try {
      sendSealed(res, await options.forwarder.forward(to, body));
    } catch (error) {
      if (!(error instanceof RelayError)) throw error;
      sendError(res, error);
    }
  }

  /** A sealed request for this relayer. Once it is open, every answer is sealed too, refusals included. */
  async function sealed(req: IncomingMessage, res: ServerResponse, carrier: string): Promise<void> {
    const body = await sealedBody(req, res);
    if (!body) return;
    let opened: OpenedRequest;
    try {
      opened = await options.sealing.open(body);
    } catch (error) {
      if (!(error instanceof UnknownKeyError)) throw error;
      return sendError(
        res,
        new RelayError('unknown_key', 'read the document of this relayer again'),
      );
    }
    try {
      sendSealed(res, await opened.reply(200, await answer(opened.text, carrier)));
    } catch (error) {
      if (!(error instanceof RelayError)) {
        options.log.error('unhandled', { error: error instanceof Error ? error.name : 'unknown' });
      }
      const shown =
        error instanceof RelayError ? error : new RelayError('internal', 'internal error');
      sendSealed(res, await opened.reply(HTTP_STATUS[shown.code], errorBody(shown)));
    }
  }

  async function answer(text: string, carrier: string): Promise<unknown> {
    const inner = parseJson(text);
    if (typeof inner !== 'object' || inner === null) throw malformed();
    if ('status' in inner && typeof inner.status === 'string') return jobStatus(inner.status);
    if (!('relay' in inner)) throw malformed();
    if (paused()) throw new RelayError('paused', 'this relayer is paused; try another');
    if (sealedRelayLimit.take(carrier) > 0) {
      throw new RelayError('rate_limited', 'too many requests; try again later');
    }
    const hold = 'hold' in inner ? inner.hold : 0;
    if (
      typeof hold !== 'number' ||
      !Number.isInteger(hold) ||
      hold < 0 ||
      hold > MAX_HOLD_SECONDS
    ) {
      throw new RelayError('bad_request', `hold must be 0 to ${MAX_HOLD_SECONDS} seconds`);
    }
    return accept(parseRelay(inner.relay), { holdSeconds: hold });
  }

  function parseRelay(body: unknown): RelayRequest | RunRequest | WaitingRequest {
    try {
      return parseRelayRequest(body);
    } catch (error) {
      if (error instanceof ValidationError) throw new RelayError('bad_request', error.message);
      throw error;
    }
  }

  async function accept(
    request: RelayRequest | RunRequest | WaitingRequest,
    { holdSeconds = 0, canWait = false } = {},
  ) {
    try {
      const job = await options.relayer.relay(request, holdSeconds * 1000, canWait);
      return {
        id: job.id,
        ...(job.txHash ? { txHash: job.txHash } : {}),
        ...(job.status === 'waiting' ? { status: job.status } : {}),
        ...(job.heldUntil && !job.txHash ? { held: true } : {}),
        ...(job.queued && !job.txHash ? { queued: true } : {}),
      };
    } catch (error) {
      if (error instanceof RelayError) {
        options.log.info('refused', {
          chainId: request.chainId,
          code: error.code,
          reason: error.details.reason,
        });
      }
      throw error;
    }
  }

  async function relay(req: IncomingMessage, res: ServerResponse, canWait: boolean): Promise<void> {
    const type = req.headers['content-type'] ?? '';
    if (!/^application\/json(\s*;|$)/i.test(type)) {
      req.resume();
      return sendError(res, new RelayError('unsupported_media_type', 'send application/json'));
    }
    const body = await readBody(req, MAX_BODY_BYTES);
    if (body === null) {
      // The rest of the body is never read, so the connection cannot be reused.
      res.setHeader('connection', 'close');
      return sendError(
        res,
        new RelayError('payload_too_large', `the body is over ${MAX_BODY_BYTES} bytes`),
      );
    }
    try {
      send(res, 200, await accept(parseRelay(parseJson(body.toString('utf8'))), { canWait }));
    } catch (error) {
      if (!(error instanceof RelayError)) throw error;
      sendError(res, error);
    }
  }

  return server;
}

function statusOf(job: NonNullable<ReturnType<Relayer['job']>>) {
  return {
    id: job.id,
    status: job.status,
    ...(job.txHash ? { txHash: job.txHash } : {}),
    ...(job.departs ? { departs: true } : {}),
    ...(job.blockNumber !== undefined ? { blockNumber: job.blockNumber.toString() } : {}),
    ...(job.code ? { code: job.code } : {}),
    ...(job.reason ? { reason: job.reason } : {}),
    ...(job.refusal ? errorBody(job.refusal) : {}),
  };
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw malformed();
  }
}

const malformed = () => new RelayError('bad_request', 'the body is not valid JSON');

/**
 * How long a connection may stay quiet, in milliseconds. A tunnel keeps its own open for 90 seconds and may use one at
 * any moment; were this end to hang up first, a payment sent on it just then would be lost. Strangers who come straight
 * from the network get five seconds, so that quiet connections cannot fill the relayer up.
 */
export const quietTime = (hops: number) => (hops > 0 ? 120_000 : 5_000);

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

function healthCheck(chains: ReadonlyMap<number, ChainRuntime>, relayer: Relayer) {
  let cached: { at: number; body: HealthBody } | undefined;
  let asking: Promise<HealthBody> | undefined;
  return (): Promise<HealthBody> => {
    if (cached && Date.now() - cached.at < HEALTH_CACHE_MS) return Promise.resolve(cached.body);
    asking ??= ask().finally(() => (asking = undefined));
    return asking;
  };

  async function ask(): Promise<HealthBody> {
    const entries = await Promise.all(
      [...chains.values()].map(async ({ config, backend }) => {
        let ready: boolean;
        try {
          const [balance, fees] = await within(
            HEALTH_WAIT_MS,
            Promise.all([backend.balance(), backend.fees()]),
          );
          ready = balance > config.minBalance && fees.gasPrice <= config.maxGasPrice;
        } catch {
          ready = false;
        }
        return {
          chainId: config.chainId,
          pools: config.pools,
          fee: relayer.fee(config.chainId).toString(),
          ready,
        };
      }),
    );
    const body: HealthBody = {
      status: entries.every((e) => e.ready) ? 'ok' : 'degraded',
      api: API_VERSION,
      relayer: [...chains.values()][0]?.backend.relayerAddress,
      chains: entries,
    };
    cached = { at: Date.now(), body };
    return body;
  }
}

/** The body, or null when it passes `max` bytes (the rest is drained, not kept). */
function readBody(req: IncomingMessage, max: number): Promise<Buffer | null> {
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
    req.on('end', () => resolve(Buffer.concat(chunks)));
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

function sendSealed(res: ServerResponse, body: Uint8Array) {
  res.writeHead(200, { ...BASE_HEADERS, 'content-type': SEALED_REPLY });
  res.end(body);
}

function sendError(res: ServerResponse, error: RelayError) {
  send(res, HTTP_STATUS[error.code], errorBody(error));
}

function errorBody(error: RelayError) {
  return {
    error: {
      code: error.code,
      message: error.message,
      ...(error.details.reason ? { reason: error.details.reason } : {}),
      ...(error.details.requiredFee !== undefined
        ? { requiredFee: error.details.requiredFee.toString() }
        : {}),
    },
  };
}

function methodNotAllowed(res: ServerResponse, allow: string) {
  res.setHeader('allow', `${allow}, OPTIONS`);
  sendError(res, new RelayError('method_not_allowed', `use ${allow}`));
}
