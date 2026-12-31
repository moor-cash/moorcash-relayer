import { spawn, spawnSync } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import {
  KIND,
  MINT_BYTES,
  PoolAccounts,
  TOKEN_PROGRAM,
  TREE_HEAD_BYTES,
  WRAPPED_SOL,
  accountKeys,
  createAccount,
  createTokenAccount,
  decodePayload,
  encodePayload,
  keyBytes,
  largeMessage,
  loadPool,
  newestRootOffset,
  openVault,
  programAddress,
  readTokenAmount,
  readTree,
  sendAndConfirm,
  signedTransaction,
  solanaRpc,
  toBase58,
  tokenAccountOf,
  transact,
  transactAccounts,
} from '@moor/shielded/solana';
import type {
  AccountMeta,
  Instruction,
  Payload,
  PoolState,
  RouteAccount,
  SolanaAddress,
  SolanaRpc,
} from '@moor/shielded/solana';
import { ed25519 } from '@noble/curves/ed25519';
import { bytesToBigInt, concatBytes, zeroAddress } from 'viem';

import { TSX, fieldElement, freePort, keyOf, littleU64, random } from './solana-node';
import type { Key } from './solana-node';

/**
 * A Solana chain on this computer with a Moor Pool on it, for tests that need the program's own answers and what things
 * really cost. It takes a free port of its own. The contracts repository builds the files; without them the tests that
 * need it are skipped.
 */
const CONTRACTS = resolve(process.env.MOOR_CONTRACTS_DIR ?? '../mc-solana', 'solana');
const LOCALNET = resolve(
  process.env.MOOR_LOCALNET ?? '../target-net/debug/moor-solana-localnet.exe',
);
const PROGRAMS = {
  /** The program as it ships. */
  checked: join(CONTRACTS, 'target/deploy/moor_pool.so'),
  /** The same with the proof check off, so a test can make any transaction it likes. */
  any: join(CONTRACTS, 'target/test-programs/moor_pool_any_proof.so'),
};
const EXCHANGE = join(CONTRACTS, 'target/deploy/moor_exchange.so');
const FIXTURES = join(CONTRACTS, 'tests/fixtures');
const TREE_BYTES = '165048';

export const SOL = 1_000_000_000n;
export const hasLocalChain = [LOCALNET, EXCHANGE, ...Object.values(PROGRAMS)].every(existsSync);

/** Moor's fee out of what enters or leaves, rounded as the pool rounds it. */
const feeOf = (entered: bigint, bps: bigint) => (entered * bps + 5_000n) / 10_000n;

export class LocalChain {
  readonly usdc = keyOf('usdc').address;
  readonly exchange = keyOf('exchange').address;
  readonly desk = programAddress(this.exchange, ['exchange']).address;

  private constructor(
    readonly url: string,
    readonly rpc: SolanaRpc,
    readonly pool: PoolAccounts,
    readonly state: PoolState,
    private readonly folder: string,
    private readonly process: ChildProcess,
  ) {}

  static async open(proofs: keyof typeof PROGRAMS): Promise<LocalChain> {
    const folder = mkdtempSync(join(tmpdir(), 'moor-relayer-test-'));
    const port = await freePort();
    const chain = spawn(
      LOCALNET,
      [
        String(port),
        join(folder, 'chain.log'),
        `${toBase58(keyOf('program').address)}=${PROGRAMS[proofs]}`,
        `${toBase58(keyOf('exchange').address)}=${EXCHANGE}`,
      ],
      { stdio: ['ignore', 'pipe', 'inherit'] },
    );
    await new Promise<void>((up, down) => {
      chain.stdout.once('data', () => up());
      chain.once('exit', () => down(new Error('the local chain did not start')));
    });
    const url = `http://127.0.0.1:${port}`;
    const setup = spawnSync(
      process.execPath,
      ['--import', TSX, 'scripts/solana-local.ts', url, TREE_BYTES, folder],
      { cwd: realpathSync('node_modules/@moor/shielded'), encoding: 'utf8' },
    );
    if (setup.status !== 0) {
      chain.kill();
      throw new Error(setup.stderr);
    }
    const at = JSON.parse(setup.stdout) as Record<string, { hex: SolanaAddress }>;
    const rpc = solanaRpc(url);
    const { ref, state } = await loadPool(rpc, at.program!.hex, at.pool!.hex);
    return new LocalChain(url, rpc, new PoolAccounts(ref), state, folder, chain);
  }

  async close(): Promise<void> {
    const over = new Promise((done) => this.process.once('exit', done));
    this.process.kill();
    await over;
    rmSync(this.folder, { recursive: true, force: true });
  }

  /** The key file of the relayer that the local setup gave some SOL. */
  get relayerKeyFile(): string {
    return join(this.folder, 'relayer-key.json');
  }

  async newKey(name: string, lamports: bigint): Promise<Key> {
    const key = keyOf(name);
    await this.rpc.call('requestAirdrop', [toBase58(key.address), Number(lamports)]);
    return key;
  }

  async tree() {
    const head = { offset: 0, length: TREE_HEAD_BYTES };
    return readTree((await this.rpc.account(this.pool.ref.tree, head))!.data);
  }

  private async newestRoot(): Promise<bigint> {
    const slice = { offset: newestRootOffset(await this.tree()), length: 32 };
    return bytesToBigInt((await this.rpc.account(this.pool.ref.tree, slice))!.data);
  }

  async tokens(owner: SolanaAddress, mint = this.usdc): Promise<bigint> {
    const account = await this.rpc.account(tokenAccountOf(owner, mint));
    return account ? readTokenAmount(account.data) : 0n;
  }

