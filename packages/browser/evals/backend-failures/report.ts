import { fingerprintSchema, type Fingerprint, protocol } from "./provenance";
import { z } from "zod";
import { bootstrapCI } from "@quietlabs/evals/compare";
import { writeFileSync, renameSync, mkdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import type { Arm, Case } from "./suite";

export type BatchMetadata = {
  model: string;
  reasoning?: string;
  createdAt?: string;
  judgeModel?: string;
  rubric?: string;
  protocol?: number;
  fingerprint?: Fingerprint;
  calibrationPassed?: boolean;
};
export type Entry = {
  id: Case;
  rep: number;
  arm: Arm;
  state: "pending" | "running" | "completed" | "error" | "crashed";
  pass?: boolean;
  error?: string;
  file?: string;
};
export function plan(selected: readonly Case[], repeat: number): Entry[] {
  return Array.from({ length: repeat }, (_, rep) =>
    selected.flatMap((id) =>
      (rep % 2 ? (["without", "with"] as const) : (["with", "without"] as const)).map((arm) => ({
        id,
        rep,
        arm,
        state: "pending" as const,
      })),
    ),
  ).flat();
}
export function summarize(entries: readonly Entry[], calibrationPassed = false) {
  const perCase = [...new Set(entries.map((entry) => entry.id))].map((id) => {
    const rows = entries.filter((entry) => entry.id === id);
    const paired = { bothPass: 0, withOnly: 0, withoutOnly: 0, bothFail: 0 };
    const differences: number[] = [];
    let completePairs = 0;
    const repetitions = [...new Set(rows.map((row) => row.rep))];
    for (const rep of repetitions) {
      const withArm = rows.find((row) => row.rep === rep && row.arm === "with");
      const withoutArm = rows.find((row) => row.rep === rep && row.arm === "without");
      if (withArm?.state !== "completed" || withoutArm?.state !== "completed") continue;
      completePairs++;
      differences.push(Number(withArm.pass) - Number(withoutArm.pass));
      if (withArm.pass && withoutArm.pass) paired.bothPass++;
      else if (withArm.pass) paired.withOnly++;
      else if (withoutArm.pass) paired.withoutOnly++;
      else paired.bothFail++;
    }
    const withRate = completePairs ? (paired.bothPass + paired.withOnly) / completePairs : null;
    const withoutRate = completePairs
      ? (paired.bothPass + paired.withoutOnly) / completePairs
      : null;
    const missingPairs = repetitions.length - completePairs;
    const eligible = calibrationPassed && completePairs >= 10 && missingPairs === 0;
    return {
      id,
      role: id === "checkout" ? "diagnostic-negative-control" : "primary",
      plannedPairs: repetitions.length,
      completePairs,
      missingPairs,
      missingArms: rows.filter((row) => row.state !== "completed").length,
      errors: rows.filter((row) => row.state === "error" || row.state === "crashed").length,
      eligible,
      withRate,
      withoutRate,
      paired,
      comparison:
        eligible && withRate !== null && withoutRate !== null
          ? {
              delta: withRate - withoutRate,
              interval95: bootstrapCI(differences),
              resamplingUnit: "paired repetition",
            }
          : null,
    };
  });
  const primary = perCase.filter((row) => row.role === "primary");
  const eligible = calibrationPassed && primary.length > 0 && primary.every((row) => row.eligible);
  return {
    comparisonGate: calibrationPassed
      ? "Passing calibration"
      : "No matching passing calibration: comparisons withheld",
    plannedArms: entries.length,
    completedArms: entries.filter((row) => row.state === "completed").length,
    missingArms: entries.filter((row) => row.state !== "completed").length,
    perCase,
    primaryComparison: eligible
      ? {
          label: "Exploratory, limited to these four fixtures; no population generalization",
          interval95: bootstrapCI(primary.map((row) => row.comparison!.delta)),
          resamplingUnit: "fixture mean paired difference",
          cases: primary.map((row) => row.id),
          meanPairedDelta:
            primary.reduce((sum, row) => sum + (row.comparison?.delta ?? 0), 0) / primary.length,
        }
      : null,
    diagnostic: perCase.filter((row) => row.role === "diagnostic-negative-control"),
  };
}
/** One atomic checkpoint contains the denominator and its matching summary, even on process.exit. */
export function checkpoint(directory: string, metadata: BatchMetadata, entries: Entry[]) {
  const data = {
    ...metadata,
    state: entries.every((row) => row.state === "completed") ? "complete" : "incomplete",
    entries,
    summary: summarize(entries, metadata.calibrationPassed),
  };
  const temporary = join(directory, "run.json.tmp");
  writeFileSync(temporary, JSON.stringify(data, null, 2));
  renameSync(temporary, join(directory, "run.json"));
}
const entrySchema = z.object({
  id: z.enum(["save", "search", "checkout", "transient", "analytics"]),
  rep: z.number().int().nonnegative(),
  arm: z.enum(["with", "without"]),
  state: z.enum(["pending", "running", "completed", "error", "crashed"]),
  pass: z.boolean().optional(),
  error: z.string().optional(),
  file: z.string().optional(),
});
export const manifestSchema = z.object({
  model: z.string(),
  reasoning: z.string().optional(),
  judgeModel: z.string().optional(),
  rubric: z.string().optional(),
  protocol: z.number().optional(),
  fingerprint: fingerprintSchema.optional(),
  entries: z.array(entrySchema),
});
export async function executePlan<T>(options: {
  directory: string;
  metadata: BatchMetadata;
  entries: Entry[];
  concurrency?: number;
  run(entry: Entry): Promise<T>;
  judge(result: T): Promise<{ grade: { pass: boolean } }>;
}) {
  const { directory, metadata, entries } = options;
  const manifestPath = join(directory, "run.json");
  if (existsSync(manifestPath))
    throw new Error(
      "Run already exists; use a fresh --output. Crashed attempts are never recollected.",
    );
  const persist = () => checkpoint(directory, metadata, entries);
  persist();
  let cursor = 0;
  const worker = async () => {
    while (cursor < entries.length) {
      const entry = entries[cursor++]!;
      if (entry.state === "completed" || entry.state === "crashed") continue;
      entry.state = "running";
      delete entry.error;
      persist();
      const file = `${entry.id}-${entry.rep}-${entry.arm}.json`;
      try {
        const path = join(directory, file);
        const result = await options.run(entry);
        writeFileSync(path + ".tmp", JSON.stringify(result, null, 2), { flag: "wx" });
        renameSync(path + ".tmp", path);
        entry.file = file;
        const judged = await options.judge(result);
        mkdirSync(join(directory, "grades"), { recursive: true });
        const gradePath = join(directory, "grades", file);
        writeFileSync(gradePath + ".tmp", JSON.stringify(judged, null, 2));
        renameSync(gradePath + ".tmp", gradePath);
        entry.pass = judged.grade.pass;
        entry.state = "completed";
      } catch (error) {
        entry.state = "crashed";
        entry.error = String(error);
        delete entry.pass;
      }
      persist();
    }
  };
  const concurrency = z
    .number()
    .int()
    .min(1)
    .max(3)
    .parse(options.concurrency ?? 2);
  await Promise.all(Array.from({ length: concurrency }, worker));
  persist();
  return summarize(entries, metadata.calibrationPassed);
}

export function regradeManifest(input: z.input<typeof manifestSchema>) {
  const parsed = manifestSchema.parse(input);
  if (parsed.protocol !== protocol || !parsed.fingerprint)
    throw new Error("Regrading requires the current collection protocol and its fingerprint");
  return parsed;
}
