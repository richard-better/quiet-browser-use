/**
 * `mise run bench:report -- <batch> <batch>...`
 *
 * One report from several batches: the parts of a suite run with `--part=k/n`, or any batches of
 * the same configuration. It refuses batches that differ in what they measure (suite, revision,
 * model, effort, limits, arms and their versions, scenarios, judge) and runs that appear twice,
 * then writes `report.md` and `report.json` under `.quiet/evaluations/benchmark/combined-<time>/`
 * from every graded run (`runs/<run>/run.json`). A batch that was stopped, by a signal or killed
 * outright, contributes the runs it finished. Each batch already wrote its own spend to the
 * ledger, so this adds nothing there.
 */
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";
import { z } from "zod";
import type { RunRecord } from "./record";
import { batchReport, type Suite } from "./report";

const ROOT = new URL("../../", import.meta.url).pathname;

const manifestSchema = z
  .object({
    revision: z.string().nullable(),
    dirty: z.boolean(),
    suite: z.enum(["track-a", "online-mind2web"]),
    upstream: z.string(),
    model: z.string(),
    reasoningEffort: z.string(),
    maxSteps: z.number(),
    maxSeconds: z.number().optional(),
    split: z.string(),
    repetitions: z.number(),
    scenarios: z.array(z.string()),
    arms: z.record(z.string(), z.string()),
    capUsd: z.number(),
    judge: z.object({ method: z.string(), model: z.string(), effort: z.string() }).optional(),
    part: z.object({ index: z.number(), count: z.number() }).optional(),
    runs: z.array(z.object({ index: z.number() }).loose()),
  })
  .loose();
type Manifest = z.infer<typeof manifestSchema>;

/** What must be the same in every batch for their runs to be one comparison. */
const SAME = {
  suite: (manifest: Manifest) => manifest.suite,
  revision: (manifest: Manifest) => `${manifest.revision}${manifest.dirty ? " (dirty)" : ""}`,
  upstream: (manifest: Manifest) => manifest.upstream,
  model: (manifest: Manifest) => manifest.model,
  "reasoning effort": (manifest: Manifest) => manifest.reasoningEffort,
  "step limit": (manifest: Manifest) => String(manifest.maxSteps),
  "time limit": (manifest: Manifest) => String(manifest.maxSeconds),
  split: (manifest: Manifest) => manifest.split,
  repetitions: (manifest: Manifest) => String(manifest.repetitions),
  scenarios: (manifest: Manifest) => manifest.scenarios.join(","),
  arms: (manifest: Manifest) => JSON.stringify(manifest.arms),
  judge: (manifest: Manifest) => JSON.stringify(manifest.judge ?? null),
  "number of parts": (manifest: Manifest) => String(manifest.part?.count ?? 1),
};

/** The batch's spend: its report's, or, for a batch killed before it wrote one, its proxy ledger's. */
async function spentIn(batch: string) {
  const report = await readFile(join(batch, "report.json"), "utf8").catch(() => undefined);
  if (report) return z.object({ spentUsd: z.number() }).parse(JSON.parse(report)).spentUsd;
  const ledger = await readFile(join(batch, "ledger.jsonl"), "utf8").catch(() => "");
  const last = ledger.split("\n").filter(Boolean).at(-1);
  return last ? z.object({ totalUsd: z.number() }).parse(JSON.parse(last)).totalUsd : 0;
}

/** Why a batch stopped early, from its report; a batch with no report was killed outright. */
async function stoppedIn(batch: string, name: string) {
  const report = await readFile(join(batch, "report.json"), "utf8").catch(() => undefined);
  if (!report) return `a kill before its report was written (${name})`;
  const reason = z
    .object({ stoppedBecause: z.string().nullable() })
    .parse(JSON.parse(report)).stoppedBecause;
  return reason ? `${reason} (${name})` : undefined;
}

