import { readFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "dotenv";
import { z } from "zod";
import { createBrowserFixture } from "../../src/testing/fixture";
import { startTestBrowserService } from "../../src/testing/service";
import { runGeminiJourney } from "../shared/gemini";
import { startPaidRun } from "@quietlabs/development-support/spend-guard";
import { GEMINI_JOURNEY_MODEL, GEMINI_JOURNEY_TURNS, journeyCalls } from "../shared/spend";

const task = z
  .enum(["invoice-work", "invoice-personal", "support-ticket"])
  .parse(process.env.QUIET_BROWSER_EVAL_TASK ?? "invoice-work");
startPaidRun({
  name: `Gemini browser fixture (${task})`,
  plan: [journeyCalls(GEMINI_JOURNEY_MODEL, 1, GEMINI_JOURNEY_TURNS)],
});
const key = process.env.GEMINI_API_KEY || parse(await readFile(".env.local")).GEMINI_API_KEY;
if (!key) throw new Error("GEMINI_API_KEY is required.");
const fixture = await createBrowserFixture();
const directory = await mkdtemp(join(tmpdir(), "quiet-gemini-browser-"));
const handoffs: string[] = [];
let service: Awaited<ReturnType<typeof startTestBrowserService>> | undefined;
try {
  service = await startTestBrowserService({
    stateDirectory: directory,
    identities: ["owner", "temporary"],
    headless: process.env.QUIET_TEST_HEADED === "0",
    executablePath: process.env.QUIET_TEST_CHROME,
    credentials: fixture.credentials,
    onHandoff: async (request) => {
      handoffs.push(request.reason);
    },
  });
  const browser = service.capability("fixture-session");
  const account = task === "invoice-personal" ? "personal" : "work";
  const prompt =
    task === "support-ticket"
      ? `Use a temporary browser identity to submit a support ticket at ${fixture.origin}/ticket. Title it "Incorrect September amount". Read the submission guide and choose the appropriate category. In the message, say the September invoice amount looks wrong and include the guide's required reference. Return the ticket number.`
      : `Use my ${account} account to download the September invoice from ${fixture.origin}. Return the downloaded artifact.`;
  const run = await runGeminiJourney({
    key,
    browser,
    prompt,
    signal: AbortSignal.timeout(300_000),
  });
  const artifacts = run.trace.flatMap((step) => step.result.artifacts ?? []);
  const unique = [...new Map(artifacts.map((artifact) => [artifact.id, artifact])).values()];
  const evidence = await Promise.all(
    unique.map(async (artifact) => ({
      id: artifact.id,
      bytes: (await browser.readArtifact(artifact.id)).toString(),
    })),
  );
  const expected = `account,month,total\n${account}@example.test,September,42\n`;
  const verified =
    task === "support-ticket"
      ? fixture.submissions.length === 1 &&
        fixture.submissions.some(
          (item) =>
            item.title === "Incorrect September amount" &&
            item.category === "billing" &&
            item.message.includes("BILL-42") &&
            /September/i.test(item.message),
        )
      : evidence.some((artifact) => artifact.bytes === expected) &&
        fixture.events.some(
          (event) =>
            event.account === `${account}@example.test` &&
            event.action === "download" &&
            event.document === "September",
        );
  const result = {
    ...run,
    task,
    verified,
    handoffs,
    evidence,
    fixtureEvents: fixture.events,
    submissions: fixture.submissions,
  };
  const output =
    process.env.QUIET_BROWSER_EVAL_OUTPUT ?? `artifacts/browser-evaluation/${task}.json`;
  await mkdir(join(output, ".."), { recursive: true });
  await writeFile(output, JSON.stringify(result, null, 2) + "\n", { mode: 0o600 });
  console.log(
    JSON.stringify({
      task,
      verified,
      model: run.modelVersion,
      toolCalls: run.trace.length,
      usage: run.usage,
      milliseconds: run.milliseconds,
      output,
    }),
  );
  if (!verified) process.exitCode = 1;
  await browser.finish();
} finally {
  await service?.close();
  await fixture.close();
  await rm(directory, { recursive: true, force: true });
}
