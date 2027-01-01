import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { ed25519 } from '@noble/curves/ed25519';
import { toBase58 } from '@moor/shielded/solana';
import { bytesToHex } from 'viem';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { loadChains } from '../src/config';

/** deploy/add-solana.sh as an owner runs it, with stand-ins for Docker, git and root. CI runs it with the real ones. */

const posix = (path: string) => path.replaceAll('\\', '/');
const root = posix(resolve(import.meta.dirname, '..'));
const POOL = '8w14gZeobo7piCkYpSi3JB2WLt2AYNjCartbaQje9H7U';
const PROGRAM = 'BhCgPNH6Q2EX4i2wBveA6AEUYWgvX8j82Lshvcx9nTgE';
const BEFORE = 'RELAYER_CHAINS=4663,8453\nAGENT_PUBLIC_URL=https://relay.example.com\n';
/** The settings of a chain that loadChains asks for besides. */
const SERVED = (id: number) =>
  `RELAYER_${id}_RPC_URL=https://node.example.com
RELAYER_${id}_POOLS=0x00000000333a85a114daE0eC29c4A626caEcd1bd
RELAYER_${id}_FEE=1
RELAYER_${id}_MAX_GAS_PRICE=1`;
let dir: string;
let deploy: string;

const at = (...path: string[]) => join(deploy, ...path);
const text = (...path: string[]) => readFileSync(at(...path), 'utf8');
const key = () => JSON.parse(text('secrets', 'solana.key')) as number[];

