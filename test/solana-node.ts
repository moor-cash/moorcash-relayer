import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { createRequire } from 'node:module';
import { connect, createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import {
  PoolAccounts,
  SYSTEM_PROGRAM,
  SolanaNodeError,
  SolanaRpcError,
  TOKEN_PROGRAM,
  decodePayload,
  encodePayload,
  firstSignature,
  fromBase58,
  keyBytes,
  messageOf,
  readMessage,
  signatureText,
  toBase58,
} from '@moor/shielded/solana';
import type {
  AccountInfo,
  DecodedPayload,
  Payload,
  SignatureInfo,
  SolanaAddress,
  SolanaRpc,
  TransactionInfo,
} from '@moor/shielded/solana';
import { ed25519 } from '@noble/curves/ed25519';
import { sha256 } from '@noble/hashes/sha2';
import { bytesToBigInt, bytesToHex, concatBytes, hexToBytes, numberToBytes, toBytes } from 'viem';
import type { Hex } from 'viem';

import samples from './fixtures/solana.json';

/** What the tests of the Solana relayer share: the samples, a node made up here, and the relayer as a process. */

export const TSX = pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href;
/** The order of the curve's scalar field: every note value lies below it. */
const FIELD = 0x73eda753299d7d483339d80809a1d80553bda402fffe5bfeffffffff00000001n;

export interface Key {
  secret: Uint8Array;
  address: SolanaAddress;
}

/** The keys of the local pool are the hashes of their names, as `scripts/solana-local.ts` makes them. */
export function keyOf(name: string): Key {
  const secret = sha256(toBytes(`moor local ${name}`));
  return { secret, address: bytesToHex(ed25519.getPublicKey(secret)) };
}

export const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));
export const littleU64 = (value: bigint | number) =>
  numberToBytes(BigInt(value), { size: 8 }).slice().reverse();
export const random = (bytes: number) => crypto.getRandomValues(new Uint8Array(bytes));
export const fieldElement = () => bytesToBigInt(random(32)) % FIELD;

export const USDC = fromBase58(samples.usdc);
export const RECIPIENT = fromBase58(samples.recipient);
export const samplePool = () =>
  new PoolAccounts({
    program: fromBase58(samples.program),
    pool: fromBase58(samples.pool),
    tree: fromBase58(samples.tree),
    feeRecipient: fromBase58(samples.fees),
  });
const TREE = fromBase58(samples.tree);
const PROGRAM = fromBase58(samples.program);
/** The samples were proved for a deadline in 2100, so any clock before it will do. */
export const NOW = 1_800_000_000_000;

export type Sample =
  'deposit-sol' | 'withdraw-sol-fee-lane' | 'withdraw-usdc-fee-from-amount' | 'send-usdc-fee-lane';
export const sample = (name: Sample) => hexToBytes(samples[name].payload as Hex);
export const sampleSwap = () => ({
  payload: hexToBytes(samples['swap-sol-usdc'].payload as Hex),
  // The route's own accounts come after the 24 that every swap has.
  accounts: samples['swap-sol-usdc'].accounts
    .slice(24)
    .map(({ address, writable }) => ({ address: fromBase58(address), writable })),
});

/** A sample with other terms. The proof no longer fits, which only the program can tell. */
export function changed(name: Sample, terms: Partial<Payload>): Uint8Array {
  const { swap, ...rest } = decodePayload(sample(name));
  if (swap) throw new Error('a swap needs its route');
  return encodePayload({ ...rest, ...terms });
}
/** The same with notes of its own, so it does not collide with another one on its way. */
export const another = (name: Sample, terms: Partial<Payload> = {}) =>
  changed(name, { nullifiers: Array.from({ length: 3 }, fieldElement), ...terms });

/** The sample of a swap with a route so long that no transaction has room for its payload. */
export function longSwap(terms: Partial<Payload> = {}) {
  const { payload, accounts } = sampleSwap();
  const { swap, ...rest } = decodePayload(payload);
  const more = Array.from({ length: 30 }, (_, i) => ({
    address: keyOf(`stop ${i}`).address,
    writable: false,
  }));
  const { route, ...sides } = swap!;
  const flags = [...route.flags, ...more.map(() => ({ writable: false, signer: false }))];
  const all = [...accounts, ...more];
  return {
    payload: encodePayload({
      ...rest,
      nullifiers: Array.from({ length: 3 }, fieldElement),
      ...terms,
      swap: {
        ...sides,
        route: { ...route, accounts: all.map(({ address }, i) => ({ address, ...flags[i]! })) },
      },
    }),
    accounts: all,
  };
}

const contains = (bytes: Uint8Array, part: SolanaAddress) =>
  Buffer.from(bytes).includes(Buffer.from(keyBytes(part)));
