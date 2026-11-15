import { readFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "dotenv";
import { z } from "zod";
import { startTestBrowserService } from "../../src/testing/service";
import { runGeminiJourney } from "../shared/gemini";
import { startPaidRun } from "@quietlabs/development-support/spend-guard";
import { GEMINI_JOURNEY_MODEL, GEMINI_JOURNEY_TURNS, journeyCalls } from "../shared/spend";

// The published Online-Mind2Web fields. Preserve the original instruction and reference length.
const taskSchema = z.object({
  task_id: z.string().min(1),
  website: z.url(),
  task_description: z.string().min(1),
  reference_length: z.number().int().nonnegative(),
});
const datasetFile = process.argv[2];
const selectedId = process.argv[3];
if (!datasetFile || !selectedId) throw new Error("Usage: run-standard.ts <dataset.json> <task_id>");
const bytes = await readFile(datasetFile);
const dataset = z.array(taskSchema).parse(JSON.parse(bytes.toString()));
const task = dataset.find((item) => item.task_id === selectedId);
if (!task) throw new Error("Selected task is not in the dataset.");
startPaidRun({
  name: `Gemini browser task ${selectedId}`,
  plan: [journeyCalls(GEMINI_JOURNEY_MODEL, 1, GEMINI_JOURNEY_TURNS)],
});
const key = process.env.GEMINI_API_KEY || parse(await readFile(".env.local")).GEMINI_API_KEY;
if (!key) throw new Error("GEMINI_API_KEY is required.");
const directory = await mkdtemp(join(tmpdir(), "quiet-standard-browser-"));
const service = await startTestBrowserService({
  stateDirectory: directory,
  identities: ["temporary"],
  executablePath: process.env.QUIET_TEST_CHROME,
  headless: process.env.QUIET_TEST_HEADED === "0",
});
try {
  const browser = service.capability("standard-evaluation");
  const initial = await browser.execute("browser_open", {
    identity: "temporary",
    url: task.website,
  });
  if (initial.status !== "succeeded") throw new Error("Benchmark start page could not be opened.");
  const run = await runGeminiJourney({
    key,
    browser,
    prompt: `${task.task_description}\n\nStart from the already-opened task tab ${initial.tab} at ${task.website}. This is a live-site evaluation with no authorization for purchases, external messages, or other consequential submissions. Stop before those actions and explain the blocker.`,
    signal: AbortSignal.timeout(300_000),
  });
  const output =
    process.env.QUIET_BROWSER_EVAL_OUTPUT ??
    `artifacts/browser-evaluation/standard-${createHash("sha256").update(task.task_id).digest("hex").slice(0, 12)}.json`;
  await mkdir(join(output, ".."), { recursive: true });
  await writeFile(
    output,
    JSON.stringify(
      {
        task,
        datasetSha256: createHash("sha256").update(bytes).digest("hex"),
        initial,
        ...run,
        evaluation: { status: "pending_independent_review", success: null },
        format: "quiet-browser-trace-v1",
      },
      null,
      2,
    ) + "\n",
    { mode: 0o600 },
  );
  console.log(
    JSON.stringify({
      taskId: task.task_id,
      toolCalls: run.trace.length,
      model: run.modelVersion,
      output,
      evaluation: "pending_independent_review",
    }),
  );
  await browser.finish();
} finally {
  await service.close();
  await rm(directory, { recursive: true, force: true });
}
