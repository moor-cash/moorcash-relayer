import { dirname, join } from 'node:path';

import { createPublicClient } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { SOLANA_CHAIN } from '@moor/shielded/bridges';

import { viemBackend } from './chain';
import { ConfigError, loadConfig } from './config';
import { hasDeparted, solanaJobs } from './departures';
import { Directory } from './directory';
import { Forwarder } from './forwarder';
import { ListKeeper } from './list/keeper';
import { createLogger } from './log';
import { openingFees } from './opening';
import { carryOut } from './orders';
import { isPaused } from './pause';
import { connect } from './registry';
import { Relayer } from './relayer';
import type { ChainRuntime } from './relayer';
import { RpcPool } from './rpc';
import { Sealing } from './sealing';
import { createRelayServer } from './server';
import { StakeKeeper } from './stake';
import { STATS_HOST, createStatsServer } from './stats';

async function main(): Promise<void> {
  let config;
  try {
    config = loadConfig();
  } catch (error) {
    if (error instanceof ConfigError) {
      process.stderr.write(`configuration: ${error.message}\n`);
      process.exit(2);
    }
    throw error;
  }
  const log = createLogger(config.logLevel);
  const chains = new Map<number, ChainRuntime>();
  const rpcs = new Map<number, RpcPool>();
  for (const [chainId, chain] of config.chains) {
    const rpc = new RpcPool(chain.rpcUrls);
    rpcs.set(chainId, rpc);
    chains.set(chainId, { config: chain, backend: viemBackend(chain, config.privateKey, rpc) });
  }
  const relayer = new Relayer({
    chains,
    minDeadlineSeconds: config.minDeadlineSeconds,
    confirmations: config.confirmations,
    log,
    waitingFile: config.pauseFile && join(dirname(config.pauseFile), 'waiting.json'),
    isPaused: () => isPaused(config.pauseFile),
    departed: (chainId, job) =>
      config.solanaUrl && chainId === SOLANA_CHAIN
        ? hasDeparted(solanaJobs(config.solanaUrl), job)
        : Promise.resolve(false),
  });
  relayer.waiting.start();
  // Only a process started by the agent has a channel to it, and only the agent moves the fee afterwards. Fees quoted
  // before a restart stay good, since the configured one is honoured for a while longer.
  if (process.send) {
    for (const [chainId, fee] of await openingFees(chains, log)) relayer.setFee(chainId, fee);
  }
  const signer = privateKeyToAccount(config.privateKey);
  const { registry, stakeFile, stakeDailyLimit } = config;
  const registryRpc = registry && new RpcPool(registry.rpcUrls).transport();
  const keeper =
    registry && registryRpc && stakeFile && stakeDailyLimit > 0n
      ? new StakeKeeper({
          connect: () => connect(registryRpc, registry.address, signer),
          exclusive: (chainId, task) => relayer.exclusive(chainId, task),
          dailyLimit: stakeDailyLimit,
          file: stakeFile,
        })
      : null;
  const forwards = config.forward && registry !== null;
  const sealing = new Sealing({ signer, fees: () => relayer.feeDocument().fees, forwards });
  const allowLocal = config.allowLocalRelayers;
  const directory =
    forwards && registry && registryRpc
      ? new Directory({
          client: createPublicClient({ transport: registryRpc }),
          registry: registry.address,
          own: { address: signer.address, document: () => sealing.document() },
          log,
          allowLocal,
        })
      : null;
  directory?.start();
  const lists = new Map<number, ListKeeper>();
  for (const [chainId, { list }] of config.chains) {
    if (!list) continue;
    const rpc = list.nodes ? new RpcPool(list.nodes) : rpcs.get(chainId)!;
    const client = createPublicClient({ transport: rpc.transport() });
    const file = config.pauseFile && join(dirname(config.pauseFile), `list-${chainId}.json`);
    lists.set(chainId, new ListKeeper({ ...list, chainId, client, signer, file, log }));
  }
  for (const keeper of lists.values()) keeper.start();
  const server = createRelayServer({
    relayer,
    chains,
    relayRateLimit: config.relayRateLimit,
    readRateLimit: config.readRateLimit,
    sealing,
    forwarder: directory && new Forwarder(directory, allowLocal),
    forwardRateLimit: config.forwardRateLimit,
    sealedRateLimit: config.sealedRateLimit,
    sealedRelayRateLimit: config.sealedRelayRateLimit,
    trustProxyHops: config.trustProxyHops,
    log,
    pauseFile: config.pauseFile,
    lists,
  });
  const relayerAddress = [...chains.values()][0]?.backend.relayerAddress;
  // Loopback only, whatever RELAYER_HOST says: only the agent in the same host or container reads it.
  const stats =
    config.statsPort === null
      ? null
      : createStatsServer({
          relayer,
          relayerAddress,
          chainIds: [...config.chains.keys()],
          pauseFile: config.pauseFile,
          keeper,
        }).listen(config.statsPort, STATS_HOST);

  server.listen(config.port, config.host, () => {
    const address = server.address();
    log.info('listening', {
      host: config.host,
      port: typeof address === 'object' && address ? address.port : config.port,
      relayer: relayerAddress,
      chains: [...config.chains.keys()].join(','),
    });
  });

  if (process.send) {
    const publicUrl = process.env.AGENT_PUBLIC_URL ?? '';
    process.on('message', (message) => {
      void carryOut(message, {
        setFee: (chainId, fee) => relayer.setFee(chainId, fee),
        preferRpc: (chainId, order) => rpcs.get(chainId)?.prefer(order),
        stake: (action, amount) => {
          if (!keeper) return Promise.reject(new Error('this relayer does not manage its stake'));
          return action === 'join' ? keeper.join(publicUrl, amount) : keeper.add(amount);
        },
      }).then(
        (answer) => answer && process.send?.(answer),
        (error: unknown) => log.error('order_failed', { error: String(error) }),
      );
    });
  }

  const stop = (signal: string) => {
    log.info('stopping', { signal });
    directory?.stop();
    for (const keeper of lists.values()) keeper.stop();
    relayer.waiting.stop();
    stats?.close();
    server.close(() => process.exit(0));
    server.closeIdleConnections();
    setTimeout(() => process.exit(0), 5_000).unref();
  };
  process.once('SIGINT', () => stop('SIGINT'));
  process.once('SIGTERM', () => stop('SIGTERM'));
}

void main();