/** A transaction that only hashes: it names the tree and carries no payload. */
export const isAdvance = (transaction: Uint8Array) =>
  transaction.length < 400 && contains(transaction, TREE);
export const isPayment = (transaction: Uint8Array) =>
  transaction.length >= 400 && contains(transaction, TREE);
export const names = contains;
export const customError = (code: number, instruction = 0) => ({
  InstructionError: [instruction, { Custom: code }],
});

/** Takes every transaction in, works the tree through as the program would, and counts what the relayer pays. */
export class FakeNode implements Partial<SolanaRpc> {
  readonly sent: Uint8Array[] = [];
  /** Accounts that exist, besides the tree. */
  readonly present = new Map<SolanaAddress, AccountInfo>([
    [samplePool().vault(USDC).vault, { lamports: 1n, owner: PROGRAM, data: new Uint8Array(152) }],
  ]);
  funds = 5_000_000_000n;
  /** Far below the real rents: the samples were proved with fees of 40,000 lamports and 5,000 units of USDC. */
  emptyRent = 1_000n;
  byteRent = 10n;
  height = 1n;
  queued = 0n;
  hashed = 0n;
  /** Notes one `advance` puts under a root; all that wait unless a test says otherwise. */
  hashesEach: bigint | undefined;
  /** Whether `advance` gets anywhere, as far as this node says. */
  treeMoves = true;
  /** How many more times it turns away whoever asks for the tree. */
  treeRefusals = 0;
  /** A real node answers with the same blockhash until its next block. */
  block: number | undefined;
  /** What a trial of a transaction ends with, or null when it works. */
  trial: (transaction: Uint8Array) => unknown = () => null;
  /** What becomes of a payment once it is sent. */
  outcome: 'lands' | 'fails' | 'never' = 'lands';
  /** Which transactions that goes for. */
  concerns: (transaction: Uint8Array) => boolean = isPayment;
  /** Answers nothing about accounts. */
  silent = false;
  /** What it says to every transaction and every trial instead of taking it. */
  trouble: Error | undefined;
  readonly transactions = new Map<string, TransactionInfo>();
  readonly history = new Map<SolanaAddress, SignatureInfo[]>();
  readonly calls: string[] = [];

  call = <T>(method: string, params: readonly unknown[]): Promise<T> => {
    this.calls.push(method);
    const [first] = params;
    if (method === 'sendTransaction') return this.send(fromBase64(first)) as Promise<T>;
    if (method === 'simulateTransaction') {
      if (this.trouble) return Promise.reject(this.trouble);
      return Promise.resolve({ value: { err: this.trial(fromBase64(first)) } } as T);
    }
    if (method === 'getMultipleAccounts') {
      return this.accounts((first as string[]).map(fromBase58)).then(
        (value) =>
          ({
            value: value.map((found) => found && { lamports: 1, owner: toBase58(found.owner) }),
          }) as T,
      );
    }
    return Promise.reject(new Error(`not used: ${method}`));
  };
  slot = () => Promise.resolve(1n);
  blockhash = () =>
    Promise.resolve({
      blockhash: new Uint8Array(32).fill(this.block ?? 1 + (this.sent.length % 250)),
      lastValidBlockHeight: 150n,
    });
  blockHeight = () => Promise.resolve(this.height);
  balance = () => Promise.resolve(this.funds);
  rent = (bytes: number) => Promise.resolve(this.emptyRent + BigInt(bytes) * this.byteRent);
  account = (
    address: SolanaAddress,
    slice?: { offset: number; length: number },
  ): Promise<AccountInfo | null> => {
    if (address === TREE && this.treeRefusals-- <= 0) {
      const { data, ...rest } = this.tree();
      const { offset, length } = slice ?? { offset: 0, length: data.length };
      return Promise.resolve({ ...rest, data: data.slice(offset, offset + length) });
    }
    if (address === TREE || this.silent) return Promise.reject(noAnswer('getAccountInfo'));
    return Promise.resolve(this.present.get(address) ?? null);
  };
  accounts = (addresses: readonly SolanaAddress[]) =>
    this.silent
      ? Promise.reject(noAnswer('getMultipleAccounts'))
      : Promise.resolve(addresses.map((a) => this.present.get(a) ?? null));
  signatures = (address: SolanaAddress) =>
    this.silent
      ? Promise.reject(noAnswer('getSignaturesForAddress'))
      : Promise.resolve(this.history.get(address) ?? []);
  transaction = (signature: string) => Promise.resolve(this.transactions.get(signature) ?? null);
  statuses = (signatures: readonly string[]) =>
    Promise.resolve(
      signatures.map((signature) => {
        const sent = this.sent.find((t) => signatureOf(t) === signature);
        if (!sent || (this.outcome === 'never' && this.concerns(sent))) return null;
        const err = this.outcome === 'fails' && this.concerns(sent) ? customError(98) : null;
        return { slot: 7, err, confirmationStatus: 'confirmed' as const };
      }),
    );
  send = (transaction: Uint8Array) => {
    if (this.trouble) return Promise.reject(this.trouble);
    if (this.sent.some((seen) => bytesToHex(seen) === bytesToHex(transaction))) {
      return Promise.reject(
        new SolanaRpcError('Transaction simulation failed: AlreadyProcessed', -32002, {
          err: 'AlreadyProcessed',
        }),
      );
    }
    this.sent.push(transaction);
    if (isAdvance(transaction) && this.treeMoves) {
      const next = this.hashed + (this.hashesEach ?? this.queued);
      this.hashed = next < this.queued ? next : this.queued;
    }
    return Promise.resolve(signatureOf(transaction));
  };

