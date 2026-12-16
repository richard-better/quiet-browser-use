import { parseAriaLine } from "@quietlabs/browser-contract";
import { squeeze } from "../page";

/** Only quote observed state. A later snapshot of the same URL supersedes earlier choices. */
export function observedEvidence(
  snapshots: readonly { url: string; raw: string; snapshot?: boolean }[],
  answer: string,
) {
  const sources = new Set<string>();
  const choices: { url: string; quote: string }[] = [];
  const rows: typeof choices = [];
  const normalized = answer.toLowerCase();
  for (let i = snapshots.length - 1; i >= 0 && sources.size < 6; i--) {
    const { url, raw, snapshot } = snapshots[i]!;
    if (!snapshot || sources.has(url)) continue;
    sources.add(url);
    const lines = raw.split("\n");
    for (const [at, text] of lines.entries()) {
      if (choices.length >= 8 && rows.length >= 3) break;
      if (!/\[(?:checked|pressed|selected)\]|- row\b/u.test(text)) continue;
      const line = parseAriaLine(text);
      if (!line) continue;
      if (
        choices.length < 8 &&
        line.name &&
        line.attrs.some((a) => ["checked", "pressed", "selected"].includes(a))
      ) {
        const quote = squeeze(text);
        if (quote.length <= 300 && !choices.some((c) => c.quote === quote))
          choices.push({ url, quote });
      }
      if (line.role !== "row" || rows.length >= 3) continue;
      let end = at + 1;
      while (end < lines.length && lines[end]!.search(/\S/u) > line.indent) end++;
      const quote = squeeze(lines.slice(at, end).join("\n"));
      if (quote.length > 600 || !/\bcell "\d+\.?"/u.test(quote)) continue;
      const matches = lines.slice(at, end).some((raw) => {
        const name = parseAriaLine(raw)?.name;
        return name && name.length >= 4 && normalized.includes(name.toLowerCase());
      });
      if (matches && !rows.some((r) => r.quote === quote)) rows.push({ url, quote });
    }
  }
  return [...choices, ...rows];
}
