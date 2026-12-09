/**
 * Reading benchmark batches back: their manifests, their graded runs, and whether one batch's
 * runs can stand beside another's. Used to combine the parts of a suite (`report-batches.ts`), to
 * compare a batch against a stored baseline of other arms (`loadBaseline`), and to pick the tasks
 * an arm failed (`tasks.ts`).
 */
import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";
import { z } from "zod";
import { revisionGrading } from "./grading";
import type { RunRecord } from "./record";
import type { Suite } from "./report";

export const ROOT = new URL("../../", import.meta.url).pathname;
export const BENCHMARK_DIRECTORY = join(ROOT, ".quiet/evaluations/benchmark");

export const manifestSchema = z
  .object({
    startedAt: z.string(),
    revision: z.string().nullable(),
    dirty: z.boolean(),
    suite: z.enum(["track-a", "online-mind2web", "causes"]),
    upstream: z.string(),
    model: z.string(),
    reasoningEffort: z.string(),
    /** `priority` when the agents asked for priority processing (Codex's fast mode). */
    serviceTier: z.string().optional(),
    maxSteps: z.number(),
    maxSeconds: z.number().optional(),
    split: z.string(),
    repetitions: z.number(),
    scenarios: z.array(z.string()),
    arms: z.record(z.string(), z.string()),
    capUsd: z.number(),
    judge: z
      .object({
        method: z.string(),
        model: z.string(),
        effort: z.string(),
        upstreamCommit: z.string().optional(),
      })
      .optional(),
    part: z.object({ index: z.number(), count: z.number() }).optional(),
    runs: z.array(z.object({ index: z.number() }).loose()),
    onlineMind2Web: z.object({ revision: z.string(), gitBlob: z.string() }).loose().optional(),
    trackADatasetSha256: z.string().optional(),
    /** Since 2026-11-16: the grading's fingerprint (`grading.ts`). */
    gradingSources: z.string().optional(),
    /** Since 2026-11-16: runs at once. */
    concurrency: z.number().optional(),
  })
  .loose();
export type Manifest = z.infer<typeof manifestSchema>;

export type Batch = {
  /** Absolute. */
  path: string;
  /** Relative to the repository root, as reports name it. */
  name: string;
  manifest: Manifest;
  /** Its graded runs; a run in progress when the batch stopped has none. */
  records: RunRecord[];
};

/** A batch named by its path, or by its directory's name under `.quiet/evaluations/benchmark/`. */
export function resolveBatch(name: string) {
  const path = isAbsolute(name) ? name : resolve(name);
  if (existsSync(path) || isAbsolute(name) || name.includes("/")) return path;
  return join(BENCHMARK_DIRECTORY, name);
}

export async function readBatch(name: string): Promise<Batch> {
  const path = resolveBatch(name);
  if (!existsSync(join(path, "manifest.json")))
    throw new Error(`${path} is no benchmark batch: it has no manifest.json.`);
  const manifest = manifestSchema.parse(
    JSON.parse(await readFile(join(path, "manifest.json"), "utf8")),
  );
  const records: RunRecord[] = [];
  const runs = join(path, "runs");
  for (const run of (await readdir(runs).catch(() => [])).sort()) {
    const file = join(runs, run, "run.json");
    if (existsSync(file)) records.push(JSON.parse(await readFile(file, "utf8")) as RunRecord);
  }
  return { path, name: relative(ROOT, path), manifest, records };
}

/**
 * The grading a batch was measured with. A manifest from before `gradingSources` was recorded
 * takes the fingerprint of the revision it records; `fromRevision` says so, since a dirty
 * checkout's changes cannot be read back.
 */
export function gradingOf(manifest: Manifest) {
  if (manifest.gradingSources) return { fingerprint: manifest.gradingSources, fromRevision: false };
  if (!manifest.revision)
    throw new Error("The batch recorded neither its grading nor its revision.");
  return {
    fingerprint: revisionGrading(manifest.suite as Suite, manifest.revision),
    fromRevision: true,
  };
}

/** Runs at once: batches from before `--concurrency` ran one at a time. */
export const concurrencyOf = (manifest: Manifest) => manifest.concurrency ?? 1;

/** What a batch measured: two batches whose runs are compared must agree on every entry. */
export type Measurement = {
  suite: string;
  upstream: string;
  model: string;
  reasoningEffort: string;
  serviceTier?: string;
  maxSteps: number;
  maxSeconds?: number;
  split: string;
  judge?: Manifest["judge"];
  /** The task data: Online-Mind2Web's dataset revision and file, or Track A's dataset. */
  taskSource: string;
  grading: string;
};

export function measurementOf(manifest: Manifest): Measurement {
  return {
    suite: manifest.suite,
    upstream: manifest.upstream,
    model: manifest.model,
    reasoningEffort: manifest.reasoningEffort,
    ...(manifest.serviceTier ? { serviceTier: manifest.serviceTier } : {}),
    maxSteps: manifest.maxSteps,
    ...(manifest.maxSeconds === undefined ? {} : { maxSeconds: manifest.maxSeconds }),
    split: manifest.split,
    ...(manifest.judge ? { judge: manifest.judge } : {}),
    taskSource: taskSourceOf(manifest),
    grading: gradingOf(manifest).fingerprint,
  };
}