  get payments(): Uint8Array[] {
    return this.sent.filter(isPayment);
  }

  /** Everything but the tree's work. */
  get own(): Uint8Array[] {
    return this.sent.filter((t) => !isAdvance(t));
  }

  hold(address: SolanaAddress, data: Uint8Array = new Uint8Array(165), owner = TOKEN_PROGRAM) {
    this.present.set(address, { lamports: 1n, owner, data });
  }

  /** A token account that belongs to `owner`. */
  holdTokens(address: SolanaAddress, owner: SolanaAddress) {
    const data = new Uint8Array(165);
    data.set(keyBytes(owner), 32);
    this.hold(address, data);
  }

  /** The payment went through, sent by whomever: its notes are spent, and `signature` is what did it. */
  hasLanded(payload: Uint8Array, signature: string, slot = 9, notes = decodePayload(payload)) {
    const pool = samplePool();
    const seen = { signature, slot, err: null };
    for (const nullifier of decodePayload(payload).nullifiers) {
      const record = pool.spent(nullifier);
      this.hold(record, new Uint8Array(0), PROGRAM);
      // Somebody else tried the same after it, and named the record too.
      this.history.set(record, [{ signature: 'later', slot: slot + 1, err: 'x' }, seen]);
    }
    const inner = [{ program: PROGRAM, data: recordOf(notes) }];
    this.transactions.set(signature, { slot, err: null, fee: 5_000n, signers: [], inner });
  }

  /** An envelope as the program keeps it. */
  holdEnvelope(address: SolanaAddress, writer: SolanaAddress, payload: Uint8Array) {
    const head = concatBytes([
      Uint8Array.of(4, 0, 0, 0, 0, 0, 0, 0),
      keyBytes(writer),
      hexToBytes(fromBase58(samples.pool)),
      littleU64(payload.length).slice(0, 4),
    ]);
    this.hold(address, concatBytes([head, payload]), PROGRAM);
  }

  /** Known roots, which come after the head of the tree. */
  readonly roots: bigint[] = [];

  private tree(): AccountInfo {
    const data = concatBytes([
      Uint8Array.of(2, 0, 0, 0, 0, 0, 0, 0),
      hexToBytes(fromBase58(samples.pool)),
      ...[this.hashed, this.queued, this.hashed, 1, 1].map(littleU64),
      new Uint8Array(32),
      ...this.roots.map((root) => numberToBytes(root, { size: 32 })),
    ]);
    return { lamports: 1n, owner: PROGRAM, data };
  }
}

/** A node that also knows nonce accounts: one is made, and moves on with every transaction that names it. */
export class NonceNode extends FakeNode {
  private step = 0;
  private fresh = () => new Uint8Array(32).fill(100 + ++this.step);
  private write(address: SolanaAddress, owner: Uint8Array) {
    const head = Uint8Array.of(1, 0, 0, 0, 1, 0, 0, 0);
    const data = Uint8Array.from([...head, ...owner, ...this.fresh(), ...littleU64(5_000)]);
    this.present.set(address, { lamports: 1_000n + 80n * 10n, owner: SYSTEM_PROGRAM, data });
  }
  /** What a transaction ends with on chain although its trial went well. */
  fails = false;
  /** Takes transactions and loses them. */
  loses = false;

  override send = async (transaction: Uint8Array) => {
    this.sent.push(transaction);
    this.outcome = this.loses ? 'never' : this.fails ? 'fails' : 'lands';
    if (this.loses) return Promise.resolve('');
    for (const { program, accounts, data } of readMessage(messageOf(transaction)).instructions) {
      if (program !== SYSTEM_PROGRAM) continue;
      if (data[0] === 6) this.write(accounts[0]!.address, data.slice(4));
      if (data[0] === 4) this.write(accounts[0]!.address, hexToBytes(accounts[2]!.address));
    }
    return Promise.resolve(bytesToHex(transaction).slice(0, 20));
  };
}

