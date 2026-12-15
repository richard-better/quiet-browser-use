/**
 * How a value is matched: `text` stands alone when short, `pan` and `expiry` in any card
 * formatting, `value` (an owner's variable) anywhere, even run together with other characters.
 */
export type CredentialKind = "text" | "pan" | "expiry" | "value";

/** Credential values stay task-local. Match PAN formatting without trusting page presentation. */
export class CredentialRedaction {
  private readonly values = new Map<string, CredentialKind>();
  revision = 0;

  add(value: string, kind: CredentialKind = "text") {
    const previous = this.values.get(value);
    if (!value || previous === kind || (previous !== undefined && previous !== "text"))
      return false;
    this.values.set(value, kind);
    this.revision++;
    return true;
  }

  get size() {
    return this.values.size;
  }

  clear() {
    this.values.clear();
    this.revision++;
  }

  *[Symbol.iterator]() {
    yield* this.values.keys();
  }

  patterns() {
    return [...this.values].map(([value, kind]) => {
      const escaped = value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      if (kind === "pan") return new RegExp([...value].join("[\\s\\p{Pd}]*"), "u");
      if (kind === "expiry") {
        const [month, year] = value.split("/");
        return new RegExp(`(?<!\\d)${month}[\\s/\\p{Pd}]*${year}(?!\\d)`, "u");
      }
      if (kind === "value") return new RegExp(escaped, "u");
      if (/^\d{1,4}$/.test(value))
        return new RegExp(
          `(?<![\\p{L}\\p{N}_])(?<!\\d[.,])${escaped}(?![\\p{L}\\p{N}_]|[.,]\\d)`,
          "u",
        );
      return new RegExp(
        value.length <= 4 ? `(?<![\\p{L}\\p{N}_])${escaped}(?![\\p{L}\\p{N}_])` : escaped,
        "u",
      );
    });
  }

  networkValues(): (string | RegExp)[] {
    const encodedShortValues = [...this]
      .filter((value) => value.length < 4)
      .map((value) => Buffer.from(value).toString("base64"));
    return [...this, ...encodedShortValues, ...this.patterns()];
  }

  redact(value: string) {
    for (const pattern of this.patterns())
      value = value.replace(new RegExp(pattern, "gu"), "[redacted]");
    return value;
  }

  /** Array boundaries cannot let a known PAN escape as a sequence of separate text nodes. */
  redactParts(values: string[]) {
    const joined = values.join("\n");
    const ranges = this.patterns().flatMap((pattern) =>
      [...joined.matchAll(new RegExp(pattern, "gu"))].map(
        (match) => [match.index, match.index + match[0].length] as const,
      ),
    );
    let offset = 0;
    return values.map((value) => {
      const start = offset;
      offset += value.length + 1;
      return ranges.some(([from, to]) => from < start + value.length && to > start)
        ? "[redacted]"
        : value;
    });
  }
}
