import { parseAbi } from 'viem';

/** The relay router's calls and event this relayer uses (ADR-0043 F3, ADR-0049), and the errors a relay can end in. */
export const relayRouterAbi = parseAbi([
  'struct Transaction { bytes proof; uint256 root; uint256[3] nullifiers; uint256[5] commitments; uint256 assocRoot; }',
  'struct ExtData { address recipient; address relayer; int256 extAmount; uint256 relayerFee; uint256 refund; uint256 moorFee; uint256 deadline; address token; bytes32[5] ciphertextHashes; bytes32 swapDataHash; }',
  'struct SwapData { address tokenOut; uint128 minOut; bytes path; uint256 surplusP; bytes32 surplusCiphertextHash; }',
  'struct Terms { address recipient; address token; uint256 fee; uint256 sold; bytes path; bytes32 salt; }',
  'function transact(address pool, Transaction txn, ExtData extData, bytes[5] ciphertexts, uint256 minFee)',
  'function swap(address pool, Transaction txn, ExtData extData, SwapData swapData, bytes[5] ciphertexts, bytes surplusCiphertext, uint256 minFee)',
  'function withdraw(address pool, Transaction txn, ExtData extData, bytes[5] ciphertexts, Terms terms, uint256 minFee)',
  'event Relayed(address indexed relayer, address indexed pool, uint256 relayerFee, uint256 burned)',
  'error Reentrancy()',
  'error UnexpectedNative()',
  'error ForwardFailed(address relayer)',
  'error FeeBelowMinimum(uint256 minFee, uint256 fee)',
  'error RecipientIsRouter()',
  'error RecipientMismatch(address expected, address given)',
  'error TokenMismatch(address expected, address given)',
]);

/** Errors of the forwarder and its one-time accounts, which a relayed withdrawal passes through. */
export const feeForwarderErrors = parseAbi([
  'error InvalidTerms()',
  'error InsufficientFee(uint256 fee, uint256 raised)',
  'error InputOverspent(uint256 minBalance, uint256 balance)',
  'error UnsoldRemainder(uint256 amount)',
  'error NativeTransferFailed(address to)',
]);
