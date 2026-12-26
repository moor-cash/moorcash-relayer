import { relayerRegistryAbi } from '@moor/contracts';
import { getAddress } from 'viem';
import type { Address, PublicClient } from 'viem';

import type { Logger } from './log';
import { isAllowedUrl, outbound } from './outbound';
import { documentExpiry } from './sealing';
import type { SignedDocument } from './sealing';

const PAGE = 100n;
/** The registry is append-only, so the scan stops somewhere; the app stops at the same number. */
const MAX_RELAYERS = 500;
const REFRESH_MS = 60_000;
const DOCUMENT_TIMEOUT_MS = 5_000;
const MAX_FEES_BYTES = 64 * 1024;
const FETCHES_AT_ONCE = 16;

export interface DirectoryOptions {
  client: Pick<PublicClient, 'readContract'>;
  registry: Address;
  own: { address: Address; document(): Promise<SignedDocument> };
  log: Logger;
  allowLocal?: boolean;
  now?: () => number;
}

interface Entry {
  url: string;
  signed?: SignedDocument;
  expires?: number;
}

/**
 * The active relayers of RelayerRegistry with the document each one signs. Requests are carried only to relayers in
 * here, and wallets read everyone's document from one place, so no relayer learns who has the app open.
 */
export class Directory {
  private entries = new Map<Address, Entry>();
  private timer: NodeJS.Timeout | undefined;

  constructor(private readonly options: DirectoryOptions) {}

  start(): void {
    const run = () =>
      void this.refresh()
        .catch((error: unknown) =>
          this.options.log.warn('directory not refreshed', {
            error: error instanceof Error ? error.name : 'unknown',
          }),
        )
        .finally(() => {
          this.timer = setTimeout(run, REFRESH_MS);
          this.timer.unref();
        });
    run();
  }

  stop(): void {
    clearTimeout(this.timer);
  }

  /** The registered URL of an active relayer. */
  urlOf(relayer: Address): string | undefined {
    return this.entries.get(getAddress(relayer))?.url;
  }

  async documents(): Promise<Record<string, SignedDocument>> {
    const now = this.now();
    const out: Record<string, SignedDocument> = {};
    for (const [address, { signed, expires }] of this.entries) {
      if (signed && expires && expires > now) out[address.toLowerCase()] = signed;
    }
    const { own } = this.options;
    out[own.address.toLowerCase()] = await own.document();
    return out;
  }

  async refresh(): Promise<void> {
    const active = await this.active();
    const next = new Map<Address, Entry>();
    const queue = [...active];
    const worker = async () => {
      for (let item = queue.pop(); item; item = queue.pop()) {
        const { address, url } = item;
        const before = this.entries.get(address);
        // A relayer that misses one round keeps the document it signed until that runs out.
        const kept = before?.url === url ? before : undefined;
        next.set(address, { url, ...kept, ...(await this.read(address, url)) });
      }
    };
    await Promise.all(Array.from({ length: FETCHES_AT_ONCE }, worker));
    this.entries = next;
  }

  private async active(): Promise<{ address: Address; url: string }[]> {
    const { client, registry, allowLocal, own } = this.options;
    const contract = { address: registry, abi: relayerRegistryAbi } as const;
    const count = Number(await client.readContract({ ...contract, functionName: 'relayerCount' }));
    const addresses: Address[] = [];
    for (let at = 0; at < Math.min(count, MAX_RELAYERS); at += Number(PAGE)) {
      addresses.push(
        ...(await client.readContract({
          ...contract,
          functionName: 'activeRelayers',
          args: [BigInt(at), PAGE],
        })),
      );
    }
    const infos = await Promise.all(
      addresses.map((relayer) =>
        client.readContract({ ...contract, functionName: 'relayerInfo', args: [relayer] }),
      ),
    );
    return addresses.flatMap((address, i) => {
      const { url } = infos[i]!;
      if (address === own.address || !isAllowedUrl(url, allowLocal)) return [];
      return [{ address, url: url.replace(/\/+$/, '') }];
    });
  }

  private async read(relayer: Address, url: string): Promise<Partial<Entry>> {
    try {
      const { status, body } = await outbound(`${url}/fees`, {
        method: 'GET',
        timeoutMs: DOCUMENT_TIMEOUT_MS,
        maxBytes: MAX_FEES_BYTES,
        ...(this.options.allowLocal && { allowLocal: true }),
      });
      if (status !== 200) return {};
      const signed = JSON.parse(body.toString('utf8')) as SignedDocument;
      const expires = await documentExpiry(relayer, signed, this.now());
      if (expires === null) return {};
      return { signed: { document: signed.document, signature: signed.signature }, expires };
    } catch {
      return {};
    }
  }

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }
}
