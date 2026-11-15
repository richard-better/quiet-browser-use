/** Formats dollars with enough precision for fractions of a cent. */
export function formatUsd(usd: number): string {
  if (usd === 0) return "$0";
  if (usd < 1) {
    // Two significant digits, and at least whole cents: $0.10, $0.046, $0.0042.
    const digits = Math.max(2, 1 - Math.floor(Math.log10(usd)));
    return `$${usd.toFixed(digits).replace(/(\.\d\d\d*?)0+$/u, "$1")}`;
  }
  return `$${usd.toFixed(2)}`;
}

export const count = new Intl.NumberFormat("en-US");
export const rate = new Intl.NumberFormat("en-US", { maximumSignificantDigits: 3 });

export function calls(total: number) {
  return `${count.format(total)} ${total === 1 ? "call" : "calls"}`;
}
