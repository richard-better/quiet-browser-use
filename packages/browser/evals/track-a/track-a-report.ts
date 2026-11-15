/**
 * Summarizes one or more Track A batches so two loop backends can be read side by side: outcomes
 * per family, and where each journey spent its time. `run-track-a.ts` already records the graded
 * result of every attempt; this only aggregates what is there, and never re-grades anything.
 *
 *   mise exec -- node --import tsx packages/browser/evals/track-a/track-a-report.ts .quiet/evaluations/track-a/<batch> ...
 *
 * Browser time is the sum of the host's own spans for every call in the trace. Everything else is
 * reported as time outside the browser rather than as model time: under `jev` the decision and
 * text-helper calls are measured directly, but a Gemini journey's own thinking time is only ever
 * inferred by subtraction, and the two should not be printed as if they were the same measurement.
 */
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";

const resultSchema = z.object({
  task: z.object({ id: z.string(), family: z.string(), split: z.string() }),
  backend: z.enum(["gemini", "journey", "jev", "enumerated"]).default("gemini"),
  repetition: z.number(),
  milliseconds: z.number(),
  browserMilliseconds: z.number().default(0),
  evaluationMilliseconds: z.array(z.number()).optional(),
  steps: z.number().optional(),
  stop: z.string().optional(),
  failure: z.string().optional(),
  writer: z.object({ calls: z.number(), cached: z.number(), milliseconds: z.number() }).optional(),
  usage: z.object({ total: z.number() }).nullable().optional(),
  grade: z
    .object({
      acceptable: z.boolean(),
      outcome: z.string(),
      answerCorrect: z.boolean(),
      effectsCorrect: z.boolean(),
      evidenceCorrect: z.boolean(),
      recoveryCalls: z.number(),
    })
    .optional(),
});
export type TrackAResult = z.infer<typeof resultSchema>;

function percentile(values: number[], fraction: number): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.min(sorted.length - 1, Math.floor(fraction * sorted.length))]!;
}

export function summarize(results: TrackAResult[]) {
  const backends = [...new Set(results.map((result) => result.backend))];
  return backends.map((backend) => {
    const runs = results.filter((result) => result.backend === backend);
    const graded = runs.filter((run) => run.grade);
    const total = runs.map((run) => run.milliseconds);
    const decisions = runs.flatMap((run) => run.evaluationMilliseconds ?? []);
    const outcomes: Record<string, number> = {};
    for (const run of runs) {
      const outcome = run.grade?.outcome ?? run.failure ?? "unknown";
      outcomes[outcome] = (outcomes[outcome] ?? 0) + 1;
    }
    return {
      backend,
      attempts: runs.length,
      acceptable: graded.filter((run) => run.grade!.acceptable).length,
      answerCorrect: graded.filter((run) => run.grade!.answerCorrect).length,
      effectsCorrect: graded.filter((run) => run.grade!.effectsCorrect).length,
      evidenceCorrect: graded.filter((run) => run.grade!.evidenceCorrect).length,
      outcomes,
      medianMilliseconds: percentile(total, 0.5),
      p95Milliseconds: percentile(total, 0.95),
      medianBrowserMilliseconds: percentile(
        runs.map((run) => Math.round(run.browserMilliseconds)),
        0.5,
      ),
      medianOutsideBrowserMilliseconds: percentile(
        runs.map((run) => Math.round(run.milliseconds - run.browserMilliseconds)),
        0.5,
      ),
      medianDecisionMilliseconds: percentile(decisions, 0.5),
      p95DecisionMilliseconds: percentile(decisions, 0.95),
      decisions: decisions.length,
      textHelperCalls: runs.reduce((sum, run) => sum + (run.writer?.calls ?? 0), 0),
      textHelperMilliseconds: runs.reduce((sum, run) => sum + (run.writer?.milliseconds ?? 0), 0),
    };
  });
}

export function byFamily(results: TrackAResult[]) {
  const families = [...new Set(results.map((result) => result.task.family))];
  return families.map((family) => {
    const runs = results.filter((result) => result.task.family === family);
    return {
      family,
      backends: Object.fromEntries(
        [...new Set(runs.map((run) => run.backend))].map((backend) => {
          const attempts = runs.filter((run) => run.backend === backend);
          return [
            backend,
            {
              acceptable: attempts.filter((run) => run.grade?.acceptable).length,
              attempts: attempts.length,
              outcomes: [
                ...new Set(attempts.map((run) => run.grade?.outcome ?? run.failure ?? "unknown")),
              ],
              medianMilliseconds: percentile(
                attempts.map((run) => run.milliseconds),
                0.5,
              ),
            },
          ];
        }),
      ),
    };
  });
}

export async function readBatch(directory: string): Promise<TrackAResult[]> {
  const entries = await readdir(directory);
  const results: TrackAResult[] = [];
  for (const entry of entries) {
    if (!entry.endsWith(".json") || entry === "manifest.json") continue;
    results.push(resultSchema.parse(JSON.parse(await readFile(join(directory, entry), "utf8"))));
  }
  return results;
}

if (process.argv[1]?.endsWith("track-a-report.ts")) {
  const directories = process.argv.slice(2);
  if (!directories.length) throw new Error("Usage: track-a-report.ts <batch-directory>...");
  const results = (await Promise.all(directories.map(readBatch))).flat();
  console.log(
    JSON.stringify({ summary: summarize(results), families: byFamily(results) }, null, 2),
  );
}
