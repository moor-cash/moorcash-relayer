import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const script = readFileSync(new URL('../deploy/add-chains.sh', import.meta.url), 'utf8');
const rows = /^CHAINS='\n([\s\S]*?)\n'$/m
  .exec(script)![1]!
  .split('\n')
  .map((line) => line.split(' '));

describe('the chains add-chains.sh can add', () => {
  it('has every column for each', () => {
    expect(rows.map((row) => row[0])).toEqual(['ethereum', 'base', 'optimism', 'arbitrum', 'bnb']);
    for (const row of rows) expect(row).toHaveLength(9);
  });

  // Under the least balance the relayer says it is not ready. Too low a figure has it accept jobs it cannot pay for.
  it.each(rows)('%s: the least balance pays for a few relays at the lowest fee', (...row) => {
    const [lowest, highest, , floor] = row.slice(5).map(BigInt) as [bigint, bigint, bigint, bigint];
    expect(highest).toBeGreaterThan(lowest);
    expect(floor).toBeGreaterThanOrEqual(lowest * 10n);
  });
});
