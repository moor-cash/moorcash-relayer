import {
  feeForwarderAbi,
  governanceAbi,
  poolAbi,
  relayRouterAbi,
  relayerRegistryAbi,
} from '@moor/contracts';
import {
  concatHex,
  encodeAbiParameters,
  encodeDeployData,
  encodeFunctionData,
  parseAbi,
} from 'viem';
import type { Address, ContractFunctionArgs, Hex } from 'viem';

import { forgeBytecode } from './local-chain';

/** Sends creation code and returns the address it created. */
export type Deploy = (bytecode: Hex) => Promise<Address>;

export type PoolConfig = ContractFunctionArgs<typeof poolAbi, 'nonpayable', 'initialize'>[0];

const proxyAbi = parseAbi(['constructor(address implementation, bytes data) payable']);

/** Creation code followed by address constructor arguments. */
function withAddresses(file: string, contract: string, args: Address[]): Hex {
  return concatHex([
    forgeBytecode(file, contract),
    encodeAbiParameters(
      args.map(() => ({ type: 'address' })),
      args,
    ),
  ]);
}

function proxy(implementation: Address, init: Hex): Hex {
  return encodeDeployData({
    abi: proxyAbi,
    bytecode: forgeBytecode('ERC1967Proxy.sol', 'ERC1967Proxy'),
    args: [implementation, init],
  });
}

/** The Pool as DeployPool.s.sol deploys it: behind a proxy, its vaults on one beacon, all owned by a new Governance. */
export async function deployPool(
  deploy: Deploy,
  tokenSetter: Address,
  config: PoolConfig,
): Promise<{ pool: Address; governance: Address }> {
  const governance = await deploy(
    encodeDeployData({
      abi: governanceAbi,
      bytecode: forgeBytecode('Governance.sol', 'Governance'),
      args: [tokenSetter],
    }),
  );
  const vault = await deploy(forgeBytecode('Vault.sol', 'Vault'));
  const beacon = await deploy(
    withAddresses('UpgradeableBeacon.sol', 'UpgradeableBeacon', [vault, governance]),
  );
  const factory = await deploy(withAddresses('VaultFactory.sol', 'VaultFactory', [beacon]));
  const init = encodeFunctionData({
    abi: poolAbi,
    functionName: 'initialize',
    args: [config, factory, governance],
  });
  const pool = await deploy(proxy(await deploy(forgeBytecode('Pool.sol', 'Pool')), init));
  return { pool, governance };
}

export interface RegistryConfig {
  governance: Address;
  stakeToken: Address;
  minStake: bigint;
  unstakeDelay: bigint;
  burnBps: number;
  swapRouter: Address;
  wrappedNative: Address;
}

/**
 * The registry as DeployRegistry.s.sol deploys it, with its FeeForwarder and relay router. The stake burn is priced by
 * a TEST ONLY oracle that never moves: one stake token for one native coin.
 */
export async function deployRegistry(
  deploy: Deploy,
  config: RegistryConfig,
): Promise<{ registry: Address; forwarder: Address }> {
  const { stakeToken, wrappedNative } = config;
  const priceOracle = await deploy(
    withAddresses('RelayMocks.sol', 'MockPriceOracle', [stakeToken, wrappedNative]),
  );
  const forwarder = await deploy(
    encodeDeployData({
      abi: feeForwarderAbi,
      bytecode: forgeBytecode('FeeForwarder.sol', 'FeeForwarder'),
      args: [config.swapRouter, wrappedNative],
    }),
  );
  const router = await deploy(
    encodeDeployData({
      abi: relayRouterAbi,
      bytecode: forgeBytecode('RelayRouter.sol', 'RelayRouter'),
      args: [forwarder],
    }),
  );
  const init = encodeFunctionData({
    abi: relayerRegistryAbi,
    functionName: 'initialize',
    args: [
      stakeToken,
      config.minStake,
      config.unstakeDelay,
      { priceOracle, wrappedNative, burnBps: config.burnBps, twapWindow: 1_800 },
      router,
      config.governance,
    ],
  });
  const implementation = await deploy(forgeBytecode('RelayerRegistry.sol', 'RelayerRegistry'));
  return { registry: await deploy(proxy(implementation, init)), forwarder };
}
