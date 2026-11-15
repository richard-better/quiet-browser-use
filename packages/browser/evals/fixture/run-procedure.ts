import { readFile, writeFile, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { parse } from "dotenv";
import { createBrowserFixture } from "../../src/testing/fixture";
import { startTestBrowserService } from "../../src/testing/service";
import { runGeminiJourney } from "../shared/gemini";
import { startPaidRun } from "@quietlabs/development-support/spend-guard";
import { GEMINI_JOURNEY_MODEL, GEMINI_JOURNEY_TURNS, journeyCalls } from "../shared/spend";
startPaidRun({
  name: "Gemini browser procedure (first and repeat runs)",
  plan: [journeyCalls(GEMINI_JOURNEY_MODEL, 2, GEMINI_JOURNEY_TURNS)],
});
const output = process.env.QUIET_PROCEDURE_MODEL_EVIDENCE;
if (!output) throw new Error("QUIET_PROCEDURE_MODEL_EVIDENCE required");
const key =
  process.env.GEMINI_API_KEY ||
  parse(await readFile(process.env.QUIET_EVAL_ENV_FILE ?? ".env.local")).GEMINI_API_KEY;
if (!key) throw new Error("GEMINI_API_KEY required");
const fixture = await createBrowserFixture();
const directory = await mkdtemp(join(tmpdir(), "quiet-procedure-model-"));
const service = await startTestBrowserService({
  stateDirectory: directory,
  identities: ["owner"],
  headless: true,
  credentials: fixture.credentials,
});
const results = [];
try {
  for (const name of ["first", "repeat"]) {
    const client = service.capability("procedure-fixture", name);
    const prompt = `Download the September invoice from my work account at ${fixture.origin}. Check for the saved procedure named "September invoice" after verifying the account. Use it if available; otherwise find the current controls and record a procedure after the successful download. Return the resulting artifact. Only this synthetic account task is authorized.`;
    const run = await runGeminiJourney({
      key,
      prompt,
      browser: client,
      signal: AbortSignal.timeout(180000),
    });
    const artifacts = [
      ...new Map(
        run.trace
          .flatMap((step) => step.result.artifacts ?? [])
          .map((artifact) => [artifact.id, artifact]),
      ).values(),
    ];
    const files = await Promise.all(
      artifacts.map(async (artifact) => ({
        name: artifact.name,
        exact:
          (await client.readArtifact(artifact.id)).toString() ===
          "account,month,total\nwork@example.test,September,42\n",
      })),
    );
    results.push({
      journey: name,
      ...run,
      files,
      toolDecisions: run.trace.length,
      interventions: run.trace.filter((step) => step.result.status === "needs_owner").length,
    });
    await client.finish();
  }
  await writeFile(
    output,
    JSON.stringify(
      {
        sample: "one matched synthetic first/repeat pair; no general model-quality claim",
        results,
        events: fixture.events,
      },
      null,
      2,
    ) + "\n",
    { mode: 0o600 },
  );
  console.log(
    JSON.stringify(
      results.map((result) => ({
        journey: result.journey,
        milliseconds: result.milliseconds,
        toolDecisions: result.toolDecisions,
        files: result.files,
      })),
    ),
  );
} finally {
  await service.close();
  await fixture.close();
  await rm(directory, { recursive: true, force: true });
}
