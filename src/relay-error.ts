export type ErrorCode =
  | 'bad_request'
  | 'payload_too_large'
  | 'unsupported_media_type'
  | 'unsupported_chain'
  | 'unsupported_pool'
  | 'relayer_must_be_zero'
  | 'unsupported_transaction'
  | 'fee_too_low'
  | 'deadline_too_soon'
  | 'ciphertext_mismatch'
  | 'simulation_failed'
  | 'conflict'
  | 'rate_limited'
  | 'gas_price_too_high'
  | 'insufficient_relayer_balance'
  | 'unavailable'
  | 'paused'
  | 'not_found'
  | 'unknown_key'
  | 'unknown_relayer'
  | 'relayer_unreachable'
  | 'method_not_allowed'
  | 'internal';

export const HTTP_STATUS: Record<ErrorCode, number> = {
  bad_request: 400,
  payload_too_large: 413,
  unsupported_media_type: 415,
  unsupported_chain: 400,
  unsupported_pool: 400,
  relayer_must_be_zero: 400,
  unsupported_transaction: 400,
  fee_too_low: 400,
  deadline_too_soon: 400,
  ciphertext_mismatch: 400,
  simulation_failed: 422,
  conflict: 409,
  rate_limited: 429,
  gas_price_too_high: 503,
  insufficient_relayer_balance: 503,
  unavailable: 503,
  paused: 503,
  not_found: 404,
  unknown_key: 422,
  unknown_relayer: 404,
  relayer_unreachable: 502,
  method_not_allowed: 405,
  internal: 500,
};

export class RelayError extends Error {
  override name = 'RelayError';
  constructor(
    readonly code: ErrorCode,
    message: string,
    readonly details: { reason?: string; requiredFee?: bigint; retryAfter?: number } = {},
  ) {
    super(message);
  }
}
