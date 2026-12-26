import { lookup as dnsLookup } from 'node:dns';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { BlockList, isIP } from 'node:net';
import type { LookupFunction } from 'node:net';

/**
 * Requests to URLs that other people registered. Anyone who stakes can register any URL, so a name that leads to this
 * machine or its private network is refused, at the moment of connecting: checking earlier could be answered with one
 * address and connected to another.
 */

const PRIVATE = new BlockList();
for (const [net, bits] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
] as const) {
  PRIVATE.addSubnet(net, bits, 'ipv4');
}
// Only global unicast is let through in IPv6, less the ranges that wrap an IPv4 address or are set aside.
const GLOBAL_V6 = new BlockList();
GLOBAL_V6.addSubnet('2000::', 3, 'ipv6');
const RESERVED_V6 = new BlockList();
for (const [net, bits] of [
  ['2001::', 23],
  ['2001:db8::', 32],
  ['2002::', 16],
  ['3fff::', 20],
] as const) {
  RESERVED_V6.addSubnet(net, bits, 'ipv6');
}

export function isPublicAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return !PRIVATE.check(address, 'ipv4');
  if (family === 6) return GLOBAL_V6.check(address, 'ipv6') && !RESERVED_V6.check(address, 'ipv6');
  return false;
}

const publicLookup: LookupFunction = (hostname, options, callback) => {
  dnsLookup(hostname, { ...options, all: true }, (error, found) => {
    if (error) return callback(error, '', 4);
    const usable = found.filter((a) => isPublicAddress(a.address));
    const first = usable[0];
    if (!first) return callback(new Error('not a public address'), '', 4);
    if (options.all) return callback(null, usable);
    callback(null, first.address, first.family);
  });
};

export interface OutboundRequest {
  method: 'GET' | 'POST';
  contentType?: string;
  body?: Uint8Array;
  timeoutMs: number;
  maxBytes: number;
  /** Local testing only: plain http and loopback addresses. */
  allowLocal?: boolean;
}

export interface OutboundResponse {
  status: number;
  contentType: string;
  body: Buffer;
}

/** Whether `url` may be contacted at all; the address behind its name is checked again on connecting. */
export function isAllowedUrl(url: string, allowLocal = false): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.username || parsed.password) return false;
  const host = parsed.hostname.replace(/^\[|\]$/g, '');
  if (allowLocal && (host === '127.0.0.1' || host === 'localhost')) return true;
  return parsed.protocol === 'https:' && isIP(host) === 0;
}

/** Sends nothing about whoever asked for it: no header beyond the content type. Never follows a redirect. */
export function outbound(url: string, options: OutboundRequest): Promise<OutboundResponse> {
  const { allowLocal = false } = options;
  if (!isAllowedUrl(url, allowLocal)) return Promise.reject(new Error('address not allowed'));
  const target = new URL(url);
  const send = target.protocol === 'https:' ? httpsRequest : httpRequest;
  return new Promise((resolve, reject) => {
    const req = send(
      target,
      {
        method: options.method,
        headers: {
          ...(options.contentType && { 'content-type': options.contentType }),
          ...(options.body && { 'content-length': options.body.length }),
        },
        signal: AbortSignal.timeout(options.timeoutMs),
        ...(!allowLocal && { lookup: publicLookup }),
      },
      (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > options.maxBytes) {
            res.destroy(new Error('answer too large'));
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () =>
          resolve({
            status: res.statusCode ?? 0,
            contentType: res.headers['content-type'] ?? '',
            body: Buffer.concat(chunks),
          }),
        );
        res.on('error', reject);
      },
    );
    req.on('error', reject);
    req.end(options.body);
  });
}
