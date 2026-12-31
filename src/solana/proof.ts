import { readFileSync } from 'node:fs';
import { setImmediate as breathe } from 'node:timers/promises';

import { ciphertextHash, dialectOf, solanaChain } from '@moor/shielded';
import { KIND, encodeRoute } from '@moor/shielded/solana';
import type { DecodedPayload, PoolState, RouteAccount, SolanaAddress } from '@moor/shielded/solana';
import { bls12_381 } from '@noble/curves/bls12-381';

/** The key the program checks proofs with, as it holds it: alpha, beta, gamma, delta, then a point per public input. */
const KEY_FILE = new URL('./vk_bls12381_20.bin', import.meta.url);
const G1_BYTES = 96;
const G2_BYTES = 192;
const INPUTS = 20;
/** The parts of a compressed proof end here: A, B and C. */
const PROOF_PARTS = [48, 144, 192] as const;

const { G1, G2 } = bls12_381;
const { Fr, Fp12 } = bls12_381.fields;
type G1Point = typeof G1.ProjectivePoint.BASE;

export type ProofCheck = (
  payload: DecodedPayload,
  route: readonly Pick<RouteAccount, 'address' | 'writable'>[],
  submitter: SolanaAddress,
) => Promise<boolean>;

function readKey(file: string | URL) {
  const bytes = new Uint8Array(readFileSync(file));
  const g1 = (offset: number) =>
    G1.ProjectivePoint.fromHex(bytes.subarray(offset, offset + G1_BYTES));
  const g2 = (offset: number) =>
    G2.ProjectivePoint.fromHex(bytes.subarray(offset, offset + G2_BYTES));
  const points = G1_BYTES + 3 * G2_BYTES;
  return {
    alpha: g1(0),
    beta: g2(G1_BYTES),
    gamma: g2(G1_BYTES + G2_BYTES),
    delta: g2(G1_BYTES + 2 * G2_BYTES),
    constant: g1(points),
    inputs: Array.from({ length: INPUTS }, (_, i) => g1(points + (i + 1) * G1_BYTES)),
  };
}

/**
 * Checks proofs as the program does, for a swap too long to be tried before it is written down. One check takes about a
 * tenth of a second, so they wait for each other, and others get a turn in between.
 */
export function proofCheck(
  pool: Pick<PoolState, 'chainId' | 'domain' | 'feeAsset'>,
  file: string | URL = KEY_FILE,
): ProofCheck {
  let key: ReturnType<typeof readKey> | undefined;
  let last: Promise<unknown> = Promise.resolve();
  const check: ProofCheck = async (payload, route, submitter) => {
    key ??= readKey(file);
    let points: [G1Point, InstanceType<typeof G2.ProjectivePoint>, G1Point];
    try {
      const [a, b, c] = PROOF_PARTS;
      points = [
        G1.ProjectivePoint.fromHex(payload.proof.slice(0, a)),
        G2.ProjectivePoint.fromHex(payload.proof.slice(a, b)),
        G1.ProjectivePoint.fromHex(payload.proof.slice(b, c)),
      ];
      points.forEach((point) => point.assertValidity());
    } catch {
      return false;
    }
    const inputs = publicInputs(pool, payload, route, submitter);
    if (inputs.some((input) => input >= Fr.ORDER)) return false;
    await breathe();
    const sum = key.constant.add(G1.ProjectivePoint.msm(key.inputs, inputs));
    await breathe();
    const [a, b, c] = points;
    const result = bls12_381.pairingBatch([
      { g1: a.negate(), g2: b },
      { g1: sum, g2: key.gamma },
      { g1: c, g2: key.delta },
      { g1: key.alpha, g2: key.beta },
    ]);
    return Fp12.eql(result, Fp12.ONE);
  };
  return (...asked) => {
    const turn = last.then(() => check(...asked));
    last = turn.catch(() => undefined);
    return turn;
  };
}

/** The twenty numbers a proof is about, in the order of the circuit (`terms.rs` of the program). */
export function publicInputs(
  pool: Pick<PoolState, 'chainId' | 'domain' | 'feeAsset'>,
  payload: DecodedPayload,
  accounts: readonly Pick<RouteAccount, 'address' | 'writable'>[],
  submitter: SolanaAddress,
): bigint[] {
  const chain = solanaChain(pool.chainId);
  const dialect = dialectOf(chain);
  const { kind, amount, moorFee, swap } = payload;
  const isSend = kind === KIND.send;
  const swapDataHash =
    swap &&
    dialect.swapDataHash({
      tokenOut: dialect.toInt(swap.mintOut),
      minOut: swap.minOut,
      surplusP: swap.surplusP,
      surplusCiphertextHash: ciphertextHash(swap.surplusCiphertext),
      path: encodeRoute({
        ...swap.route,
        accounts: accounts.map(({ address }, i) => ({ address, ...swap.route.flags[i]! })),
      }),
    });
  const extDataHash = dialect.extDataHash({
    recipient: dialect.toInt(payload.recipient),
    relayer: payload.bound ? dialect.toInt(submitter) : 0n,
    extAmount: kind === KIND.deposit ? amount : isSend ? 0n : -amount,
    relayerFee: payload.relayerFee,
    refund: payload.refund,
    moorFee,
    deadline: payload.deadline,
    token: dialect.toInt(payload.mint),
    ciphertextHashes: payload.ciphertexts.map(ciphertextHash) as [
      bigint,
      bigint,
      bigint,
      bigint,
      bigint,
    ],
    swapDataHash: swapDataHash ?? 0n,
    feeFromAmount: payload.feeFromAmount,
  });
  // What enters the notes of the asset, or leaves them with Moor's fee on top.
  const moved = kind === KIND.deposit ? amount - moorFee : isSend ? 0n : -(amount + moorFee);
  return [
    payload.root,
    ...payload.nullifiers,
    ...payload.commitments,
    Fr.create(moved),
    isSend ? 0n : dialect.assetId(chain, payload.mint),
    swap?.minOut ?? 0n,
    swap ? dialect.assetId(chain, swap.mintOut) : 0n,
    payload.relayerFee,
    payload.refund,
    pool.feeAsset,
    extDataHash,
    pool.domain,
    payload.assocRoot,
    swap?.surplusP ?? 0n,
  ];
}
