/**
 * Choosing a batch's tasks from an earlier batch: `--tasks-from=<batch>:failed:<arm>` reruns the
 * tasks an arm failed there, with a few it passed as controls, so a round that fixes failures also
 * shows whether it broke what worked.
 */
import { createHash } from "node:crypto";
import { counted, readBatch } from "./batches";

export type TasksFrom = { batch: string; arm: string };

/** `<batch>:failed:<arm>`, where the batch is a path or a name under the benchmark directory. */
export function parseTasksFrom(text: string): TasksFrom {
  const match = /^(.+):failed:([^:]+)$/.exec(text.trim());
  if (!match)
    throw new Error(
      `--tasks-from takes <batch>:failed:<arm>, as 2026-11-16T05-32-24.148Z:failed:quiet; got "${text}".`,
    );
  return { batch: match[1]!, arm: match[2]! };
}

/**
 * Per source, the tasks the arm failed (a run that counts was not a success) and those it passed
 * (every run that counts was a success). Runs the cap stopped, a site blocked or the judge could
 * not finish count neither way.
 */
export async function failedAndPassed(sources: readonly TasksFrom[], suite: string) {
  const failed = new Set<string>();
  const passed = new Set<string>();
  const batches: string[] = [];
  for (const source of sources) {
    const batch = await readBatch(source.batch);
    if (batch.manifest.suite !== suite)
      throw new Error(`${batch.name} ran the ${batch.manifest.suite} suite, not ${suite}.`);
    if (batch.manifest.arms[source.arm] === undefined)
      throw new Error(`${batch.name} did not run ${source.arm}.`);
    batches.push(batch.name);
    const runs = batch.records.filter((record) => record.arm === source.arm && counted(record));
    for (const scenario of new Set(runs.map((record) => record.scenario))) {
      const own = runs.filter((record) => record.scenario === scenario);
      if (own.some((record) => !record.grade.acceptable)) failed.add(scenario);
      else passed.add(scenario);
    }
  }
  // A task failed in any source is failed, whatever another source says.
  for (const scenario of failed) passed.delete(scenario);
  return { failed, passed, batches };
}

/**
 * `count` of `passed` as controls, the same ones for the same tasks: ordered by a hash of each
 * task's id, so neither the suite's order nor the order the sources were named decides.
 */
export function controls(passed: Iterable<string>, count: number) {
  const key = (task: string) => createHash("sha256").update(task).digest("hex");
  return [...passed].toSorted((a, b) => key(a).localeCompare(key(b))).slice(0, count);
}
