/**
 * Operator commands for RelayerRegistry: list this relayer with its URL and stake, top up, change the URL, unstake.
 * The signing key is the one the relayer uses (RELAYER_PRIVATE_KEY or RELAYER_PRIVATE_KEY_FILE), so the registered
 * address is the hot wallet that receives the fees. Amounts are in the stake token's base units.
 *
 *   pnpm registry status           --rpc <url> --registry <0x...> [--relayer <0x...>]
 *   pnpm registry register         --rpc <url> --registry <0x...> --url <https://...> --amount <units>
 *   pnpm registry stake            --rpc <url> --registry <0x...> --amount <units>
 *   pnpm registry set-url          --rpc <url> --registry <0x...> --url <https://...>
 *   pnpm registry request-unstake  --rpc <url> --registry <0x...> --amount <units>
 *   pnpm registry cancel-unstake   --rpc <url> --registry <0x...>
 *   pnpm registry withdraw         --rpc <url> --registry <0x...>
 *
 * --rpc and --registry fall back to REGISTRY_RPC_URL and REGISTRY_ADDRESS.
 */
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

import { createPublicClient, getAddress, isAddress } from 'viem';
import type { Address } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import { ConfigError, readPrivateKey } from '../config';
import { connect, register, relayerState, setUrl, stake, write } from '../registry';
import { RpcPool } from '../rpc';

function amountOf(value: string | undefined): bigint {
  if (value === undefined || !/^(0|[1-9]\d{0,77})$/.test(value)) {
    throw new ConfigError('--amount must be a whole number of base units');
  }
  return BigInt(value);
}

function addressOf(value: string | undefined, name: string): Address {
  if (!value || !isAddress(value, { strict: false }))
    throw new ConfigError(`${name} must be a 0x address`);
  return getAddress(value);
}

function print(value: unknown): void {
  const json = JSON.stringify(
    value,
    (_k, v: unknown) => (typeof v === 'bigint' ? v.toString() : v),
    2,
  );
  process.stdout.write(`${json}\n`);
}

async function cli(argv: string[]): Promise<void> {
  const { positionals, values } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      rpc: { type: 'string' },
      registry: { type: 'string' },
      url: { type: 'string' },
      amount: { type: 'string' },
      relayer: { type: 'string' },
    },
  });
  const command = positionals[0];
  const rpc = values.rpc ?? process.env.REGISTRY_RPC_URL;
  if (!rpc) throw new ConfigError('--rpc or REGISTRY_RPC_URL is required');
  const transport = new RpcPool(rpc.split(',').map((url) => url.trim())).transport();
  const registry = addressOf(values.registry ?? process.env.REGISTRY_ADDRESS, '--registry');

  if (command === 'status' && values.relayer) {
    const client = createPublicClient({ transport });
    return print(await relayerState({ client, registry }, addressOf(values.relayer, '--relayer')));
  }
  const ctx = await connect(transport, registry, privateKeyToAccount(readPrivateKey(process.env)));
  const self = ctx.wallet.account.address;
  switch (command) {
    case 'status':
      return print(await relayerState(ctx, self));
    case 'register':
      print({ registered: await register(ctx, values.url ?? '', amountOf(values.amount)) });
      return print(await relayerState(ctx, self));
    case 'stake':
      print({ staked: await stake(ctx, amountOf(values.amount)) });
      return print(await relayerState(ctx, self));
    case 'set-url':
      print({ urlUpdated: await setUrl(ctx, values.url ?? '') });
      return print(await relayerState(ctx, self));
    case 'request-unstake':
      print({ unstakeRequested: await write(ctx, 'requestUnstake', [amountOf(values.amount)]) });
      return print(await relayerState(ctx, self));
    case 'cancel-unstake':
      print({ unstakeCancelled: await write(ctx, 'cancelUnstake', []) });
      return print(await relayerState(ctx, self));
    case 'withdraw':
      print({ withdrawn: await write(ctx, 'withdraw', []) });
      return print(await relayerState(ctx, self));
    default:
      throw new ConfigError(
        'command must be status, register, stake, set-url, request-unstake, cancel-unstake or withdraw',
      );
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  cli(process.argv.slice(2)).catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  });
}