export async function combineBatches(paths: readonly string[], now = new Date()) {
  if (!paths.length) throw new Error("Name the batches to combine: bench:report -- <batch>...");
  const batches = paths.map((path) => (isAbsolute(path) ? path : resolve(path)));
  const manifests: Manifest[] = [];
  for (const batch of batches) {
    if (!existsSync(join(batch, "manifest.json")))
      throw new Error(`${batch} is no benchmark batch: it has no manifest.json.`);
    manifests.push(
      manifestSchema.parse(JSON.parse(await readFile(join(batch, "manifest.json"), "utf8"))),
    );
  }
  const first = manifests[0]!;
  for (const [what, of] of Object.entries(SAME))
    manifests.forEach((manifest, index) => {
      if (of(manifest) !== of(first))
        throw new Error(
          `${batches[index]} differs from ${batches[0]} in its ${what}: ${of(manifest)} against ${of(first)}. Only batches that measure the same thing combine.`,
        );
    });
  const parts = manifests.map((manifest) => manifest.part?.index ?? 1);
  const count = first.part?.count ?? 1;
  const repeated = parts.filter((index, position) => parts.indexOf(index) !== position);
  if (first.part && repeated.length)
    throw new Error(`Part ${repeated[0]} of ${count} is named twice.`);

  const records: RunRecord[] = [];
  const seen = new Map<string, string>();
  for (const batch of batches) {
    const runs = join(batch, "runs");
    for (const name of (await readdir(runs)).sort()) {
      const path = join(runs, name, "run.json");
      // A run in progress when its batch stopped has a trace but no result.
      if (!existsSync(path)) continue;
      const record = JSON.parse(await readFile(path, "utf8")) as RunRecord;
      const earlier = seen.get(record.run);
      if (earlier) throw new Error(`Run ${record.run} is in both ${earlier} and ${batch}.`);
      seen.set(record.run, batch);
      records.push(record);
    }
  }
  records.sort((a, b) => a.run.localeCompare(b.run));

  const names = batches.map((batch) => relative(ROOT, batch));
  const missing = Array.from({ length: count }, (_, index) => index + 1).filter(
    (index) => !parts.includes(index),
  );
  const sorted = parts.toSorted((a, b) => a - b);
  const stopped = (
    await Promise.all(batches.map((batch, index) => stoppedIn(batch, names[index]!)))
  ).filter((reason): reason is string => reason !== undefined);
  const spent = (await Promise.all(batches.map(spentIn))).reduce((total, usd) => total + usd, 0);
  const { json, markdown } = batchReport(records, {
    suite: first.suite as Suite,
    model: first.model,
    effort: first.reasoningEffort,
    fake: first.upstream === "fake",
    maxSteps: first.maxSteps,
    ...(first.maxSeconds === undefined ? {} : { maxSeconds: first.maxSeconds }),
    split: first.split,
    arms: Object.keys(first.arms),
    scenarios: first.scenarios,
    ...(first.judge ? { judge: first.judge } : {}),
    planned: manifests.reduce((total, manifest) => total + manifest.runs.length, 0),
    stopped,
    spentUsd: spent,
    capUsd: manifests.reduce((total, manifest) => total + manifest.capUsd, 0),
    batches: names,
    ...(first.part
      ? {
          parts:
            `part${sorted.length > 1 ? "s" : ""} ${sorted.join(", ")} of ${count}` +
            (missing.length
              ? `; part${missing.length > 1 ? "s" : ""} ${missing.join(", ")} not given`
              : ""),
        }
      : {}),
    date: now.toISOString().slice(0, 10),
  });
  const directory = join(
    ROOT,
    ".quiet/evaluations/benchmark",
    `combined-${now.toISOString().replaceAll(":", "-")}`,
  );
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await writeFile(join(directory, "report.json"), JSON.stringify(json, null, 2) + "\n", {
    mode: 0o600,
  });
  await writeFile(join(directory, "report.md"), markdown, { mode: 0o600 });
  return { directory, json, markdown };
}

if (import.meta.main) {
  const { directory, markdown } = await combineBatches(process.argv.slice(2));
  console.log(markdown);
  console.error(`Wrote ${relative(ROOT, directory)}/report.md and report.json.`);
}
