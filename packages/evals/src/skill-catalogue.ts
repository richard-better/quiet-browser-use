import { createHash } from "node:crypto";
import { z } from "zod";

export const skillCatalogueSchema = z.object({
  publication: z.enum(["published", "none"]),
  count: z.number().int().nonnegative(),
  hash: z.string(),
  reason: z.string().optional(),
});
export type SkillCatalogue = z.infer<typeof skillCatalogueSchema>;

/** Hash content, including search-only skills, without machine-specific source paths. */
export function skillCatalogue(values: readonly z.infer<ReturnType<typeof z.json>>[]) {
  const stable = (value: z.infer<ReturnType<typeof z.json>>): string => {
    if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
    const record = z.record(z.string(), z.json()).safeParse(value);
    if (record.success)
      return `{${Object.keys(record.data)
        .filter((key) => key !== "sourcePath")
        .sort()
        .map((key) => `${JSON.stringify(key)}:${stable(record.data[key]!)}`)
        .join(",")}}`;
    return JSON.stringify(value);
  };
  return {
    publication: "published" as const,
    count: values.length,
    hash: createHash("sha256").update(values.map(stable).sort().join("\n")).digest("hex"),
  };
}

export function noSkillsInPrompt(reason: string): SkillCatalogue {
  if (!reason.trim()) throw new Error("A no-skills eval must state its reason.");
  return { publication: "none", count: 0, hash: "none", reason };
}

/** Missing metadata is the historical fixture setup, not an invalid result. */
export function skillCatalogueLabel(value?: SkillCatalogue) {
  return value?.publication === "published"
    ? `${value.count} published skills (${value.hash})`
    : "no skills in prompt";
}

export function assertSkillCataloguesCompatible(left?: SkillCatalogue, right?: SkillCatalogue) {
  if (
    (left?.publication ?? "none") !== (right?.publication ?? "none") ||
    (left?.hash ?? "none") !== (right?.hash ?? "none")
  )
    throw new Error(
      `Cannot compare skill catalogues: ${skillCatalogueLabel(left)} vs ${skillCatalogueLabel(right)}.`,
    );
}
