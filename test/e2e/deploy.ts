import {
  moorGovernanceAbi,
  moorPoolAbi,
  moorRelayAbi,
  moorRelayFeesAbi,
  moorRelayersAbi,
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

export type PoolConfig = ContractFunctionArgs<typeof moorPoolAbi, 'nonpayable', 'initialize'>[0];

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

function proxy(contract: 'MoorPool' | 'MoorRelayers', implementation: Address, init: Hex): Hex {
  return encodeDeployData({
    abi: proxyAbi,
    bytecode: forgeBytecode(`${contract}.sol`, contract),
    args: [implementation, init],
  });
}

/** The Pool as DeployPool.s.sol deploys it: behind a proxy, its reserves on one beacon, all owned by a new Governance. */
export async function deployPool(
  deploy: Deploy,
  tokenSetter: Address,
  config: PoolConfig,
): Promise<{ pool: Address; governance: Address }> {
  const governance = await deploy(
    encodeDeployData({
      abi: moorGovernanceAbi,
      bytecode: forgeBytecode('MoorGovernance.sol', 'MoorGovernance'),
      args: [tokenSetter],
    }),
  );
  const reserve = await deploy(forgeBytecode('MoorReserveV1.sol', 'MoorReserveV1'));
  const beacon = await deploy(
    withAddresses('MoorReserveBeacon.sol', 'MoorReserveBeacon', [reserve, governance]),
  );
  const factory = await deploy(
    withAddresses('MoorReserveFactory.sol', 'MoorReserveFactory', [beacon]),
  );
  const init = encodeFunctionData({
    abi: moorPoolAbi,
    functionName: 'initialize',
    args: [config, factory, governance],
  });
  const implementation = await deploy(forgeBytecode('MoorPoolV1.sol', 'MoorPoolV1'));
  const pool = await deploy(proxy('MoorPool', implementation, init));
  return { pool, governance };
}

export interface RegistryConfig {
  pool: Address;
  governance: Address;
  /** A thousandth of its supply at this moment is what a relayer has to stake. */
  stakeToken: Address;
  unstakeDelay: bigint;
  burnBps: number;
  swapRouter: Address;
  wrappedNative: Address;
}

/**
 * The registry as DeployRegistry.s.sol deploys it, with its fee forwarder and relay router. The stake burn is priced by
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
      abi: moorRelayFeesAbi,
      bytecode: forgeBytecode('MoorRelayFees.sol', 'MoorRelayFees'),
      args: [config.swapRouter, wrappedNative],
    }),
  );
  const router = await deploy(
    encodeDeployData({
      abi: moorRelayAbi,
      bytecode: forgeBytecode('MoorRelayV1.sol', 'MoorRelayV1'),
      args: [config.pool, forwarder],
    }),
  );
  const init = encodeFunctionData({
    abi: moorRelayersAbi,
    functionName: 'initialize',
    args: [
      stakeToken,
      config.unstakeDelay,
      {
        priceOracle,
        wrappedNative,
        burnBps: config.burnBps,
        twapWindow: 1_800,
        maxBurnPerNative: 10n ** 18n,
      },
      router,
      config.governance,
    ],
  });
  const implementation = await deploy(forgeBytecode('MoorRelayersV1.sol', 'MoorRelayersV1'));
  return { registry: await deploy(proxy('MoorRelayers', implementation, init)), forwarder };
}
