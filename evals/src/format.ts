/** Dollars with enough digits for a fraction of a cent. */
export function formatUsd(usd: number) {
  if (usd === 0) return "$0";
  return `$${usd.toFixed(usd < 0.1 ? 4 : 2)}`;
}