export function taskSourceOf(
  manifest: Pick<Manifest, "onlineMind2Web" | "trackADatasetSha256"> & { suite?: string },
) {
  // The failure-cause fixtures are code: the grading fingerprint covers them.
  if (manifest.suite === "causes") return "Failure-cause fixtures in evals/src/causes/";
  return manifest.onlineMind2Web
    ? `Online-Mind2Web ${manifest.onlineMind2Web.revision} file ${manifest.onlineMind2Web.gitBlob}`
    : `Track A dataset ${manifest.trackADatasetSha256 ?? "(not recorded)"}`;
}

const MEASURED: [string, (measurement: Measurement) => string][] = [
  ["suite", (m) => m.suite],
  ["model backend", (m) => m.upstream],
  ["model", (m) => m.model],
  ["reasoning effort", (m) => m.reasoningEffort],
  ["service tier", (m) => m.serviceTier ?? "default"],
  ["step limit", (m) => String(m.maxSteps)],
  ["time limit", (m) => (m.maxSeconds === undefined ? "not recorded" : `${m.maxSeconds} s`)],
  ["split", (m) => m.split],
  ["task data", (m) => m.taskSource],
  [
    "judge",
    (m) =>
      m.judge
        ? `${m.judge.method} on ${m.judge.model} at ${m.judge.effort} effort${m.judge.upstreamCommit ? `, upstream ${m.judge.upstreamCommit.slice(0, 8)}` : ""}`
        : "none",
  ],
  ["grading code", (m) => m.grading.slice(0, 12)],
];

/** How `other` measured something else than `measurement`, one line per difference. */
export function measurementDifferences(measurement: Measurement, other: Measurement) {
  return MEASURED.flatMap(([what, of]) =>
    of(measurement) === of(other) ? [] : [`its ${what}: ${of(other)} against ${of(measurement)}`],
  );
}

/** A record's outcome counts toward a success rate: not stopped by the cap, blocked or unjudged. */
export const counted = (record: RunRecord) =>
  record.failure !== "spend-cap" &&
  record.grade.outcome !== "blocked" &&
  record.grade.outcome !== "unjudged";

/** What a report says about one arm whose runs come from a baseline. */
export type BaselineArm = {
  arm: string;
  version: string;
  runs: number;
  batches: {
    name: string;
    startedAt: string;
    revision: string | null;
    dirty: boolean;
    /** The manifest predates recorded grading, which was read from its revision. */
    gradingFromRevision: boolean;
    concurrency: number;
  }[];
};

export type Baseline = { arms: BaselineArm[]; records: RunRecord[] };

/**
 * The runs of stored batches that a new batch is compared against: of every arm the new batch
 * does not run, on the new batch's tasks. Refuses a batch that measured something else (suite,
 * model backend, model, effort, step or time limit, split, task data, judge, grading code), one
 * that does not have the tasks, an arm whose version differs between batches, and an arm with no
 * run of one of the tasks.
 */
export async function loadBaseline(
  names: readonly string[],
  measured: { measurement: Measurement; arms: readonly string[]; scenarios: readonly string[] },
): Promise<Baseline> {
  if (!names.length) throw new Error("Name the baseline's batches.");
  const batches = await Promise.all(names.map(readBatch));
  const paths = batches.map((batch) => batch.path);
  const twice = paths.find((path, index) => paths.indexOf(path) !== index);
  if (twice) throw new Error(`${twice} is named twice in the baseline.`);
  for (const batch of batches) {
    const differences = measurementDifferences(measured.measurement, measurementOf(batch.manifest));
    if (differences.length)
      throw new Error(
        `The baseline batch ${batch.name} measured something else than this batch, in ${differences.join("; ")}. A baseline must be measured the same way.`,
      );
    const missing = measured.scenarios.filter((task) => !batch.manifest.scenarios.includes(task));
    if (missing.length)
      throw new Error(
        `The baseline batch ${batch.name} has a different task selection: it does not include ${missing.join(", ")}.`,
      );
  }
  const armNames = [
    ...new Set(batches.flatMap((batch) => Object.keys(batch.manifest.arms))),
  ].filter((arm) => !measured.arms.includes(arm));
  if (!armNames.length)
    throw new Error(
      `The baseline has no arm this batch does not run (${measured.arms.join(", ")}): nothing to compare against.`,
    );
  const arms: BaselineArm[] = [];
  const records: RunRecord[] = [];
  for (const arm of armNames) {
    const holding = batches.filter((batch) => batch.manifest.arms[arm] !== undefined);
    const versions = [...new Set(holding.map((batch) => batch.manifest.arms[arm]!))];
    if (versions.length > 1)
      throw new Error(
        `${arm} ran as different versions in the baseline: ${versions.join("; ")}. Name batches of one version.`,
      );
    const runs = holding.flatMap((batch) =>
      batch.records.filter(
        (record) => record.arm === arm && measured.scenarios.includes(record.scenario),
      ),
    );
    const untried = measured.scenarios.filter(
      (task) => !runs.some((record) => record.scenario === task),
    );
    if (untried.length)
      throw new Error(
        `The baseline has no run of ${arm} on ${untried.join(", ")}. Name batches that ran it there.`,
      );
    records.push(...runs);
    arms.push({
      arm,
      version: versions[0]!,
      runs: runs.length,
      batches: holding
        .filter((batch) => runs.some((record) => batch.records.includes(record)))
        .map((batch) => ({
          name: batch.name,
          startedAt: batch.manifest.startedAt,
          revision: batch.manifest.revision,
          dirty: batch.manifest.dirty,
          gradingFromRevision: gradingOf(batch.manifest).fromRevision,
          concurrency: concurrencyOf(batch.manifest),
        })),
    });
  }
  return { arms, records };
}
