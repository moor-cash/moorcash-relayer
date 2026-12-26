import type { Server } from 'node:http';

import { AEAD_AES_128_GCM, CipherSuite, KDF_HKDF_SHA256, KEM_DHKEM_P256_HKDF_SHA256 } from 'hpke';
import { KeyConfig, OHTTPClient } from 'ohttp-ts';
import { getAddress } from 'viem';
import type { Address } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { afterEach, describe, expect, it } from 'vitest';

import { Directory } from '../src/directory';
import { Forwarder } from '../src/forwarder';
import { createLogger } from '../src/log';
import { isAllowedUrl, isPublicAddress } from '../src/outbound';
import { Relayer } from '../src/relayer';
import {
  DOCUMENT_LIFE_MS,
  SEALED_LABELS,
  SEALED_REPLY_BLOCK,
  SEALED_REQUEST_BYTES,
  SEALED_TYPES,
  Sealing,
  UnknownKeyError,
  documentExpiry,
} from '../src/sealing';
import type { SignedDocument } from '../src/sealing';
import { createRelayServer } from '../src/server';
import { CHAIN_ID, FakeChain, chainConfig, relayBody } from './helpers';

const suite = new CipherSuite(KEM_DHKEM_P256_HKDF_SHA256, KDF_HKDF_SHA256, AEAD_AES_128_GCM);
const servers: Server[] = [];
let logs: string[] = [];

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map((server) => {
      server.closeAllConnections();
      return new Promise<void>((resolve) => server.close(() => resolve()));
    }),
  );
  logs = [];
});

interface Node {
  address: Address;
  url: string;
  chain: FakeChain;
  relayer: Relayer;
  sealing: Sealing;
  directory: Directory;
}

/** Relayers on this machine that find each other in one registry, each willing to carry for the others. */
async function network(count: number, limits: { sealedRelay?: number } = {}): Promise<Node[]> {
  const registered: { address: Address; url: string }[] = [];
  const client = {
    readContract: ({ functionName, args }: { functionName: string; args?: readonly unknown[] }) => {
      if (functionName === 'relayerCount') return Promise.resolve(BigInt(registered.length));
      if (functionName === 'activeRelayers')
        return Promise.resolve(registered.map((r) => r.address));
      return Promise.resolve(registered.find((r) => r.address === args![0]));
    },
  } as unknown as ConstructorParameters<typeof Directory>[0]['client'];
  const nodes: Node[] = [];
  for (let i = 0; i < count; i++) {
    const log = createLogger('debug', (line) => logs.push(line));
    const chain = new FakeChain();
    const chains = new Map([[CHAIN_ID, { config: chainConfig, backend: chain }]]);
    const relayer = new Relayer({ chains, minDeadlineSeconds: 60, confirmations: 1, log });
    const signer = privateKeyToAccount(generatePrivateKey());
    const sealing = new Sealing({ signer, fees: () => relayer.feeDocument().fees, forwards: true });
    const directory = new Directory({
      client,
      registry: getAddress('0x00000000000000000000000000000000000000ee'),
      own: { address: signer.address, document: () => sealing.document() },
      log,
      allowLocal: true,
    });
    const server = createRelayServer({
      relayer,
      chains,
      relayRateLimit: 100,
      readRateLimit: 100,
      sealing,
      forwarder: new Forwarder(directory, true),
      forwardRateLimit: 100,
      sealedRateLimit: 100,
      sealedRelayRateLimit: limits.sealedRelay ?? 100,
      trustProxyHops: 0,
      log,
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as { port: number };
    const url = `http://127.0.0.1:${port}`;
    registered.push({ address: signer.address, url });
    nodes.push({ address: signer.address, url, chain, relayer, sealing, directory });
  }
  for (const node of nodes) await node.directory.refresh();
  return nodes;
}

/** What a wallet does: seal to the key in the document, send through `via`, open the answer. */
async function sendSealed(signed: SignedDocument, url: string, inner: unknown) {
  const { key } = JSON.parse(signed.document) as { key: string };
  const client = new OHTTPClient(
    suite,
    KeyConfig.parse(Buffer.from(key, 'base64url')),
    SEALED_LABELS,
  );
  const text = new TextEncoder().encode(JSON.stringify(inner));
  const plain = new Uint8Array(SEALED_REQUEST_BYTES).fill(0x20);
  plain.set(text);
  const { encapsulatedRequest, context } = await client.encapsulate(plain);
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': SEALED_TYPES.request },
    body: encapsulatedRequest,
  });
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (response.headers.get('content-type') !== SEALED_TYPES.reply) {
    return {
      http: response.status,
      size: bytes.length,
      plain: JSON.parse(new TextDecoder().decode(bytes)) as { error: { code: string } },
    };
  }
  const opened = new TextDecoder().decode(await context.decryptResponse(bytes));
  return {
    http: response.status,
    size: bytes.length,
    sealed: JSON.parse(opened) as { status: number; body: Record<string, unknown> },
  };
}

