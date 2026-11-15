/** An ISO 4217 code, which a Chart's unit uses for money. */
const currencyCode = /^[A-Z]{3}$/u;

/**
 * The symbol a chart writes for a currency: the short one the owner writes, such as "$" for USD
 * rather than "US$", while a currency that shares its short symbol keeps the mark that tells it
 * apart. That is CLDR's international symbol ("$", "€", "£", "CA$", "CN¥"), or for a currency
 * that has none but a short symbol of its own, that symbol ("Ft", "zł"); otherwise the code
 * ("SEK", whose "kr" is also Norway's and Denmark's).
 */
export function currencySymbol(code: string): string {
  const symbol = currencyPart(code, "symbol");
  if (symbol !== code) return symbol;
  const narrow = currencyPart(code, "narrowSymbol");
  return narrowSymbolOwners().get(narrow) === 1 ? narrow : code;
}

let owners: Map<string, number> | undefined;

/** How many currencies write each short symbol. Empty where the runtime cannot list them. */
function narrowSymbolOwners() {
  if (owners) return owners;
  owners = new Map();
  const codes = "supportedValuesOf" in Intl ? Intl.supportedValuesOf("currency") : [];
  for (const code of codes) {
    const narrow = currencyPart(code, "narrowSymbol");
    owners.set(narrow, (owners.get(narrow) ?? 0) + 1);
  }
  return owners;
}

function currencyPart(code: string, currencyDisplay: "symbol" | "narrowSymbol") {
  const format = new Intl.NumberFormat("en", {
    style: "currency",
    currency: code,
    currencyDisplay,
  });
  return format.formatToParts(1).find((part) => part.type === "currency")?.value ?? code;
}

let splits: boolean | undefined;

/**
 * Whether this runtime names the currency part of a formatted number, so a chart can put its own
 * symbol there. Hermes on iOS may not; there the locale's own symbol stays, such as "US$".
 */
function splitsCurrency() {
  splits ??=
    "formatToParts" in Intl.NumberFormat.prototype &&
    new Intl.NumberFormat("en", { style: "currency", currency: "USD" })
      .formatToParts(1)
      .some((part) => part.type === "currency");
  return splits;
}

export type ChartValueFormat = {
  /** For a scale, such as "$4K" or "5 kg". */
  readonly compact: (value: number) => string;
  /** For a labelled value, a summary or a table, such as "$4,400" or "12 kg". */
  readonly exact: (value: number) => string;
  /** The unit as the chart writes it, such as "$" for USD or "kg"; undefined for plain counts. */
  readonly unit: string | undefined;
};

/**
 * How a Chart writes its values in `locale` (the runtime's when undefined). An ISO 4217 unit such
 * as "USD" writes them as money with `currencySymbol`, placed and grouped the locale's way; any
 * other unit follows the number, such as "12 kg" or "40%".
 */
export function chartValueFormat(unit: string | undefined, locale?: string): ChartValueFormat {
  const currency = unit && currencyCode.test(unit) ? unit : undefined;
  const symbol = currency && splitsCurrency() ? currencySymbol(currency) : undefined;
  let style: Intl.NumberFormatOptions = {};
  if (currency) style = { style: "currency", currency };
  if (symbol) style = { ...style, currencyDisplay: "narrowSymbol" };
  let suffix = "";
  if (unit && !currency) suffix = unit === "%" ? "%" : ` ${unit}`;
  /** Built on first use, so a caller that writes only exact values never builds a compact one. */
  const writer = (options: Intl.NumberFormatOptions) => {
    let format: Intl.NumberFormat | undefined;
    return (value: number) => {
      format ??= new Intl.NumberFormat(locale, { ...style, ...options });
      const text = symbol
        ? format
            .formatToParts(value)
            .map((part) => (part.type === "currency" ? symbol : part.value))
            .join("")
        : format.format(value);
      return `${text}${suffix}`;
    };
  };
  return {
    compact: writer({ notation: "compact", minimumFractionDigits: 0, maximumFractionDigits: 1 }),
    exact: writer({ minimumFractionDigits: 0, maximumFractionDigits: 2 }),
    unit: symbol ?? unit,
  };
}
