import { viemBackend } from './chain';
import { ConfigError, loadConfig } from './config';
import { createLogger } from './log';
import { Relayer } from './relayer';
import type { ChainRuntime } from './relayer';
import { createRelayServer } from './server';
import { STATS_HOST, createStatsServer } from './stats';

function main(): void {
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
  for (const [chainId, chain] of config.chains) {
    chains.set(chainId, { config: chain, backend: viemBackend(chain, config.privateKey) });
  }
  const relayer = new Relayer({
    chains,
    minDeadlineSeconds: config.minDeadlineSeconds,
    confirmations: config.confirmations,
    log,
  });
  const server = createRelayServer({
    relayer,
    chains,
    relayRateLimit: config.relayRateLimit,
    readRateLimit: config.readRateLimit,
    trustProxyHops: config.trustProxyHops,
    log,
    pauseFile: config.pauseFile,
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

  const stop = (signal: string) => {
    log.info('stopping', { signal });
    stats?.close();
    server.close(() => process.exit(0));
    server.closeIdleConnections();
    setTimeout(() => process.exit(0), 5_000).unref();
  };
  process.once('SIGINT', () => stop('SIGINT'));
  process.once('SIGTERM', () => stop('SIGTERM'));
}

main();
