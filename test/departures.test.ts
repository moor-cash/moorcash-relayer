import { createServer } from 'node:http';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import { afterEach, describe, expect, it } from 'vitest';

import { evmJobs, hasDeparted, solanaJobs } from '../src/departures';

const JOB = 'ab'.repeat(16);

describe('a swap that left through the relayer of another chain', () => {
  let server: Server;
  afterEach(() => void server.close());
  const answering = async (status: number, body: unknown) => {
    const asked: string[] = [];
    server = createServer((req, res) => {
      asked.push(`${req.method} ${req.url}`);
      res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    return { asked, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
  };

  it('is one when that relayer says so', async () => {
    const { asked, url } = await answering(200, { id: JOB, status: 'landed', departs: true });
    expect(await hasDeparted(solanaJobs(url), JOB)).toBe(true);
    expect(await hasDeparted(evmJobs(url), JOB)).toBe(true);
    expect(asked).toEqual([`GET /v1/solana/jobs/${JOB}`, `GET /v1/status/${JOB}`]);
  });

  it.each([
    ['another transaction', 200, { id: JOB, status: 'landed' }],
    ['one that failed', 200, { id: JOB, status: 'failed', departs: true }],
    ['one it does not know', 404, { error: { code: 'not_found' } }],
  ])('is not %s', async (_what, status, body) => {
    const { url } = await answering(status, body);
    expect(await hasDeparted(solanaJobs(url), JOB)).toBe(false);
  });

  it('is not known while that relayer is in trouble', async () => {
    const { url } = await answering(503, { error: { code: 'unavailable' } });
    await expect(hasDeparted(solanaJobs(url), JOB)).rejects.toThrow('503');
  });
});
