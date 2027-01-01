import type { Server } from 'node:http';

import { moorAccountsAbi, moorPoolAbi } from '@moor/contracts';
import { leaveStep, stepState } from '@moor/shielded';
import { signedRun } from '@moor/shielded/accounts';
import type { AccountOrder } from '@moor/shielded/accounts';
import {
  decodeFunctionData,
  encodeFunctionData,
  getAddress,
  multicall3Abi,
  zeroAddress,
} from 'viem';
import type { Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { afterEach, describe, expect, it } from 'vitest';

import type { ChainConfig } from '../src/config';
import { GAS_HEADROOM, RELAY_GAS } from '../src/fee';
import { evmJobs, hasDeparted } from '../src/departures';
import { createLogger } from '../src/log';
import { Relayer } from '../src/relayer';
import { createRelayServer } from '../src/server';
import {
  CHAIN_ID,
  FEE,
  FakeChain,
  GWEI,
  ONE_TIME,
  POOL,
  RELAYER,
  chainConfig,
  relayBody,
  swapRelayBody,
  testSealing,
} from './helpers';

const ACCOUNTS = getAddress('0x00000000000000000000000000000000000000cc');
const MULTICALL = getAddress('0xcA11bde05977b3631167028862bE2a173976CA11');
const SECRET: Hex = `0x${'07'.repeat(32)}`;
/** What the fee quoted for RELAY_GAS comes to for the 600,000 gas the test's chain estimates. */
const LIMIT = (600_000n * GAS_HEADROOM) / 100n;
const PRICE = (FEE * LIMIT * 100n + RELAY_GAS * GAS_HEADROOM - 1n) / (RELAY_GAS * GAS_HEADROOM);

const order = (change: Partial<AccountOrder> = {}): AccountOrder => ({
  key: privateKeyToAccount(SECRET).address,
  steps: [{ target: ONE_TIME, value: 1n, data: '0x', fills: [] }],
  fee: PRICE,
  feeTo: RELAYER,
  deadline: 2_000_000_000n,
  salt: `0x${'5a'.repeat(32)}`,
  ...change,
});
const run = async (change: Partial<AccountOrder> = {}) => {
  const { to, data } = await signedRun({
    ...{ contract: ACCOUNTS, chainId: CHAIN_ID, secret: SECRET },
    order: order(change),
  });
  return { contract: to, data };
};
/** A withdrawal into the account, and the order that sends the money on. */
const departure = async (
  change: Partial<AccountOrder> = {},
  ext: Record<string, unknown> = {},
) => ({
  ...relayBody({ recipient: ONE_TIME, extAmount: '-1000', relayerFee: '0', ...ext }),
  run: await run(change),
});

let server: Server | undefined;
afterEach(async () => {
  server?.closeAllConnections();
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  server = undefined;
});

/** A chain on which the quoted fee is above what the gas costs. */
const quiet = () => {
  const chain = new FakeChain();
  chain.feeQuote = { ...chain.feeQuote, gasPrice: GWEI };
  return chain;
};

async function start(chain = quiet(), config: Partial<ChainConfig> = {}) {
  const log = createLogger('debug', () => undefined);
  const serving = { ...chainConfig, accounts: ACCOUNTS, ...config };
  const chains = new Map([[CHAIN_ID, { config: serving, backend: chain }]]);
  const relayer = new Relayer({ chains, minDeadlineSeconds: 60, confirmations: 1, log });
  server = createRelayServer({
    ...{ relayer, chains, log, sealing: testSealing(relayer), forwarder: null, pauseFile: null },
    ...{ relayRateLimit: 100, readRateLimit: 100, forwardRateLimit: 100 },
    ...{ sealedRateLimit: 100, sealedRelayRateLimit: 100, trustProxyHops: 0 },
  });
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as { port: number };
  const post = async (body: unknown) => {
    const response = await fetch(`http://127.0.0.1:${port}/v1/relay`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    const json = (await response.json()) as { id: string; error?: Record<string, string> };
    return { status: response.status, id: json.id, ...json.error };
  };
  return { chain, post, relayer, url: `http://127.0.0.1:${port}` };
}

describe('an order of a one-time account', () => {
  it('is sent as it was signed', async () => {
    const { chain, post } = await start();
    const body = { chainId: CHAIN_ID, run: await run() };
    const first = await post(body);
    expect(first.status).toBe(200);
    expect(chain.sent.map(({ call }) => [call.to, call.data])).toEqual([[ACCOUNTS, body.run.data]]);
    // The same request again gets the same job, not a second transaction.
    expect(await post(body)).toEqual(first);
    expect(chain.sent).toHaveLength(1);
  });

  it('goes out together with the withdrawal that pays for it, or not at all', async () => {
    const { chain, post } = await start();
    const body = await departure();
    expect((await post(body)).status).toBe(200);
    const { to, data } = chain.sent[0]!.call;
    expect(to).toBe(MULTICALL);
    const { functionName, args } = decodeFunctionData({ abi: multicall3Abi, data });
    if (functionName !== 'aggregate3') throw new Error('not one transaction');
    expect(args[0].map((c) => [c.target, c.allowFailure])).toEqual([
      [POOL, false],
      [ACCOUNTS, false],
    ]);
    const withdrawal = decodeFunctionData({ abi: moorPoolAbi, data: args[0][0]!.callData });
    expect(withdrawal.functionName).toBe('transact');
    expect(args[0][1]!.callData).toBe(body.run.data);
  });

  it('has its last step left here by the app’s own library, before the money is there', async () => {
    const { post, url } = await start();
    const { id: job } = await post(await departure());
    const step = {
      ...{ chainId: CHAIN_ID, run: await run({ salt: `0x${'5b'.repeat(32)}` }) },
      waitsFor: { job, token: zeroAddress, amount: 500n },
    };
    const options = { allowHttp: true };
    const id = await leaveStep({ url }, step, options);
    expect(await stepState({ url }, id, options)).toEqual({ status: 'waiting' });
    // What the operator's relayer on Solana asks for before it keeps the step for an arrival there.
    expect(await hasDeparted(evmJobs(url), job)).toBe(true);
    expect(await hasDeparted(evmJobs(url), id)).toBe(false);
  });

  it('is refused for a fee that is somebody else’s, or none', async () => {
    const { chain, post } = await start();
    const other = { chainId: CHAIN_ID, run: await run({ feeTo: ONE_TIME }) };
    expect(await post(other)).toMatchObject({ reason: 'fee_to_another' });
    const none = { chainId: CHAIN_ID, run: await run({ fee: 0n, feeTo: zeroAddress }) };
    expect(await post(none)).toMatchObject({ reason: 'fee_to_another' });
    expect(chain.sent).toEqual([]);
  });

  it('pays for the gas it takes at the quoted price, and is told what that comes to', async () => {
    const { chain, post } = await start();
    const low = await post({ chainId: CHAIN_ID, run: await run({ fee: PRICE - 1n }) });
    expect(low).toMatchObject({ code: 'fee_too_low', requiredFee: PRICE.toString() });
    // Twice the gas, twice the price.
    chain.gas = 1_200_000n;
    const dear = await post({ chainId: CHAIN_ID, run: await run() });
    expect(dear).toMatchObject({ code: 'fee_too_low', requiredFee: (2n * PRICE).toString() });
    expect(chain.sent).toEqual([]);
    expect((await post({ chainId: CHAIN_ID, run: await run({ fee: 2n * PRICE }) })).status).toBe(
      200,
    );
  });

  it('covers the gas itself when that costs more than the quote says', async () => {
    const chain = new FakeChain();
    chain.feeQuote = { ...chain.feeQuote, gasPrice: 10n * GWEI, maxFeePerGas: 20n * GWEI };
    const { post } = await start(chain);
    const answer = await post({ chainId: CHAIN_ID, run: await run() });
    expect(answer).toMatchObject({
      code: 'fee_too_low',
      requiredFee: (LIMIT * 10n * GWEI).toString(),
    });
  });

  it('is refused once its time, or the withdrawal’s, is nearly up', async () => {
    const { post } = await start();
    const late = { chainId: CHAIN_ID, run: await run({ deadline: 1_900_000_010n }) };
    expect(await post(late)).toMatchObject({ code: 'deadline_too_soon' });
    expect(await post(await departure({ deadline: 1_900_000_010n }))).toMatchObject({
      code: 'deadline_too_soon',
    });
    expect(await post(await departure({}, { deadline: '1900000010' }))).toMatchObject({
      code: 'deadline_too_soon',
    });
  });

  it('runs one at a time for a key, and the next one once the first is through', async () => {
    const { chain, post, relayer } = await start();
    const { id } = await post({ chainId: CHAIN_ID, run: await run() });
    const next = { chainId: CHAIN_ID, run: await run({ salt: `0x${'5b'.repeat(32)}` }) };
    expect(await post(next)).toMatchObject({ code: 'conflict' });
    chain.mine();
    await expect.poll(() => relayer.job(id)?.status).toBe('confirmed');
    expect((await post(next)).status).toBe(200);
    expect(chain.sent).toHaveLength(2);
  });

  it('that fails once mined does not stop the relayer: a market can do that', async () => {
    const { chain, post, relayer } = await start();
    chain.receipt = { ...(chain.receipt as object), status: 'reverted' } as typeof chain.receipt;
    const { id } = await post({ chainId: CHAIN_ID, run: await run() });
    chain.mine();
    await expect.poll(() => relayer.job(id)?.status).toBe('failed');
    expect(relayer.stats()).toMatchObject({ failed: 1, consecutiveFailures: 0 });
  });

  it('is refused when it would fail', async () => {
    const { chain, post } = await start();
    chain.revert = 'OrderUsed';
    expect(await post({ chainId: CHAIN_ID, run: await run() })).toMatchObject({
      reason: 'OrderUsed',
    });
    expect(chain.sent).toEqual([]);
  });

  it('is served only through the one contract', async () => {
    const without = await start(quiet(), { accounts: null });
    const body = { chainId: CHAIN_ID, run: await run() };
    expect(await without.post(body)).toMatchObject({ reason: 'accounts_required' });
    const { post } = await start();
    const other = { chainId: CHAIN_ID, run: { ...(await run()), contract: POOL } };
    expect(await post(other)).toMatchObject({ reason: 'accounts_required' });
  });

  it('is refused when it is anything but the plain call', async () => {
    const { chain, post } = await start();
    const good = await run();
    const digest = encodeFunctionData({
      abi: moorAccountsAbi,
      functionName: 'isUsed',
      args: [`0x${'11'.repeat(32)}`],
    });
    for (const body of [
      { chainId: CHAIN_ID, run: { ...good, data: digest } },
      { chainId: CHAIN_ID, run: { ...good, data: `${good.data}00` } },
      { chainId: CHAIN_ID, run: { ...good, data: '0x12' } },
      { chainId: CHAIN_ID, run: { ...good, extra: '1' } },
      { chainId: CHAIN_ID, run: good, pool: POOL },
      { chainId: 0, run: good },
      { ...swapRelayBody(), run: good },
      await departure({}, { relayerFee: '1' }),
    ]) {
      expect(await post(body)).toMatchObject({ status: 400, code: 'bad_request' });
    }
    expect(chain.sent).toEqual([]);
  });
});
