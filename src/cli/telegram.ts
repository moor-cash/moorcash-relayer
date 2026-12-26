/**
 * Finds out who the owner is, for the installer: `telegram.ts <code>` waits for `/start <code>` in a private chat with
 * the bot and prints the sender's user id. The code is new each time and shown only on the operator's own screen.
 */
import { secretFile } from '../config';
import { ownerOf } from '../agent/telegram';

const WAIT_MS = 5 * 60_000;

const code = process.argv[2];
const file = process.env.AGENT_TELEGRAM_TOKEN_FILE;
if (!code || !file) {
  process.stderr.write('usage: AGENT_TELEGRAM_TOKEN_FILE=... telegram.ts <code>\n');
  process.exit(2);
}
const owner = await ownerOf(secretFile(file, 'AGENT_TELEGRAM_TOKEN_FILE'), code, WAIT_MS);
if (owner === null) process.exit(1);
process.stdout.write(`${owner}\n`);