describe('a sealed request', () => {
  it('reaches the relayer through another one, which only ever holds the sealed bytes', async () => {
    const [target, carrier] = (await network(2)) as [Node, Node];
    const documents = await carrier.directory.documents();
    const signed = documents[target.address.toLowerCase()]!;
    const forward = `${carrier.url}/v1/forward/${target.address}`;

    const sent = await sendSealed(signed, forward, { relay: relayBody() });
    expect(sent.sealed).toMatchObject({
      status: 200,
      body: { txHash: expect.any(String) as string },
    });
    expect(target.chain.sent).toHaveLength(1);
    expect(carrier.chain.sent).toHaveLength(0);

    const status = await sendSealed(signed, forward, { status: sent.sealed!.body.id });
    expect(status.sealed).toMatchObject({ status: 200, body: { status: 'submitted' } });
    // The carrier cannot tell the two apart by the size of the answer either.
    expect(status.size).toBe(sent.size);
    expect(sent.size % SEALED_REPLY_BLOCK).toBeLessThan(64);
    expect(logs.join('')).not.toMatch(/127\.0\.0\.1/);
  });

  it('gets its refusals sealed too', async () => {
    const [target, carrier] = (await network(2)) as [Node, Node];
    const signed = await target.sealing.document();
    const answer = await sendSealed(signed, `${carrier.url}/v1/forward/${target.address}`, {
      relay: relayBody({ relayerFee: '1' }),
    });
    expect(answer.http).toBe(200);
    expect(answer.sealed).toMatchObject({ status: 400, body: { error: { code: 'fee_too_low' } } });
  });

  it('is refused by the relayer it is for when asked to carry it, and for anyone not registered', async () => {
    const [target] = (await network(2)) as [Node, Node];
    const signed = await target.sealing.document();
    const own = await sendSealed(signed, `${target.url}/v1/forward/${target.address}`, {});
    expect(own).toMatchObject({ http: 404, plain: { error: { code: 'unknown_relayer' } } });
    const stranger = privateKeyToAccount(generatePrivateKey()).address;
    const other = await sendSealed(signed, `${target.url}/v1/forward/${stranger}`, {});
    expect(other).toMatchObject({ http: 404, plain: { error: { code: 'unknown_relayer' } } });
  });

  it('says so when it was sealed to a key this relayer does not have', async () => {
    const [target, carrier] = (await network(2)) as [Node, Node];
    await target.sealing.document();
    const wrong = await carrier.sealing.document();
    const answer = await sendSealed(wrong, `${carrier.url}/v1/forward/${target.address}`, {});
    expect(answer).toMatchObject({ http: 422, plain: { error: { code: 'unknown_key' } } });
  });

  it('limits transactions per carrier without limiting status checks', async () => {
    const [target] = (await network(1, { sealedRelay: 1 })) as [Node];
    const signed = await target.sealing.document();
    const url = `${target.url}/v1/sealed`;
    const first = await sendSealed(signed, url, { relay: relayBody() });
    const second = await sendSealed(signed, url, { relay: relayBody({}, ['71', '72', '73']) });
    expect(second.sealed).toMatchObject({ status: 429, body: { error: { code: 'rate_limited' } } });
    const status = await sendSealed(signed, url, { status: first.sealed!.body.id });
    expect(status.sealed!.status).toBe(200);
  });

  it('refuses a body of the wrong type or too large before opening it', async () => {
    const [target] = (await network(1)) as [Node];
    const post = (type: string, size: number) =>
      fetch(`${target.url}/v1/sealed`, {
        method: 'POST',
        headers: { 'content-type': type },
        body: new Uint8Array(size),
      });
    expect((await post('application/json', 10)).status).toBe(415);
    expect((await post(SEALED_TYPES.request, SEALED_REQUEST_BYTES + 1024)).status).toBe(413);
  });
});

describe('a held transaction', () => {
  it('is checked at once, sent later, and has no hash until then', async () => {
    const [target] = (await network(1)) as [Node];
    const signed = await target.sealing.document();
    const url = `${target.url}/v1/sealed`;
    const held = await sendSealed(signed, url, { relay: relayBody(), hold: 1 });
    expect(held.sealed!.body).toMatchObject({ held: true });
    expect(held.sealed!.body.txHash).toBeUndefined();
    expect(target.chain.sent).toHaveLength(0);
    await new Promise((r) => setTimeout(r, 1_100));
    expect(target.chain.sent).toHaveLength(1);
    const status = await sendSealed(signed, url, { status: held.sealed!.body.id });
    expect(status.sealed!.body).toMatchObject({ status: 'submitted' });
  });

  it('is refused when its deadline would pass while it waits, or the wait is out of range', async () => {
    const [target] = (await network(1)) as [Node];
    const signed = await target.sealing.document();
    const url = `${target.url}/v1/sealed`;
    const deadline = (target.chain.timestamp + 100n).toString();
    const late = await sendSealed(signed, url, { relay: relayBody({ deadline }), hold: 300 });
    expect(late.sealed!.body).toMatchObject({ error: { code: 'deadline_too_soon' } });
    for (const hold of [-1, 1.5, 601, '5']) {
      const bad = await sendSealed(signed, url, { relay: relayBody(), hold });
      expect(bad.sealed!.status).toBe(400);
    }
  });

  it('ends as dropped when it no longer goes through', async () => {
    const [target] = (await network(1)) as [Node];
    const signed = await target.sealing.document();
    const url = `${target.url}/v1/sealed`;
    const held = await sendSealed(signed, url, { relay: relayBody(), hold: 1 });
    target.chain.revert = 'NullifierAlreadySpent';
    await new Promise((r) => setTimeout(r, 1_100));
    const status = await sendSealed(signed, url, { status: held.sealed!.body.id });
    expect(status.sealed!.body).toMatchObject({
      status: 'failed',
      code: 'dropped',
      reason: 'simulation_failed',
    });
    expect(target.chain.sent).toHaveLength(0);
  });
});

