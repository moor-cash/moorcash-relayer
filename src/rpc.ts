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
  'InternalRpcError',
  'ResourceUnavailableRpcError',
]);
/** Codes and words of providers for a request over their limits, besides the standard code. */
const OVER_LIMIT = new Set([429, -32007]);
const TOO_MANY = /rate limit|too many requests|request limit/i;
/** Some nodes put a call that reverted or ran out of gas under the code or the status for their own failures. */
const REFUSED = /revert|out of gas/i;

/** How long to hold a question back each time every endpoint has had too many. */
const PAUSES_MS = [200, 400, 800];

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
    // A lone endpoint is already asked again by its own transport.
    for (const pause of requests.length > 1 ? PAUSES_MS : []) {
      try {
        return await this.askEach(requests, args);
      } catch (error) {
        if (!isOverLimit(error)) throw error;
        // Not all at the same moment again.
        await new Promise((resolve) => setTimeout(resolve, pause * (0.75 + Math.random() / 2)));
      }
    }
    return this.askEach(requests, args);
  }

  private async askEach(requests: readonly Request[], args: RpcCall): Promise<unknown> {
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
      // A gateway that gave up on the node behind it says so in a JSON-RPC answer.
      return UNANSWERED.has((e as Error).name) || (e as Answered).status === 504;
    }) !== null
  );
}

/** What viem keeps of an endpoint's answer; `status` where it came with an HTTP error. */
type Answered = Error & { code?: number; status?: number; data?: unknown; details?: string };

export function isEndpointFailure(error: unknown): boolean {
  if (!(error instanceof BaseError) || refusesTheCall(error)) return false;
  return (
    error.walk((e) => {
      const { name, status } = e as Answered;
      if (ENDPOINT_FAILURES.has(name) || saysTooMany(e as Answered)) return true;
      // Some nodes send a refusal with status 400.
      return status !== undefined && status > 400;
    }) !== null
  );
}

const saysTooMany = ({ name, code, status, details }: Answered): boolean =>
  name === 'LimitExceededRpcError' ||
  status === 429 ||
  (code !== undefined && OVER_LIMIT.has(code)) ||
  TOO_MANY.test(details ?? '');

/** Whether the endpoint turned the request away unread because it had too many. */
function isOverLimit(error: unknown): boolean {
  if (!isEndpointFailure(error) || mayHaveActed(error)) return false;
  return (error as BaseError).walk((e) => saysTooMany(e as Answered)) !== null;
}

/** Whether the endpoint ran the call and it failed, which its words or the revert data tell. */
function refusesTheCall(error: BaseError): boolean {
  // The words of an error page are not a node's.
  if (error.walk((e) => e instanceof HttpRequestError)) return false;
  return (
    error.walk((e) => {
      const { name, data, details } = e as Answered;
      if (name === 'ExecutionRevertedError' || REFUSED.test(details ?? '')) return true;
      return typeof data === 'string' && data.startsWith('0x');
    }) !== null
  );
}
