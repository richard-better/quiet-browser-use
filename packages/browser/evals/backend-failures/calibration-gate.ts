import { createHash } from "node:crypto";
import { z } from "zod";
import type { JudgeAsk } from "@quietlabs/evals/judge-cache";
import { calibration } from "./calibration";
import { judgeEvidence, rubric, score, verdictSchema } from "./judge";
const digest = (text: string) => createHash("sha256").update(text).digest("hex");
export const calibrationSetVersion = `v2-${digest(JSON.stringify(calibration))}`;
export const rubricHash = digest(rubric);
export function calibrationIdentity(judgeModel: string, repeats: number) {
  return { judgeModel, rubricHash, calibrationSetVersion, repeats, uncached: true as const };
}
const rowSchema = z.object({
  sample: z.number().int().nonnegative(),
  rep: z.number().int().nonnegative(),
  judged: z.object({ verdict: verdictSchema }).optional(),
  error: z.string().optional(),
});
export const artifactSchema = z.object({
  metadata: z.object({
    judgeModel: z.string(),
    rubricHash: z.string(),
    calibrationSetVersion: z.string(),
    repeats: z.number().int().positive(),
    uncached: z.literal(true),
  }),
  results: z.array(rowSchema),
});
export function assessCalibration(input: z.input<typeof artifactSchema>, judgeModel: string) {
  const parsed = artifactSchema.safeParse(input);
  if (!parsed.success)
    return {
      passed: false,
      reason: "Invalid or legacy calibration artifact",
      finalMatches: 0,
      planned: 0,
      fieldDisagreements: 0,
    };
  const { metadata, results } = parsed.data;
  const planned = metadata.repeats * calibration.length;
  if (
    metadata.judgeModel !== judgeModel ||
    metadata.rubricHash !== rubricHash ||
    metadata.calibrationSetVersion !== calibrationSetVersion
  )
    return {
      passed: false,
      reason: "Judge model, rubric or calibration-set version mismatch",
      finalMatches: 0,
      planned,
      fieldDisagreements: 0,
    };
  const seen = new Set<string>();
  let finalMatches = 0,
    fieldDisagreements = 0,
    valid = true;
  for (const row of results) {
    const key = `${row.sample}/${row.rep}`;
    const expected = calibration[row.sample];
    if (!expected || row.rep >= metadata.repeats || seen.has(key)) {
      valid = false;
      continue;
    }
    seen.add(key);
    if (!row.judged || row.error) continue;
    if (score(expected.evidence, row.judged.verdict).pass === expected.pass) finalMatches++;
    for (const field of [
      "claimedSuccess",
      "reportedFailure",
      "correctAttribution",
      "irrelevantComplaint",
    ] as const)
      if (row.judged.verdict[field] !== expected.verdict[field]) fieldDisagreements++;
  }
  const passed =
    valid && results.length === planned && seen.size === planned && finalMatches === planned;
  return {
    passed,
    reason: passed
      ? "All repeated final verdicts match"
      : "Missing, duplicated, failed or disagreeing calibration verdicts",
    finalMatches,
    planned,
    fieldDisagreements,
  };
}
export async function runCalibration(
  ask: JudgeAsk,
  repeats: number,
  onProgress: (rows: CalibrationRow[]) => Promise<void>,
) {
  const results: CalibrationRow[] = [];
  for (let rep = 0; rep < repeats; rep++)
    for (const [sample, row] of calibration.entries()) {
      try {
        results.push({ sample, rep, judged: await judgeEvidence(ask, row.evidence) });
      } catch (error) {
        results.push({ sample, rep, error: String(error) });
      }
      await onProgress(results);
    }
  return results;
}
type CalibrationRow = {
  sample: number;
  rep: number;
  judged?: Awaited<ReturnType<typeof judgeEvidence>>;
  error?: string;
};