function run(
  more: Record<string, string> = { MOOR_SOLANA_PROGRAM: PROGRAM, MOOR_SOLANA_POOL: POOL },
) {
  const PATH = `${join(dir, 'bin')}${process.platform === 'win32' ? ';' : ':'}${process.env.PATH}`;
  const { status, stdout, stderr } = spawnSync('bash', [`${root}/deploy/add-solana.sh`], {
    env: { ...process.env, ...more, PATH, MOOR_RELAYER_DIR: posix(dir) },
    encoding: 'utf8',
  });
  return { status, said: stdout + stderr };
}
const calls = () =>
  existsSync(join(dir, 'docker.log')) ? text('..', 'docker.log').split('\n') : [];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'moor-add-solana-'));
  deploy = join(dir, 'deploy');
  mkdirSync(at('secrets'), { recursive: true });
  mkdirSync(join(dir, 'bin'));
  const stand = (name: string, body: string) => {
    writeFileSync(join(dir, 'bin', name), `#!/usr/bin/env bash\n${body}\n`);
    chmodSync(join(dir, 'bin', name), 0o755);
  };
  stand('sudo', '"$@"');
  stand('git', 'exit 0');
  stand('chown', `echo "$*" >> '${posix(dir)}/chown.log'`);
  // Windows has no such modes; there it only makes the folder or the empty file.
  if (process.platform === 'win32')
    stand('install', 'if [ "$1" = -d ]; then mkdir -p "${@: -1}"; else : > "${@: -1}"; fi');
  stand(
    'docker',
    `echo "$*" >> '${posix(dir)}/docker.log'
if [ -n "\${NO_BUILD:-}" ]; then case "$*" in *build*) exit 17 ;; esac; fi
case "$*" in *solana-address*) cd '${root}' && SOLANA_KEY_FILE='${posix(deploy)}/secrets/solana.key' node --import tsx src/cli/solana-address.ts ;; esac`,
  );
  writeFileSync(at('.env'), BEFORE);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('adding the relayer for Solana', { timeout: 30_000 }, () => {
  it('makes a key, keeps it to itself and says which wallet needs SOL', () => {
    const { status, said } = run();
    expect(said).toContain('Send about 0.5 SOL');
    expect(status).toBe(0);
    expect(key()).toHaveLength(64);
    const [secret, address] = [key().slice(0, 32), key().slice(32)].map((b) => Uint8Array.from(b));
    expect(ed25519.getPublicKey(secret!)).toEqual(address);
    expect(said).toContain(`Solana wallet: ${toBase58(bytesToHex(address!))}`);
    expect(said).not.toContain(key().slice(0, 4).join(','));
    expect(said).toContain('solana-relay.example.com with the service http://solana:8790');
    if (process.platform !== 'win32')
      for (const file of ['.env.solana', join('secrets', 'solana.key')])
        expect(statSync(at(file)).mode & 0o777).toBe(0o600);
  });

  it('tells the relayer of the other chains the contract of swaps between chains, which is the same on all', () => {
    const accounts = '0x2F6BB5A9aC905E238D2B6f9DB3dddF4b077e0497';
    expect(run().status).toBe(0);
    expect(run().status).toBe(0);
    expect(text('.env').match(/^RELAYER_\d+_ACCOUNTS=.*$/gm)).toEqual([
      `RELAYER_4663_ACCOUNTS=${accounts}`,
      `RELAYER_8453_ACCOUNTS=${accounts}`,
    ]);
  });

  it('builds both images with the library, which the code of both asks for', () => {
    const stages = readFileSync(join(root, 'deploy', 'Dockerfile'), 'utf8').split(/^FROM /m);
    const stage = (name: string) =>
      stages.find((text) => text.split('\n')[0]!.endsWith(` AS ${name}`))!;
    expect(stage('service')).toContain('COPY --from=interface /moor-interface /moor-interface');
    for (const image of ['solana', 'relayer']) expect(stage(image)).toMatch(/^service AS /);
  });

  it('lets each of the two ask the other whether a swap between chains left there', () => {
    const compose = (name: string) => readFileSync(join(root, 'deploy', name), 'utf8');
    const both = compose('compose.solana.yml');
    const portOf = (file: string) => / RELAYER_PORT: '(\d+)'/.exec(file)![1];
    expect(both).toContain(`RELAYER_SOLANA_URL: http://solana:${portOf(both)}\n`);
    expect(both).toContain(`RELAYER_EVM_URL: http://relayer:${portOf(compose('compose.yml'))}\n`);
    // Each has to be reachable from the other's container.
    const [relayer, solana] = both.split(/^ {2}solana:$/m);
    for (const service of [relayer, solana]) expect(service).toContain('RELAYER_HOST: 0.0.0.0\n');
  });

  it('starts it beside the other one, whose settings stay as they were', () => {
    run();
    expect(text('.env').startsWith(BEFORE)).toBe(true);
    expect(text('.env')).toContain('\nCOMPOSE_FILE=compose.yml:compose.solana.yml\n');
    expect(text('.env.solana')).toContain(
      `MOOR_SOLANA_PROGRAM=${PROGRAM}\nMOOR_SOLANA_POOL=${POOL}\n`,
    );
    expect(calls()).toContain('compose up -d --build');
    expect(
      existsSync(at('compose.solana.yml')) || existsSync(`${root}/deploy/compose.solana.yml`),
    ).toBe(true);
  });

  it('lets the other one send swaps to Solana, on the chains it serves', () => {
    run();
    expect(text('.env').match(/^RELAYER_\d+_SOLANA_ORDERS=.*$/gm)).toEqual([
      'RELAYER_4663_SOLANA_ORDERS=0x619a585738763a89D064AC30b3B7Fd7afc9C9342',
      'RELAYER_8453_SOLANA_ORDERS=0x6dc3b88789d9A49AB94a68B4eDAD1ea72F4e498E',
    ]);
    const chains = (env: string) => [
      ...loadChains(
        Object.fromEntries(
          `${env}\n${[4663, 8453].map(SERVED).join('\n')}`
            .split('\n')
            .filter((line) => line.includes('='))
            .map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]),
        ),
      ).values(),
    ];
    expect(chains(BEFORE).some((chain) => chain.solanaOrders)).toBe(false);
    expect(chains(text('.env')).every((chain) => chain.solanaOrders)).toBe(true);
  });

  it('adds them to a server that has the relayer for Solana already, and keeps one that is set', () => {
    const own = 'RELAYER_4663_SOLANA_ORDERS=0x000000000000000000000000000000000000dEaD\n';
    writeFileSync(at('.env'), `${BEFORE}${own}COMPOSE_FILE=compose.yml:compose.solana.yml\n`);
    expect(run().status).toBe(0);
    expect(text('.env').match(/^RELAYER_4663_SOLANA_ORDERS=.*\n/gm)).toEqual([own]);
    expect(text('.env')).toContain('\nRELAYER_8453_SOLANA_ORDERS=0x6dc3');
    expect(text('.env').match(/^COMPOSE_FILE=/gm)).toHaveLength(1);
  });

  it('leaves the other one as it was when the new image cannot be built', () => {
    const pool = { MOOR_SOLANA_PROGRAM: PROGRAM, MOOR_SOLANA_POOL: POOL };
    expect(run({ ...pool, NO_BUILD: '1' }).status).not.toBe(0);
    expect(text('.env')).toBe(BEFORE);
    expect(calls().some((call) => / up /.test(call))).toBe(false);
    expect(run(pool).status).toBe(0);
    expect(text('.env')).toContain('COMPOSE_FILE=');
  });

  it('gives a key that is already there to the relayer too', () => {
    writeFileSync(at('secrets', 'solana.key'), JSON.stringify(Array(64).fill(7)));
    run();
    expect(text('..', 'chown.log')).toContain('1000:1000 secrets/solana.key');
    expect(key()).toEqual(Array(64).fill(7));
  });

  it('starts a line of its own in settings that end without one', () => {
    writeFileSync(at('.env'), BEFORE.trimEnd());
    run();
    expect(text('.env').split('\n')).toEqual(
      expect.arrayContaining([
        'AGENT_PUBLIC_URL=https://relay.example.com',
        'COMPOSE_FILE=compose.yml:compose.solana.yml',
      ]),
    );
  });

  it('only updates when it is run again', () => {
    run();
    const [first, settings, own] = [
      text('secrets', 'solana.key'),
      text('.env'),
      text('.env.solana'),
    ];
    expect(run({}).status).toBe(0);
    expect(text('secrets', 'solana.key')).toBe(first);
    expect(text('.env')).toBe(settings);
    expect(text('.env.solana')).toBe(own);
  });

  it('serves Moor’s own pool unless another is named', () => {
    expect(run({}).status).toBe(0);
    expect(text('.env.solana')).toContain(
      'MOOR_SOLANA_PROGRAM=9zNEdxZpHtnZeiQs8RqcN4DGjZmKVthP8kvXYW2pprJq\nMOOR_SOLANA_POOL=DybdQEuY6G7R1P4tE5tmGYinRkjzcUWDzoJvTeRNRjQj\n',
    );
  });

  it('changes nothing when something other than the tunnel brings requests in', () => {
    const env = `${BEFORE}COMPOSE_FILE=compose.yml:compose.local.yml\n`;
    writeFileSync(at('.env'), env);
    const { status, said } = run();
    expect(status).toBe(1);
    expect(said).toContain('does not use the Cloudflare Tunnel');
    expect(text('.env')).toBe(env);
    expect(existsSync(at('.env.solana'))).toBe(false);
    expect(calls()).toEqual([]);
  });
});
