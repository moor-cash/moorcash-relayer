/**
 * One JSON object per line on stdout. Callers pass only what an operator needs to run the service: request ids,
 * chain ids, transaction hashes, error codes, durations. Never a client IP address, a request body, a header or a key;
 * a field with one of those names is dropped here as a second line of defence.
 */
export type Level = 'debug' | 'info' | 'warn' | 'error';

export type Fields = Record<string, string | number | boolean | bigint | undefined>;

export interface Logger {
  debug(msg: string, fields?: Fields): void;
  info(msg: string, fields?: Fields): void;
  warn(msg: string, fields?: Fields): void;
  error(msg: string, fields?: Fields): void;
}

const ORDER: Record<Level, number> = { debug: 10, info: 20, warn: 30, error: 40 };
const FORBIDDEN = /ip|addr|forwarded|body|header|key|secret|password|token|cookie/i;
const ALLOWED = new Set(['address', 'relayer', 'pool', 'registry', 'stakeToken']);

export function createLogger(
  minimum: Level = 'info',
  write: (line: string) => void = (line) => process.stdout.write(`${line}\n`),
): Logger {
  const emit = (level: Level, msg: string, fields: Fields = {}) => {
    if (ORDER[level] < ORDER[minimum]) return;
    const entry: Record<string, string | number | boolean> = {
      time: new Date().toISOString(),
      level,
      msg,
    };
    for (const [name, value] of Object.entries(fields)) {
      if (value === undefined || (FORBIDDEN.test(name) && !ALLOWED.has(name))) continue;
      entry[name] = typeof value === 'bigint' ? value.toString() : value;
    }
    write(JSON.stringify(entry));
  };
  return {
    debug: (msg, fields) => emit('debug', msg, fields),
    info: (msg, fields) => emit('info', msg, fields),
    warn: (msg, fields) => emit('warn', msg, fields),
    error: (msg, fields) => emit('error', msg, fields),
  };
}

export const silentLogger: Logger = createLogger('error', () => undefined);
