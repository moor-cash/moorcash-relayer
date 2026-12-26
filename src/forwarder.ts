import type { Address } from 'viem';

import type { Directory } from './directory';
import { outbound } from './outbound';
import { RelayError } from './relayer';
import type { SignedDocument } from './sealing';
import { SEALED_REPLY_BLOCK, SEALED_TYPES } from './sealing';

const FORWARD_TIMEOUT_MS = 15_000;
const MAX_REPLY_BYTES = 8 * SEALED_REPLY_BLOCK;

/**
 * Carries sealed requests to other relayers (ADR-0050 D2). It learns the sender's address and which relayer they
 * chose, never the request; the relayer learns the request and only this server's address. Nothing is kept. A request
 * for this very relayer is refused, since it would then know both.
 */
export class Forwarder {
  constructor(
    private readonly directory: Pick<Directory, 'urlOf' | 'documents'>,
    private readonly allowLocal = false,
  ) {}

  documents(): Promise<Record<string, SignedDocument>> {
    return this.directory.documents();
  }

  async forward(to: Address, body: Uint8Array): Promise<Uint8Array> {
    const url = this.directory.urlOf(to);
    if (!url) {
      throw new RelayError('unknown_relayer', 'requests for this relayer are not carried here');
    }
    const answer = await outbound(`${url}/v1/sealed`, {
      method: 'POST',
      contentType: SEALED_TYPES.request,
      body,
      timeoutMs: FORWARD_TIMEOUT_MS,
      maxBytes: MAX_REPLY_BYTES,
      allowLocal: this.allowLocal,
    }).catch(() => {
      throw new RelayError('relayer_unreachable', 'that relayer did not answer');
    });
    if (answer.status === 200 && answer.contentType.startsWith(SEALED_TYPES.reply)) {
      return answer.body;
    }
    // The relayer's own words are not passed on: an unsealed answer says nothing a wallet could rely on.
    if (answer.status === 422) {
      throw new RelayError('unknown_key', 'that relayer has a new key; read its document again');
    }
    if (answer.status === 429) throw new RelayError('rate_limited', 'that relayer is busy');
    throw new RelayError('relayer_unreachable', 'that relayer did not take the request');
  }
}
