/**
 * The two halves of grading a `run-live.ts` batch outside the runner.
 *
 * `packets <batch>...` writes `<run>.packet.md` next to each result: the task, every browser step
 * with the page it left the run on, and the final answer, trimmed so a grader can read a whole
 * run at once. The final screenshot stays a separate file the grader opens.
 *
 * `report <batch>...` reads each batch's `grades.json` and prints one Markdown row per arm and
 * model. A grade is `{ "verdict": "success" | "failure", "blocked": boolean, "reason": string }`
 * keyed by run name; `blocked` marks a run a bot check or access wall stopped, whatever the
 * verdict. Runs without a grade are counted as ungraded, never as failures.
 */
import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";

const [command, ...batches] = process.argv.slice(2);
if ((command !== "packets" && command !== "report") || !batches.length)
  throw new Error("Usage: live-grading.ts <packets|report> <batch directory>...");

const step = z
  .object({
    tool: z.string(),
    input: z.unknown(),
    result: z
      .object({
        status: z.string(),
        message: z.string().optional(),
        observation: z
          .object({ url: z.string(), title: z.string(), text: z.string() })
          .loose()
          .optional(),
      })
      .loose(),
  })
  .loose();

const result = z
  .object({
    task: z.object({
      task_id: z.string(),
      website: z.string(),
      task_description: z.string(),
      level: z.string().optional(),
    }),
    arm: z.string(),
    model: z.string(),
    repetition: z.number(),
    endToEndMilliseconds: z.number(),
    costUsd: z.number().nullable(),
    usage: z.object({ input: z.number(), output: z.number() }).nullable().optional(),
    steps: z.number(),
    final: z.string().optional(),
    failure: z.string().optional(),
    stop: z.string().optional(),
    evidence: z.object({
      screenshot: z.string().nullable(),
      url: z.string().nullable(),
      title: z.string().nullable(),
    }),
  })
  .loose();

const grade = z.object({
  verdict: z.enum(["success", "failure"]),
  blocked: z.boolean(),
  reason: z.string(),
});

const clip = (text: string, length: number) =>
  text.length > length
    ? `${text.slice(0, length)}\n[... ${text.length - length} more characters]`
    : text;

async function runs(batch: string) {
  const names = (await readdir(batch))
    .filter((name) => /-\d+\.json$/.test(name))
    .map((name) => name.slice(0, -".json".length));
  return Promise.all(
    names.map(async (name) => ({
      name,
      run: result.parse(JSON.parse(await readFile(join(batch, `${name}.json`), "utf8"))),
    })),
  );
}

async function packets(batch: string) {
  for (const { name, run } of await runs(batch)) {
    const trace = (await readFile(join(batch, `${name}.jsonl`), "utf8"))
      .split("\n")
      .filter(Boolean)
      .map((line) => step.parse(JSON.parse(line)));
    const steps = trace.map((entry, index) => {
      const observation = entry.result.observation;
      return [
        `### Step ${index + 1}: ${entry.tool} (${entry.result.status})`,
        "```json",
        clip(JSON.stringify(entry.input), 600),
        "```",
        entry.result.message ? `Message: ${clip(entry.result.message, 400)}` : "",
        observation
          ? `Page: ${observation.title} <${observation.url}>\n\n\`\`\`text\n${clip(observation.text, 2500)}\n\`\`\``
          : "",
      ]
        .filter(Boolean)
        .join("\n");
    });
    const packet = [
      `# ${name}`,
      `Arm: ${run.arm}. Model: ${run.model}. Level: ${run.task.level ?? "unknown"}.`,
      `## Task\n\n${run.task.task_description}\n\nStart: ${run.task.website}`,
      `## Outcome\n\nRunner failure: ${run.failure ?? "none"}. Loop stop: ${run.stop ?? "n/a"}. ` +
        `Steps: ${run.steps}. Final page: ${run.evidence.title ?? "unknown"} <${run.evidence.url ?? "unknown"}>. ` +
        `Final screenshot: ${run.evidence.screenshot ? join(batch, run.evidence.screenshot) : "none"}.`,
      `## Final answer\n\n${run.final?.trim() || "(empty)"}`,
      `## Trace\n\n${steps.join("\n\n")}`,
    ].join("\n\n");
    await writeFile(join(batch, `${name}.packet.md`), packet + "\n", { mode: 0o600 });
  }
  console.log(`Wrote packets in ${batch}`);
}

const median = (values: number[]) => {
  const sorted = values.toSorted((a, b) => a - b);
  return sorted.length ? sorted[Math.floor((sorted.length - 1) / 2)]! : NaN;
};

async function report() {
  const rows = new Map<string, { run: z.infer<typeof result>; grade?: z.infer<typeof grade> }[]>();
  for (const batch of batches) {
    const grades = z
      .record(z.string(), grade)
      .parse(JSON.parse(await readFile(join(batch, "grades.json"), "utf8").catch(() => "{}")));
    for (const { name, run } of await runs(batch)) {
      const key = `${run.arm} | ${run.model}`;
      rows.set(key, [...(rows.get(key) ?? []), { run, grade: grades[name] }]);
    }
  }
  console.log(
    "| Arm | Model | Runs | Graded | Success | Blocked | Runner failures | Median s | Mean steps | Tokens in/out | Cost $ |",
  );
  console.log("| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |");
  for (const [key, entries] of [...rows].toSorted(([a], [b]) => a.localeCompare(b))) {
    const graded = entries.filter((entry) => entry.grade);
    const success = graded.filter((entry) => entry.grade!.verdict === "success").length;
    const tokens = entries.reduce(
      (total, { run }) => ({
        input: total.input + (run.usage?.input ?? 0),
        output: total.output + (run.usage?.output ?? 0),
      }),
      { input: 0, output: 0 },
    );
    console.log(
      `| ${key} | ${entries.length} | ${graded.length} | ${success} (${graded.length ? Math.round((100 * success) / graded.length) : 0}%) | ` +
        `${graded.filter((entry) => entry.grade!.blocked).length} | ${entries.filter(({ run }) => run.failure).length} | ` +
        `${Math.round(median(entries.map(({ run }) => run.endToEndMilliseconds)) / 1000)} | ` +
        `${(entries.reduce((total, { run }) => total + run.steps, 0) / entries.length).toFixed(1)} | ` +
        `${Math.round(tokens.input / 1000)}k/${Math.round(tokens.output / 1000)}k | ` +
        `${entries.reduce((total, { run }) => total + (run.costUsd ?? 0), 0).toFixed(2)} |`,
    );
  }
}

if (command === "packets") for (const batch of batches) await packets(batch);
else await report();
