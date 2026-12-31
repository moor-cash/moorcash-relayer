/** Prints the address of the Solana relayer's wallet, for add-solana.sh. The key itself is never printed. */
import { toBase58 } from '@moor/shielded/solana';
import { ed25519 } from '@noble/curves/ed25519';
import { bytesToHex } from 'viem';

import { solanaSecret } from '../solana/config';

const address = ed25519.getPublicKey(solanaSecret(process.env));
process.stdout.write(`${toBase58(bytesToHex(address))}\n`);