describe('the signed document', () => {
  const signer = privateKeyToAccount(generatePrivateKey());
  const other = privateKeyToAccount(generatePrivateKey());
  const make = (now: () => number) =>
    new Sealing({ signer, fees: () => ({ '1': { x: '1' } }), forwards: true, now });

  it('is good only for the relayer that signed it, unchanged, until it expires', async () => {
    const now = 1_900_000_000_000;
    const signed = await make(() => now).document();
    expect(await documentExpiry(signer.address, signed, now)).toBe(now + DOCUMENT_LIFE_MS);
    expect(await documentExpiry(other.address, signed, now)).toBeNull();
    expect(await documentExpiry(signer.address, signed, now + DOCUMENT_LIFE_MS)).toBeNull();
    const edited = { ...signed, document: signed.document.replace('"x":"1"', '"x":"2"') };
    expect(await documentExpiry(signer.address, edited, now)).toBeNull();
    const claimed = {
      ...signed,
      document: signed.document.replace(signer.address, other.address),
    };
    expect(await documentExpiry(other.address, claimed, now)).toBeNull();
    for (const junk of [null, 'x', {}, { document: '{', signature: '0x00' }]) {
      expect(await documentExpiry(signer.address, junk, now)).toBeNull();
    }
  });

  it('is the same copy for everyone within a few minutes', async () => {
    let now = 1_900_000_000_000;
    const sealing = make(() => now);
    const [a, b] = await Promise.all([sealing.document(), sealing.document()]);
    expect(b).toBe(a);
    now += 11 * 60_000;
    expect(await sealing.document()).not.toBe(a);
  });

  it('keeps a replaced key until every document that named it has run out', async () => {
    let now = 1_900_000_000_000;
    const sealing = make(() => now);
    await sealing.document();
    now += 12 * 60 * 60_000 - 60_000;
    const last = await sealing.document();
    now += 11 * 60_000;
    const next = await sealing.document();
    const keyOf = (s: SignedDocument) => (JSON.parse(s.document) as { key: string }).key;
    expect(keyOf(next)).not.toBe(keyOf(last));

    const seal = async (signed: SignedDocument) => {
      const config = KeyConfig.parse(Buffer.from(keyOf(signed), 'base64url'));
      const text = new TextEncoder().encode('{}');
      return (await new OHTTPClient(suite, config, SEALED_LABELS).encapsulate(text))
        .encapsulatedRequest;
    };
    const old = await seal(last);
    expect((await sealing.open(old)).text).toBe('{}');
    now += DOCUMENT_LIFE_MS + 1;
    await expect(sealing.open(old)).rejects.toBeInstanceOf(UnknownKeyError);
  });
});

describe('addresses other people registered', () => {
  it.each([
    '127.0.0.1',
    '10.1.2.3',
    '172.20.0.1',
    '192.168.1.1',
    '169.254.169.254',
    '100.64.0.1',
    '0.0.0.0',
    '::1',
    'fe80::1',
    'fd00::1',
    '::ffff:10.0.0.1',
    '64:ff9b::a00:1',
    '2002:a00:1::',
    'not an address',
  ])('does not connect to %s', (address) => {
    expect(isPublicAddress(address)).toBe(false);
  });

  it.each(['1.1.1.1', '8.8.8.8', '2606:4700::1111'])('connects to %s', (address) => {
    expect(isPublicAddress(address)).toBe(true);
  });

  it('takes only https with a name', () => {
    expect(isAllowedUrl('https://relay.example')).toBe(true);
    for (const url of [
      'http://relay.example',
      'https://1.1.1.1',
      'https://[2606:4700::1111]',
      'https://user:pw@relay.example',
      'https://127.0.0.1',
      'http://localhost:9464',
      'ftp://relay.example',
      'nonsense',
    ]) {
      expect(isAllowedUrl(url), url).toBe(false);
    }
  });
});
