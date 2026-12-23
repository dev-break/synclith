const number = new Intl.NumberFormat('en-US');
const clock = new Intl.DateTimeFormat('en-GB', {
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
});

export const formatNumber = (value: number) => number.format(value);

export const formatTime = (timestamp: number) => clock.format(timestamp);

export function formatMs(value: number | null): string {
  if (value === null) return 'n/a';
  return value < 10 ? `${value.toFixed(1)} ms` : `${number.format(Math.round(value))} ms`;
}

export function formatBytes(value: number | null): string {
  if (value === null) return 'n/a';
  return value < 1000 ? `${value} B` : `${(value / 1000).toFixed(1)} kB`;
}

export function formatMoney(value: string | number, decimals = 2): string {
  return Number(value).toLocaleString('en-US', {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  });
}

/**
 * A decimal number as a count of 10^-decimals, rounded half up. `null` if the text is not a
 * plain decimal number.
 */
function toUnits(text: string, decimals: number): bigint | null {
  const match = /^\s*\+?(\d*)(?:\.(\d*))?(?:e([+-]?\d{1,2}))?\s*$/i.exec(text);
  if (!match || !(match[1] || match[2])) return null;
  const [, whole = '', fraction = '', exponent = '0'] = match;
  const digits = BigInt(whole + fraction);
  const shift = decimals + Number(exponent) - fraction.length;
  if (shift >= 0) return digits * 10n ** BigInt(shift);
  const divisor = 10n ** BigInt(-shift);
  return (digits * 2n + divisor) / (divisor * 2n);
}

function fromUnits(units: bigint, decimals: number): string {
  const digits = units.toString().padStart(decimals + 1, '0');
  return decimals ? `${digits.slice(0, -decimals)}.${digits.slice(-decimals)}` : digits;
}

/** Enough for every digit `String()` prints of a percentage. */
const PERCENT_DECIMALS = 20;

/**
 * Net, tax and total of an invoice the way the server calculates them: in decimal, each
 * rounded half up to the currency's smallest unit. Floating point is a cent off for amounts
 * as ordinary as 2.15 at 10%.
 */
export function invoiceAmounts(
  net: string,
  percent: number,
  decimals: number,
): { net: string; tax: string; total: string } {
  const netUnits = toUnits(net, decimals) ?? 0n;
  const hundred = 100n * 10n ** BigInt(PERCENT_DECIMALS);
  const factor = hundred + (toUnits(String(percent), PERCENT_DECIMALS) ?? 0n);
  const totalUnits = (netUnits * factor * 2n + hundred) / (hundred * 2n);
  return {
    net: fromUnits(netUnits, decimals),
    tax: fromUnits(totalUnits - netUnits, decimals),
    total: fromUnits(totalUnits, decimals),
  };
}

/** The revision is the part of a version people can compare by eye. */
export function shortVersion(version: string | null): string {
  if (!version) return 'none';
  const revision = version.split('.').at(-1);
  return `r${revision}`;
}

export const plural = (count: number, one: string, many = `${one}s`) =>
  `${number.format(count)} ${count === 1 ? one : many}`;
