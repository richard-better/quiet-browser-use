/**
 * browser-use-pi's driver keeps a finished answer when the agent fails to close
 * (`evals/arms/browser-use-pi/settle.mjs`), and the runner reports that failure as a warning on
 * the run rather than as a crash.
 */
import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { settle } from "../../arms/browser-use-pi/settle.mjs";
import { runDriver } from "./child";

const SETTLE = new URL("../../arms/browser-use-pi/settle.mjs", import.meta.url).pathname;
const ENOTEMPTY = "ENOTEMPTY: directory not empty, rmdir '/tmp/browser-use-x/Default'";
const answered = { final: '{"answer":"DONE-910"}', status: "completed", steps: 3, error: null };

test("a failure to close leaves the answer, which was written before the close began", async () => {
  const events: string[] = [];
  const written: unknown[] = [];
  const result = await settle({
    create: async () => ({
      async close() {
        events.push("close");
        throw new Error(ENOTEMPTY);
      },
    }),
    run: async () => answered,
    write: async (outcome) => {
      events.push("write");
      written.push(outcome);
    },
  });
  expect(events).toEqual(["write", "close", "write"]);
  expect(written[0]).toEqual(answered);
  expect(result).toMatchObject({ ...answered, warnings: [expect.stringContaining(ENOTEMPTY)] });
  expect(written.at(-1)).toEqual(result);
});

test("a run that throws is a crash, and the agent is still closed", async () => {
  let closed = false;
  const result = await settle({
    create: async () => ({
      async close() {
        closed = true;
      },
    }),
    run: async () => {
      throw new Error("model stream ended");
    },
    write: async () => {},
  });
  expect(closed).toBe(true);
  expect(result).toMatchObject({ final: "", status: "crashed" });
  expect(String(result.error)).toContain("model stream ended");
});

test("the runner reports a driver's failure to close as a warning, not a failure", async () => {
  const directory = await mkdtemp(join(tmpdir(), "settle-test-"));
  try {
    const script = join(directory, "driver.mjs");
    await writeFile(
      script,
      `import { readFile, writeFile } from "node:fs/promises";
import { settle } from ${JSON.stringify(SETTLE)};
const config = JSON.parse(await readFile(process.argv[2], "utf8"));
await settle({
  create: async () => ({ close: async () => { throw new Error(${JSON.stringify(ENOTEMPTY)}); } }),
  run: async () => (${JSON.stringify(answered)}),
  write: (outcome) => writeFile(config.resultPath, JSON.stringify(outcome)),
});
`,
    );
    const result = await runDriver(
      {
        task: "Submit the form.",
        model: "gpt-6.1-sol",
        reasoningEffort: "medium",
        maxSteps: 5,
        timeoutMs: 30_000,
        endpoint: { responsesUrl: "", codexBaseUrl: "", token: "" },
        chromium: { executablePath: "", headless: true },
        directory,
        traceDirectory: directory,
        signal: new AbortController().signal,
      },
      { executable: "node", args: [script] },
      (status) => (status === "completed" ? undefined : "agent-crash"),
    );
    expect(result).toEqual({
      final: answered.final,
      status: "completed",
      steps: 3,
      warnings: [expect.stringContaining(ENOTEMPTY)],
    });
    expect(JSON.parse(await readFile(join(directory, "result.json"), "utf8")).final).toBe(
      answered.final,
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
