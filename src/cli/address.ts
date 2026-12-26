/** Prints the hot wallet's address, for the installer. The key itself is never printed. */
import { privateKeyToAccount } from 'viem/accounts';

import { readPrivateKey } from '../config';

process.stdout.write(`${privateKeyToAccount(readPrivateKey(process.env)).address}\n`);
