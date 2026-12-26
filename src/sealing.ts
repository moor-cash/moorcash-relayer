import { randomInt } from 'node:crypto';

import { AEAD_AES_128_GCM, CipherSuite, KDF_HKDF_SHA256, KEM_DHKEM_P256_HKDF_SHA256 } from 'hpke';
import { KeyConfig, OHTTPServer } from 'ohttp-ts';
import type { KeyConfigWithPrivate } from 'ohttp-ts';
import { getAddress, isAddress, isHex, verifyMessage } from 'viem';
import type { Address, Hex } from 'viem';

/**
 * Requests sealed to this relayer (ADR-0050) with the encapsulation of Oblivious HTTP (RFC 9458), so an IP relay carries a request it cannot
 * read and this relayer reads a request whose sender it cannot see. docs/api.md describes the messages.
 */

/** Every sealed request is padded to this, so a send, a withdrawal, a swap and a status check look alike. */
export const SEALED_REQUEST_BYTES = 40 * 1024;
/** Answers are padded to a multiple of this. */
export const SEALED_REPLY_BLOCK = 2048;
/** Room for the RFC 9458 header, the encapsulated key and the tag around a request. */
export const MAX_SEALED_BODY_BYTES = SEALED_REQUEST_BYTES + 256;

/** RFC 9458 section 4.6: what is sealed is JSON and not Binary HTTP, so it has labels and media types of its own. */
export const SEALED_TYPES = {
  request: 'application/vnd.moor.sealed-request',
  reply: 'application/vnd.moor.sealed-reply',
} as const;
export const SEALED_LABELS = {
  requestLabel: 'moor relay request',
  responseLabel: 'moor relay response',
} as const;

const DOCUMENT_PREFIX = 'Moor relayer document\n';
/** How long wallets and IP relays may use a document, and so how long a retired key still has to open requests. */
export const DOCUMENT_LIFE_MS = 2 * 60 * 60_000;
const DOCUMENT_REFRESH_MS = 10 * 60_000;
const KEY_LIFE_MS = 12 * 60 * 60_000;
const MAX_DOCUMENT_CHARS = 16_384;

/** A wallet that can sign the document; the relayer's hot wallet. */
export interface DocumentSigner {
  address: Address;
  signMessage(args: { message: string }): Promise<Hex>;
}

/** `document` is JSON text, signed exactly as it stands so nobody has to agree on how to write it again. */
export interface SignedDocument {
  document: string;
  signature: Hex;
}

export interface SealingOptions {
  signer: DocumentSigner;
  fees: () => Record<string, Record<string, string>>;
  /** Whether this relayer also carries requests for others, so wallets know to ask it. */
  forwards: boolean;
  now?: () => number;
}

export interface OpenedRequest {
  text: string;
  reply(status: number, body: unknown): Promise<Uint8Array>;
}

/** The sealed request was made for a key this relayer no longer has, or was not made for it at all. */
export class UnknownKeyError extends Error {
  override name = 'UnknownKeyError';
}

const suite = () => new CipherSuite(KEM_DHKEM_P256_HKDF_SHA256, KDF_HKDF_SHA256, AEAD_AES_128_GCM);

/**
 * The keys requests are sealed to, and the signed document that publishes them. Keys live in memory only and are
 * replaced twice a day, so a server taken later cannot open what passed through it before.
 */
export class Sealing {
  private current: { config: KeyConfigWithPrivate; since: number } | undefined;
  private retired: { config: KeyConfigWithPrivate; until: number }[] = [];
  private nextKeyId = randomInt(256);
  private signed: { value: SignedDocument; at: number } | undefined;
  private refreshing: Promise<SignedDocument> | undefined;

  constructor(private readonly options: SealingOptions) {}

  /** The same copy for everyone who asks within a few minutes. */
  document(): Promise<SignedDocument> {
    if (this.signed && this.now() - this.signed.at < DOCUMENT_REFRESH_MS) {
      return Promise.resolve(this.signed.value);
    }
    this.refreshing ??= this.sign().finally(() => {
      this.refreshing = undefined;
    });
    return this.refreshing;
  }

  async open(sealed: Uint8Array): Promise<OpenedRequest> {
    const now = this.now();
    this.retired = this.retired.filter((k) => k.until > now);
    const keys = [...(this.current ? [this.current] : []), ...this.retired].map((k) => k.config);
    if (keys.length === 0) throw new UnknownKeyError('no key has been published yet');
    const server = new OHTTPServer(keys, {
      ...SEALED_LABELS,
      maxMessageSize: SEALED_REQUEST_BYTES,
    });
    const { request, context } = await server.decapsulate(sealed).catch(() => {
      throw new UnknownKeyError('this request was not sealed to a current key');
    });
    return {
      text: new TextDecoder().decode(request),
      reply: (status, body) =>
        context.encryptResponse(
          padded(JSON.stringify({ status, body }, bigintText), SEALED_REPLY_BLOCK),
        ),
    };
  }

  private async sign(): Promise<SignedDocument> {
    const now = this.now();
    if (!this.current || now - this.current.since >= KEY_LIFE_MS) {
      const config = await KeyConfig.generate(suite(), this.nextKeyId);
      this.nextKeyId = (this.nextKeyId + 1) % 256;
      if (this.current) {
        this.retired.push({ config: this.current.config, until: now + DOCUMENT_LIFE_MS });
      }
      this.current = { config, since: now };
    }
    const document = JSON.stringify({
      version: 1,
      relayer: this.options.signer.address,
      fees: this.options.fees(),
      key: Buffer.from(KeyConfig.serialize(this.current.config)).toString('base64url'),
      forwards: this.options.forwards,
      issued: Math.floor(now / 1000),
      expires: Math.floor((now + DOCUMENT_LIFE_MS) / 1000),
    });
    const signature = await this.options.signer.signMessage({
      message: DOCUMENT_PREFIX + document,
    });
    const value = { document, signature };
    this.signed = { value, at: now };
    return value;
  }

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }
}

/**
 * Whether `value` is a document `relayer` signed and that is still good. Returns when it expires, in milliseconds,
 * or null.
 */
export async function documentExpiry(
  relayer: Address,
  value: unknown,
  now: number,
): Promise<number | null> {
  if (!isRecord(value) || typeof value.document !== 'string' || !isHex(value.signature)) {
    return null;
  }
  if (value.document.length > MAX_DOCUMENT_CHARS) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(value.document);
  } catch {
    return null;
  }
  if (!isRecord(parsed) || parsed.version !== 1) return null;
  if (typeof parsed.relayer !== 'string' || !isAddress(parsed.relayer, { strict: false }))
    return null;
  if (getAddress(parsed.relayer) !== getAddress(relayer)) return null;
  const { expires } = parsed;
  if (typeof expires !== 'number' || !Number.isSafeInteger(expires)) return null;
  const expiresMs = expires * 1000;
  if (expiresMs <= now || expiresMs > now + 2 * DOCUMENT_LIFE_MS) return null;
  const valid = await verifyMessage({
    address: relayer,
    message: DOCUMENT_PREFIX + value.document,
    signature: value.signature,
  }).catch(() => false);
  return valid ? expiresMs : null;
}

/** JSON text followed by spaces up to a multiple of `block`; JSON.parse ignores them. */
function padded(text: string, block: number): Uint8Array {
  const bytes = new TextEncoder().encode(text);
  const out = new Uint8Array(Math.ceil(bytes.length / block) * block).fill(0x20);
  out.set(bytes);
  return out;
}

const bigintText = (_key: string, value: unknown) =>
  typeof value === 'bigint' ? value.toString() : value;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
