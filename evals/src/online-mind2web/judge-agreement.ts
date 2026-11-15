/**
 * How well WebJudge agrees with people on this benchmark's own runs, the measure upstream
 * validates it by (87.4% agreement for GPT-6 Luna on its six agents). No model is called.
 *
 * ```sh
 * mise exec -- bun evals/src/online-mind2web/judge-agreement.ts sheet <batch>
 * # label each run in <batch>/labels.json: "success" or "failure", as upstream's annotators do
 * mise exec -- bun evals/src/online-mind2web/judge-agreement.ts score <batch>
 * ```
 *
 * `sheet` lists every judged run under a neutral id, in a shuffled order, with its task, its
 * screenshots and its final answer, and without its arm or the judge's verdict, so the labels
 * are blind to both. `score` compares the labels with the verdicts: agreement, false positive
 * and false negative rates and Cohen's kappa, overall and per arm.
 */
import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import type { RunRecord } from "../record";
import type { OnlineGrade } from "./suite";

const [command, batch] = process.argv.slice(2);
if ((command !== "sheet" && command !== "score") || !batch)
  throw new Error("Usage: judge-agreement.ts sheet|score <batch>");

const labelsPath = join(batch, "labels.json");
const keyPath = join(batch, "labels-key.json");
const label = z.enum(["success", "failure"]);
const sheet = z.array(z.object({ id: z.string(), label: label.nullable() }).loose());

async function judgedRuns() {
  const runs: RunRecord[] = [];
  for (const name of (await readdir(join(batch!, "runs"))).sort()) {
    const record = JSON.parse(
      await readFile(join(batch!, "runs", name, "run.json"), "utf8"),
    ) as RunRecord;
    const grade = record.grade as OnlineGrade;
    if (grade.outcome === "success" || grade.outcome === "failure") runs.push(record);
  }
  return runs;
}

if (command === "sheet") {
  const runs = await judgedRuns();
  const order = runs
    .map((record) => ({ record, sort: Math.random() }))
    .sort((a, b) => a.sort - b.sort);
  const entries = await Promise.all(
    order.map(async ({ record }, index) => {
      const looks = JSON.parse(
        await readFile(join(batch, "runs", record.run, "looks.json"), "utf8"),
      ) as { screenshot?: string }[];
      return {
        id: `L${String(index + 1).padStart(3, "0")}`,
        task: (record.grade as OnlineGrade).judge?.input
          .split("\n")[0]
          ?.replace(/^User Task: /, ""),
        screenshots: looks.flatMap((look) =>
          look.screenshot ? [join(batch, "runs", record.run, look.screenshot)] : [],
        ),
        finalAnswer: record.final,
        label: null,
      };
    }),
  );
  await writeFile(labelsPath, JSON.stringify(entries, null, 2) + "\n", { mode: 0o600 });
  await writeFile(
    keyPath,
    JSON.stringify(
      Object.fromEntries(order.map(({ record }, index) => [entries[index]!.id, record.run])),
    ) + "\n",
    { mode: 0o600 },
  );
  console.log(`Wrote ${entries.length} runs to label to ${labelsPath}.`);
  process.exit(0);
}

const key = z.record(z.string(), z.string()).parse(JSON.parse(await readFile(keyPath, "utf8")));
const labels = sheet.parse(JSON.parse(await readFile(labelsPath, "utf8")));
const byRun = new Map((await judgedRuns()).map((record) => [record.run, record]));
type Pair = { arm: string; human: boolean; judge: boolean };
const pairs: Pair[] = labels.flatMap((entry) => {
  const record = byRun.get(key[entry.id] ?? "");
  if (!record || entry.label === null) return [];
  return [{ arm: record.arm, human: entry.label === "success", judge: record.grade.acceptable }];
});

/** Agreement, false positive and negative rates, and Cohen's kappa of the judge against people. */
function agreementOf(list: Pair[]) {
  const n = list.length;
  const count = (test: (pair: Pair) => boolean) => list.filter(test).length;
  const agree = count((pair) => pair.human === pair.judge);
  const negatives = count((pair) => !pair.human);
  const positives = n - negatives;
  const judgedYes = count((pair) => pair.judge) / n;
  const humanYes = positives / n;
  const chance = judgedYes * humanYes + (1 - judgedYes) * (1 - humanYes);
  return {
    runs: n,
    agreement: agree / n,
    falsePositiveRate: negatives ? count((pair) => !pair.human && pair.judge) / negatives : null,
    falseNegativeRate: positives ? count((pair) => pair.human && !pair.judge) / positives : null,
    kappa: chance === 1 ? null : (agree / n - chance) / (1 - chance),
    humanSuccessRate: humanYes,
    judgeSuccessRate: judgedYes,
  };
}

if (!pairs.length) throw new Error(`No labelled runs in ${labelsPath}.`);
const result = {
  overall: agreementOf(pairs),
  byArm: Object.fromEntries(
    [...new Set(pairs.map((pair) => pair.arm))].map((arm) => [
      arm,
      agreementOf(pairs.filter((pair) => pair.arm === arm)),
    ]),
  ),
  unlabelled: labels.filter((entry) => entry.label === null).length,
};
await writeFile(join(batch, "judge-agreement.json"), JSON.stringify(result, null, 2) + "\n", {
  mode: 0o600,
});
console.log(JSON.stringify(result, null, 2));