/** What the program writes down about a payment, as `decodeRecord` reads it. */
function recordOf(payload: DecodedPayload): Uint8Array {
  const word = (value: bigint) => numberToBytes(value, { size: 32 });
  return concatBytes([
    Uint8Array.of(255, 1, payload.kind, payload.commitments.length),
    littleU64(0),
    ...payload.nullifiers.map(word),
    ...payload.commitments.map(word),
    ...payload.ciphertexts,
    word(payload.assocRoot),
    ...[payload.recipient, payload.recipient, payload.mint].map(keyBytes),
    new Uint8Array(5 * 8),
    ...(payload.swap ? [keyBytes(payload.swap.mintOut), new Uint8Array(2 * 8)] : []),
    word(1n),
  ]);
}

const fromBase64 = (text: unknown) => new Uint8Array(Buffer.from(text as string, 'base64'));
const noAnswer = (method: string) => new SolanaNodeError(`${method}: no node answers`);
export const signatureOf = (transaction: Uint8Array) =>
  signatureText(bytesToHex(firstSignature(transaction)));

export const freePort = (): Promise<number> =>
  new Promise((done) => {
    const server = createServer().listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      server.close(() => done(port));
    });
  });

/** The relayer as an operator runs it, in a process and on a port of its own. */
export async function startRelayer(env: Record<string, string>) {
  const port = await freePort();
  const child = spawn(process.execPath, ['--import', TSX, 'src/solana/main.ts'], {
    env: { ...process.env, HOST: '127.0.0.1', PORT: String(port), ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  const exited = new Promise<number | null>((done) => child.once('exit', done));
  await new Promise<void>((up, down) => {
    const read = (part: Buffer) => {
      output += part.toString();
      if (output.includes('"listening"')) up();
    };
    child.stdout.on('data', read);
    child.stderr.on('data', read);
    child.once('exit', () => down(new Error(`the relayer did not start: ${output}`)));
  });
  return {
    port,
    url: `http://127.0.0.1:${port}`,
    exited,
    get running() {
      return child.exitCode === null;
    },
    get output() {
      return output;
    },
    async stop() {
      child.kill();
      await exited;
    },
  };
}

/** Just enough of a node on a port of its own, and a key file, for the relayer's entry point to start. */
export async function relayerSettings() {
  const pool = concatBytes([
    Uint8Array.of(1, 1, 255, 0, 0, 0, 0, 0),
    littleU64(104n),
    new Uint8Array(64),
    keyBytes(TREE),
    keyBytes(fromBase58(samples.fees)),
    littleU64(100_000_000n),
    littleU64(100_000_000n),
  ]);
  const tree = concatBytes([
    Uint8Array.of(2, 0, 0, 0, 0, 0, 0, 0),
    keyBytes(fromBase58(samples.pool)),
    new Uint8Array(72),
  ]);
  const account = (data: Uint8Array) => ({
    lamports: 1,
    owner: samples.program,
    data: [Buffer.from(data).toString('base64'), 'base64'],
  });
  const answers: Record<string, (params: unknown[]) => unknown> = {
    getAccountInfo: ([key]) => ({ value: account(key === samples.pool ? pool : tree) }),
    getMultipleAccounts: ([keys]) => ({ value: (keys as string[]).map(() => null) }),
    getMinimumBalanceForRentExemption: () => 329_600,
    getBalance: () => ({ value: 5_000_000_000 }),
  };
  const node = createHttpServer((req, res) => {
    let text = '';
    req.on('data', (part: Buffer) => (text += part.toString()));
    req.on('end', () => {
      const { method, params } = JSON.parse(text) as { method: string; params: unknown[] };
      res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: answers[method]?.(params) ?? null }));
    });
  });
  await new Promise<void>((done) => node.listen(0, '127.0.0.1', done));
  const folder = mkdtempSync(join(tmpdir(), 'moor-relayer-test-'));
  const { secret, address } = keyOf('some relayer');
  const file = join(folder, 'key.json');
  writeFileSync(file, JSON.stringify([...secret, ...keyBytes(address)]));
  return {
    folder,
    env: {
      SOLANA_RPC_URL: `http://127.0.0.1:${(node.address() as AddressInfo).port}`,
      MOOR_SOLANA_PROGRAM: toBase58(PROGRAM),
      MOOR_SOLANA_POOL: samples.pool,
      SOLANA_KEY_FILE: file,
    },
    close() {
      node.close();
      rmSync(folder, { recursive: true, force: true });
    },
  };
}

/** What comes back for a request line written by hand, or nothing when the connection just ends. */
export const askRaw = (port: number, line: string) =>
  new Promise<string>((done) => {
    let text = '';
    const socket = connect(port, '127.0.0.1', () =>
      socket.write(`${line}\r\nHost: relayer\r\nConnection: close\r\n\r\n`),
    );
    socket.on('data', (part) => (text += part.toString()));
    socket.on('error', () => undefined);
    socket.on('close', () => done(text));
  });
