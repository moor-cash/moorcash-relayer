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
/** A node or a gateway that stopped waiting can say so under any code. */
const GAVE_UP = /timed? ?-?out|deadline exceeded/i;
/** What nodes say of a transaction they already have, and of one whose number is taken. */
const HAS_IT = /already ?known|\bknown transaction|already imported/i;
const NUMBER_TAKEN = /nonce (is )?too low|old ?nonce|underpriced|could not replace/i;
/** One whose number comes after a number the node has not seen yet. */
const TOO_EARLY = /nonce (is )?too high|nonce gap/i;
/** Failures to get as far as the endpoint. */
const NOT_REACHED = new Set([
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'UND_ERR_CONNECT_TIMEOUT',
]);
/** Some nodes put a call that reverted or ran out of gas under the code or the status for their own failures. */
const REFUSED = /revert|out of gas/i;

/** How long to wait before each further round of asking. */
const PAUSES_MS = [200, 400, 800];

const UNANSWERED = new Set(['TimeoutError', 'WebSocketRequestError', 'SocketClosedError']);

interface RpcCall {
  method: string;
  params?: unknown;
}
type Request = (args: RpcCall) => Promise<unknown>;

/** One endpoint failed and may have passed a transaction on before it did; another has refused it since. */
export class MaybeSentError extends BaseError {
  constructor(failure: Error) {
    super('One endpoint may have taken the transaction in; another refused it.', {
      cause: failure,
      name: 'MaybeSentError',
    });
  }
}

/** One chain's RPC endpoints, asked in order until one answers. The agent moves a sick one to the back. */
export class RpcPool {
  private order: readonly number[];
  /** Questions an endpoint turned away because it had too many. */
  turnedAway = 0;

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
      const options = { timeout: single ? SINGLE_TIMEOUT_MS : TIMEOUT_MS, retryCount: 0 };
      return url.startsWith('ws') ? webSocket(url, options) : http(url, options);
    });
    return (params) => {
      const requests = transports.map(
        (transport) => transport({ ...params, retryCount: 0 }).request as Request,
      );
      return custom(
        { request: (args: RpcCall) => this.ask(requests, args) },
        { retryCount: 0 },
      )(params);
    };
  }

  private async ask(requests: readonly Request[], args: RpcCall): Promise<unknown> {
    const sends = args.method === 'eth_sendRawTransaction';
    let failure: BaseError | undefined;
    let asked = this.order;
    for (let round = 0; ; round++) {
      const again: number[] = [];
      for (const i of asked) {
        try {
          return await requests[i]!(args);
        } catch (error) {
          if (!isEndpointFailure(error)) {
            if (!sends) throw error;
            const hash = keccak256((args.params as [Hex])[0]);
            if (saysItHasIt(error)) return hash;
            if (failure && (await hasIt(requests[i]!, hash))) return hash;
            // An endpoint that broke down with the transaction in its hands can be what took the number.
            const unsure = mayHaveActed(failure) || (wasRead(failure) && isNumberTaken(error));
            if (failure && unsure) throw new MaybeSentError(failure);
            throw error;
          }
          // A lone one gets another chance whatever ails it; of several, those that only had too many questions.
          if (isOverLimit(error)) this.turnedAway++;
          if (requests.length === 1 || isOverLimit(error)) again.push(i);
          if (weight(error) >= weight(failure)) failure = error;
        }
      }
      const pause = PAUSES_MS[round];
      if (!again.length || pause === undefined) throw failure ?? new Error('no endpoint to ask');
      // Not all at the same moment again.
      await new Promise((resolve) => setTimeout(resolve, pause * (0.75 + Math.random() / 2)));
      asked = again;
    }
  }
}

/** An endpoint can pass a transaction on and then fail to answer: the next one then has it. */
const hasIt = (request: Request, hash: Hex): Promise<boolean> =>
  request({ method: 'eth_getTransactionByHash', params: [hash] }).then(Boolean, () => false);

/** Of several failures, the one that says most about whether the request was carried out is kept. */
function weight(failure: BaseError | undefined): number {
  if (mayHaveActed(failure)) return 2;
  return wasRead(failure) ? 1 : 0;
}

/** Whether an endpoint may have carried out a request it did not answer. One that turns it away over a limit has not. */
export function mayHaveActed(error: unknown): boolean {
  if (!(error instanceof BaseError) || !isReached(error)) return false;
  return (
    error.walk((e) => {
      if (e instanceof HttpRequestError) return e.status === undefined || e.status >= 500;
      const { name, status, details } = e as Answered;
      return UNANSWERED.has(name) || status === 504 || gaveUp(details);
    }) !== null
  );
}

/** Whether a request that failed had come as far as the node. */
export const wasRead = (failure: unknown): boolean =>
  failure instanceof BaseError && isReached(failure) && !isOverLimit(failure);

const isReached = (failure: BaseError): boolean =>
  failure.walk((e) => NOT_REACHED.has(String((e as { code?: unknown }).code))) === null;

/** Whether a node refused a transaction because another one has its number. */
export const isNumberTaken = (error: unknown): boolean => says(NUMBER_TAKEN, error);

/** Whether a node refused a transaction because the ones before it had not arrived. */
export const isTooEarly = (error: unknown): boolean => says(TOO_EARLY, error);

const saysItHasIt = (error: unknown): boolean => says(HAS_IT, error);

const says = (words: RegExp, error: unknown): boolean =>
  error instanceof BaseError &&
  error.walk((e) => words.test((e as Answered).details ?? '')) !== null;

const gaveUp = (details: string | undefined): boolean => GAVE_UP.test(details ?? '');

/** What viem keeps of an endpoint's answer; `status` where it came with an HTTP error. */
type Answered = Error & { code?: number; status?: number; data?: unknown; details?: string };

export function isEndpointFailure(error: unknown): error is BaseError {
  if (!(error instanceof BaseError) || refusesTheCall(error)) return false;
  return (
    error.walk((e) => {
      const { name, status, details } = e as Answered;
      if (ENDPOINT_FAILURES.has(name) || saysTooMany(e as Answered) || gaveUp(details)) return true;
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
  return error.walk((e) => saysTooMany(e as Answered)) !== null;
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
