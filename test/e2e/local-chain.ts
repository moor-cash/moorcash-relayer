import { execFileSync, spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { Hex } from 'viem';

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

/** The Foundry project of the deployed contracts, which the published ABIs come from. */
const CONTRACTS = resolve(process.env.MOOR_CONTRACTS_DIR ?? join(ROOT, '..', 'moorcash-contract'));
/** The circuits' checkout, for the UNSAFE proving key its build leaves behind. */
const CIRCUITS = join(
  resolve(process.env.MOOR_CORE_DIR ?? join(ROOT, '..', 'moor-core')),
  'packages',
  'circuits',
);

/** UNSAFE TEST KEYS: the wasm and zkey `pnpm --filter @moor/circuits sol:fixtures` builds in moor-core. */
export function unsafeProvingArtifacts(): { wasm: string; zkey: string } {
  const build = join(CIRCUITS, 'build', 'contracts', 'joinsplit_32');
  const r1cs = join(build, 'joinsplit_32.r1cs');
  const wasm = join(build, 'joinsplit_32_js', 'joinsplit_32.wasm');
  const missing = () =>
    new Error(
      `no UNSAFE proving key under ${CIRCUITS}; run \`pnpm --filter @moor/circuits sol:fixtures\` in moor-core ` +
        'or point MOOR_CORE_DIR at a checkout that has it',
    );
  if (!existsSync(r1cs) || !existsSync(wasm)) throw missing();
  const id = createHash('sha256').update(readFileSync(r1cs)).digest('hex').slice(0, 16);
  const zkey = join(
    CIRCUITS,
    'build',
    'unsafe-test-keys',
    `joinsplit_32_contracts_unsafe_test_${id}.zkey`,
  );
  if (!existsSync(zkey)) throw missing();
  return { wasm, zkey };
}

export function forgeBuild(): void {
  execFileSync('forge', ['build'], { cwd: CONTRACTS, stdio: 'ignore' });
}

export function forgeBytecode(file: string, contract: string): Hex {
  const artifact = JSON.parse(
    readFileSync(join(CONTRACTS, 'out', file, `${contract}.json`), 'utf8'),
  ) as { bytecode: { object: Hex } };
  return artifact.bytecode.object;
}

export async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      server.close(() =>
        typeof address === 'object' && address
          ? resolve(address.port)
          : reject(new Error('no port')),
      );
    });
  });
}

async function waitFor(url: string, init: RequestInit, child: ChildProcess, what: string) {
  for (let attempt = 0; attempt < 200; attempt++) {
    try {
      if ((await fetch(url, init)).ok) return;
    } catch {
      // not listening yet
    }
    if (child.exitCode !== null) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`${what} did not start`);
}

export interface Process {
  url: string;
  output: string[];
  stop(): void;
}

function owned(child: ChildProcess, url: string, output: string[]): Process {
  const stop = () => {
    if (child.exitCode === null) child.kill();
  };
  process.once('exit', stop);
  return { url, output, stop };
}

/** Robinhood Chain's block gas limit, which a node takes for a call that names no gas of its own. */
const BLOCK_GAS_LIMIT = String(2 ** 50);

/** Anvil with Prague, so the EIP-2537 BLS12-381 precompiles the verifier calls exist. */
export async function startAnvil(): Promise<Process> {
  const port = await freePort();
  const child = spawn(
    'anvil',
    ['--hardfork', 'prague', '--gas-limit', BLOCK_GAS_LIMIT, '--port', String(port), '--silent'],
    { stdio: 'ignore' },
  );
  const url = `http://127.0.0.1:${port}`;
  const proc = owned(child, url, []);
  try {
    await waitFor(
      url,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] }),
      },
      child,
      'anvil (is Foundry installed?)',
    );
  } catch (error) {
    proc.stop();
    throw error;
  }
  return proc;
}

/** The relayer alone (`pnpm start`), in its own process. */
export function startRelayer(env: Record<string, string>): Promise<Process> {
  return startService(join('src', 'main.ts'), () => env);
}

/** The agent as an operator runs it (`pnpm agent`), with the relayer as its child. */
export async function startAgent(env: Record<string, string>): Promise<Process> {
  const statsPort = String(await freePort());
  return startService(join('src', 'agent', 'main.ts'), (url) => ({
    ...env,
    AGENT_PUBLIC_URL: url,
    RELAYER_STATS_PORT: statsPort,
  }));
}

async function startService(
  entry: string,
  envFor: (url: string) => Record<string, string>,
): Promise<Process> {
  const port = await freePort();
  const url = `http://127.0.0.1:${port}`;
  const output: string[] = [];
  const child = spawn(process.execPath, ['--import', 'tsx', entry], {
    cwd: ROOT,
    env: { ...process.env, ...envFor(url), RELAYER_HOST: '127.0.0.1', RELAYER_PORT: String(port) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', (chunk: Buffer) =>
    output.push(...chunk.toString().split('\n').filter(Boolean)),
  );
  child.stderr.on('data', (chunk: Buffer) => output.push(chunk.toString()));
  const proc = owned(child, url, output);
  try {
    await waitFor(`${url}/fees`, {}, child, `the relayer (${output.join(' ')})`);
  } catch (error) {
    proc.stop();
    throw error;
  }
  return proc;
}
