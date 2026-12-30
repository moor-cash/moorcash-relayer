import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { request as httpRequest } from 'node:http';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import samples from './fixtures/solana.json';
import { TSX, askRaw, pause, relayerSettings, startRelayer } from './solana-node';

/** The Solana relayer as a process: what a stranger sends it must not stop it. */
describe('the process', { timeout: 30_000 }, () => {
  let settings: Awaited<ReturnType<typeof relayerSettings>>;
  let service: Awaited<ReturnType<typeof startRelayer>>;
  const answers = async () => (await fetch(`${service.url}/v1/solana`)).status;

  beforeAll(async () => {
    settings = await relayerSettings();
    service = await startRelayer(settings.env);
  }, 30_000);
  afterAll(async () => {
    await service?.stop();
    settings?.close();
  });

  it.each(['GET // HTTP/1.1', 'GET http://[ HTTP/1.1', 'POST /\\ HTTP/1.1'])(
    'says that the request line %j is wrong, and goes on',
    async (line) => {
      const answer = await askRaw(service.port, line);
      expect(service.running, service.output.slice(-400)).toBe(true);
      expect(answer).toMatch(/^HTTP\/1\.1 400/);
      expect(answer).toContain('"bad_request"');
      expect(await answers()).toBe(200);
    },
  );

  it('takes no longer over a path of thousands of slashes', async () => {
    const from = performance.now();
    expect(await askRaw(service.port, `GET /a${'/'.repeat(15_000)}x HTTP/1.1`)).toMatch(
      /^HTTP\/1\.1 404/,
    );
    expect(performance.now() - from).toBeLessThan(150);
    expect(await answers()).toBe(200);
  });

  it('outlives a client that hangs up in the middle of its body', async () => {
    for (let i = 0; i < 10; i++) {
      await new Promise<void>((done) => {
        const req = httpRequest({
          port: service.port,
          host: '127.0.0.1',
          method: 'POST',
          path: '/v1/solana/relay',
          headers: { 'content-type': 'application/json', 'content-length': '900' },
        });
        req.on('error', () => undefined).on('close', done);
        req.write('{"payload":');
        setTimeout(() => req.destroy(), 20);
      });
    }
    await pause(200);
    expect(service.running).toBe(true);
    expect(await answers()).toBe(200);
  });

  it('does not start with a wrong setting, and says which', async () => {
    const wrong = { ...settings.env, SOLANA_TOKEN_PRICES: `${samples.usdc}=0:1` };
    const child = spawn(process.execPath, ['--import', TSX, 'src/solana/main.ts'], {
      env: { ...process.env, ...wrong },
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let said = '';
    child.stderr.on('data', (part: Buffer) => (said += part.toString()));
    const [code] = (await once(child, 'close')) as [number];
    expect(code).toBe(2);
    expect(said).toMatch(/^configuration: SOLANA_TOKEN_PRICES: .*\n$/);
  });
});