  /**
   * A payload whose notes are made up. Only the program without the proof check takes it. A payment says that it names its
   * relayer, which only the proof could show: this program takes it from anybody.
   */
  async payload(terms: Partial<Payload> & Pick<Payload, 'kind'>): Promise<Uint8Array> {
    const { kind, amount = 0n } = terms;
    const bps = kind === KIND.swap ? 20n : 15n;
    let moorFee = 0n;
    if (kind === KIND.deposit) moorFee = feeOf(amount, bps);
    else if (kind !== KIND.send) {
      // The fee is part of what leaves the notes, so it is worked out backwards and then rounded as the pool does.
      moorFee = (amount * bps) / (10_000n - bps);
      while (feeOf(amount + moorFee, bps) > moorFee) moorFee++;
    }
    return encodePayload({
      bound: kind !== KIND.deposit,
      proof: random(192),
      root: await this.newestRoot(),
      nullifiers: Array.from({ length: 3 }, fieldElement),
      commitments: Array.from({ length: 5 }, fieldElement),
      assocRoot: fieldElement(),
      recipient: zeroAddress,
      mint: zeroAddress,
      amount,
      relayerFee: 0n,
      refund: 0n,
      moorFee,
      deadline: BigInt(Math.floor(Date.now() / 1000) + 900),
      feeFromAmount: 0n,
      ciphertexts: Array.from({ length: 5 }, () => random(348)),
      ...terms,
    });
  }

  /** What the play exchange needs to sell `amountIn` lamports for `amountOut` USDC. `extra` makes the route longer. */
  sellSol(amountIn: bigint, amountOut: bigint, extra = 0) {
    const { scratch, scratchIn, scratchOut } = this.pool;
    const account = (address: SolanaAddress, writable = false): RouteAccount => ({
      address,
      writable,
      signer: address === scratch,
    });
    const accounts = [
      account(scratch),
      account(scratchIn, true),
      account(scratchOut, true),
      account(tokenAccountOf(this.desk, WRAPPED_SOL), true),
      account(tokenAccountOf(this.desk, this.usdc), true),
      account(this.desk),
      account(TOKEN_PROGRAM),
      ...Array.from({ length: extra }, (_, i) => account(keyOf(`unused ${i}`).address)),
    ];
    return {
      program: this.exchange,
      accounts,
      data: concatBytes([Uint8Array.of(1), littleU64(amountIn), littleU64(amountOut)]),
    };
  }

  async swapPayload(
    amount: bigint,
    out: bigint,
    { extra, ...terms }: Partial<Payload> & { extra?: number } = {},
  ) {
    const route = this.sellSol(amount - (terms.feeFromAmount ?? 0n), out, extra);
    const payload = await this.payload({
      kind: KIND.swap,
      amount,
      swap: {
        mintOut: this.usdc,
        minOut: out - 1n,
        surplusP: fieldElement(),
        surplusCiphertext: random(348),
        route,
      },
      ...terms,
    });
    return { payload, accounts: route.accounts };
  }

  /** Signed and paid by the first key; every other signer has to be named too. */
  async send(instructions: Instruction[], ...signers: Key[]): Promise<{ signature: string }> {
    const { blockhash, lastValidBlockHeight } = await this.rpc.blockhash();
    const message = largeMessage({
      payer: signers[0]!.address,
      instructions,
      blockhash,
      limits: { units: 1_400_000, loadedBytes: 8 << 20 },
    });
    const unsigned = Array.from({ length: message[1]! }, () => new Uint8Array(64));
    const signatures = accountKeys(signedTransaction(message, unsigned))
      .slice(0, message[1])
      .map((address) => {
        const { secret } = signers.find((key) => key.address === address)!;
        return ed25519.sign(message, secret);
      });
    return sendAndConfirm(this.rpc, signedTransaction(message, signatures), lastValidBlockHeight);
  }

  /** A deposit the depositor sends whole, without a relayer. */
  async deposit(amount: bigint, mint: SolanaAddress = zeroAddress, from = keyOf('depositor')) {
    const payload = await this.payload({ kind: KIND.deposit, amount, mint });
    const accounts = transactAccounts(this.pool, from.address, decodePayload(payload));
    return this.send([transact(this.pool, accounts, payload)], from);
  }

  /** A token anybody could make, with a vault of its own and all of it deposited. */
  async newToken(name: string, amount: bigint): Promise<SolanaAddress> {
    const maker = await this.newKey('maker of tokens', 10n * SOL);
    const mint = keyOf(name);
    const token = (accounts: AccountMeta[], ...data: Uint8Array[]) => ({
      program: TOKEN_PROGRAM,
      accounts,
      data: concatBytes(data),
    });
    const itself = { address: mint.address, writable: true };
    const held = { address: tokenAccountOf(maker.address, mint.address), writable: true };
    const rent = await this.rpc.rent(MINT_BYTES);
    await this.send(
      [
        createAccount(maker.address, mint.address, rent, MINT_BYTES, TOKEN_PROGRAM),
        // `InitializeMint2` without decimals or somebody who can freeze it, and then `MintTo`.
        token([itself], Uint8Array.of(20, 0), keyBytes(maker.address), Uint8Array.of(0)),
        createTokenAccount(maker.address, maker.address, mint.address),
        token(
          [itself, held, { address: maker.address, signer: true }],
          Uint8Array.of(7),
          littleU64(amount),
        ),
        openVault(this.pool, maker.address, mint.address),
      ],
      maker,
      mint,
    );
    await this.deposit(amount, mint.address, maker);
    return mint.address;
  }

  /** A transaction with a real proof, in the order they were made for this pool. */
  fixture(name: string) {
    return JSON.parse(readFileSync(join(FIXTURES, `${name}.json`), 'utf8')) as {
      payload: `0x${string}`;
      accounts: { address: string; writable: boolean }[];
    };
  }
}
