import { BaseError, HttpRequestError, custom, http, keccak256, webSocket } from 'viem';
import type { Hex, Transport } from 'viem';

/** Short enough that a dead endpoint leaves time to ask the next one before a wallet gives up on this relayer. */
const TIMEOUT_MS = 4_000;
const SINGLE_TIMEOUT_MS = 15_000;

/** Failures of the endpoint itself, which another endpoint may not have. A revert or a bad nonce is an answer. */
const ENDPOINT_FAILURES = new Set([
  'HttpRequestError',
  'TimeoutError',
  'WebSocketRequestError',
  'SocketClosedError',
  'LimitExceededRpcError',
  'MethodNotFoundRpcError',
  'MethodNotSupportedRpcError',
]);

const UNANSWERED = new Set(['TimeoutError', 'WebSocketRequestError', 'SocketClosedError']);

interface RpcCall {
  method: string;
  params?: unknown;
}
type Request = (args: RpcCall) => Promise<unknown>;

/** One chain's RPC endpoints, asked in order until one answers. The agent moves a sick one to the back. */
export class RpcPool {
  private order: readonly number[];

  constructor(private readonly urls: readonly string[]) {
    this.order = urls.map((_, i) => i);
  }

  /** Puts the endpoints in `order` first; any it leaves out follow, so none is ever lost. */
  prefer(order: readonly number[]): void {
    const known = [...new Set(order)].filter((i) => this.urls[i] !== undefined);
    this.order = [...known, ...this.urls.map((_, i) => i).filter((i) => !known.includes(i))];
  }

  transport(): Transport {
    const single = this.urls.length === 1;
    const transports = this.urls.map((url) => {
      const options = single
        ? { timeout: SINGLE_TIMEOUT_MS }
        : { timeout: TIMEOUT_MS, retryCount: 0 };
      return url.startsWith('ws') ? webSocket(url, options) : http(url, options);
    });
    return (params) => {
      const requests = transports.map(
        (transport) => transport(single ? params : { ...params, retryCount: 0 }).request as Request,
      );
      return custom(
        { request: (args: RpcCall) => this.ask(requests, args) },
        { retryCount: 0 },
      )(params);
    };
  }

  private async ask(requests: readonly Request[], args: RpcCall): Promise<unknown> {
    let failure: unknown;
    for (const i of this.order) {
      try {
        return await requests[i]!(args);
      } catch (error) {
        if (!isEndpointFailure(error)) {
          const sent = failure === undefined ? null : await alreadySent(requests[i]!, args);
          if (sent) return sent;
          throw mayHaveActed(failure) ? failure : error;
        }
        // One that may have carried the request out weighs more than a later one that did not.
        if (!mayHaveActed(failure)) failure = error;
      }
    }
    throw failure;
  }
}

/**
 * An endpoint can pass a transaction on and then fail to answer. The next one refuses the same transaction as known,
 * or its nonce as used, and that is a success.
 */
async function alreadySent(request: Request, { method, params }: RpcCall): Promise<Hex | null> {
  if (method !== 'eth_sendRawTransaction') return null;
  const hash = keccak256((params as [Hex])[0]);
  const found = await request({ method: 'eth_getTransactionByHash', params: [hash] }).catch(
    () => null,
  );
  return found ? hash : null;
}

/** Whether an endpoint may have carried out a request it did not answer. One that turns it away over a limit has not. */
export function mayHaveActed(error: unknown): boolean {
  if (!(error instanceof BaseError)) return false;
  return (
    error.walk((e) => {
      if (e instanceof HttpRequestError) return e.status === undefined || e.status >= 500;
      return UNANSWERED.has((e as Error).name);
    }) !== null
  );
}

export function isEndpointFailure(error: unknown): boolean {
  return (
    error instanceof BaseError &&
    error.walk((e) => ENDPOINT_FAILURES.has((e as Error).name)) !== null
  );
}
