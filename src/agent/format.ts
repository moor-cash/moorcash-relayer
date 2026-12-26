import { formatUnits } from 'viem';

/** Base units as a person reads them, cut to `digits` significant decimals. Both ETH and MOOR have 18 decimals. */
function amount(value: bigint, digits: number): string {
  const [whole, fraction = ''] = formatUnits(value, 18).split('.');
  const leading = whole === '0' || whole === '-0' ? fraction.search(/[1-9]/) : 0;
  const kept = fraction.slice(0, Math.max(leading, 0) + digits).replace(/0+$/, '');
  return kept ? `${whole}.${kept}` : whole!;
}

export const eth = (wei: bigint) => `${amount(wei, 4)} ETH`;
export const moor = (units: bigint) => `${amount(units, 2)} MOOR`;
/** Gas prices are far below one gwei on some chains. */
export const gwei = (wei: bigint) => `${Number(formatUnits(wei, 9)).toPrecision(3)} gwei`;
export const utc = (ms: number) =>
  `${new Date(ms).toISOString().slice(0, 16).replace('T', ' ')} UTC`;
