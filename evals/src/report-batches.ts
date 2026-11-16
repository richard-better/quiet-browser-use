/**
 * `mise run bench:report -- <batch> <batch>... [--baseline=<batch>,<batch>...]`
 *
 * One report from several batches: the parts of a suite run with `--part=k/n`, or any batches of
 * the same configuration. It refuses batches that differ in what they measure (suite, revision,
 * model, effort, limits, arms and their versions, scenarios, judge) and runs that appear twice,
 * then writes `report.md` and `report.json` under `.quiet/evaluations/benchmark/combined-<time>/`
 * from every graded run (`runs/<run>/run.json`). A batch that was stopped, by a signal or killed
 * outright, contributes the runs it finished. Each batch already wrote its own spend to the
 * ledger, so this adds nothing there.
 *
 * With `--baseline`, the report adds the named batches' runs of every arm the batches did not run,
 * on the same tasks, after `loadBaseline` (`batches.ts`) has checked that they measured the same.
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { parseArgs } from "node:util";
import { z } from "zod";
import {
  BENCHMARK_DIRECTORY,
  loadBaseline,
  measurementOf,
  readBatch,
  ROOT,
  type Manifest,
} from "./batches";
import type { RunRecord } from "./record";
import { batchReport, type Suite } from "./report";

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

export async function combineBatches(
  paths: readonly string[],
  now = new Date(),
  baselineNames: readonly string[] = [],
) {
  if (!paths.length) throw new Error("Name the batches to combine: bench:report -- <batch>...");
  const read = await Promise.all(paths.map(readBatch));
  const batches = read.map((batch) => batch.path);
  const manifests = read.map((batch) => batch.manifest);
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
  for (const batch of read)
    for (const record of batch.records) {
      const earlier = seen.get(record.run);
      if (earlier) throw new Error(`Run ${record.run} is in both ${earlier} and ${batch.path}.`);
      seen.set(record.run, batch.path);
      records.push(record);
    }
  records.sort((a, b) => a.run.localeCompare(b.run));

  const names = read.map((batch) => batch.name);
  const baseline = baselineNames.length
    ? await loadBaseline(baselineNames, {
        measurement: measurementOf(first),
        arms: Object.keys(first.arms),
        scenarios: first.scenarios,
      })
    : undefined;
  const startedAt = manifests.map((manifest) => manifest.startedAt).toSorted()[0]!;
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
    ...(baseline ? { baseline: { ...baseline, measuredAt: startedAt } } : {}),
  });
  const directory = join(BENCHMARK_DIRECTORY, `combined-${now.toISOString().replaceAll(":", "-")}`);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await writeFile(join(directory, "report.json"), JSON.stringify(json, null, 2) + "\n", {
    mode: 0o600,
  });
  await writeFile(join(directory, "report.md"), markdown, { mode: 0o600 });
  return { directory, json, markdown };
}

if (import.meta.main) {
  const { values, positionals } = parseArgs({
    options: { baseline: { type: "string", multiple: true } },
    allowPositionals: true,
    strict: true,
  });
  const baseline = (values.baseline ?? [])
    .flatMap((value) => value.split(","))
    .map((name) => name.trim())
    .filter(Boolean);
  const { directory, markdown } = await combineBatches(positionals, new Date(), baseline);
  console.log(markdown);
  console.error(`Wrote ${relative(ROOT, directory)}/report.md and report.json.`);
}
