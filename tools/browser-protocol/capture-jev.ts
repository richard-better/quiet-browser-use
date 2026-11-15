/** One fixed public Jev choice response for validating offline protocol fixtures. */
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { askJev } from "@quietlabs/browser-actions/evals/fast-loop";
import { startPaidRun } from "@quietlabs/development-support/spend-guard";

const run = startPaidRun({
  name: "One public Jev protocol capture",
  plan: [{ model: "jev", calls: 1, inputTokens: 8_000, outputTokens: 500 }],
});
const meteredFetch = globalThis.fetch;
const endpoint = "https://api.typesafe.ai/v1/systemone";
let directory: string | undefined;

try {
  const apiKey = process.env.TYPESAFE_API_KEY;
  if (!apiKey) throw new Error("Missing configured TypeSafe key.");
  directory = join(".quiet", "audit-protocol-captures", `jev-${randomUUID()}`);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const output = directory;
  let dispatched = false;
  const failedCapture = (phase: string) =>
    writeFile(
      join(output, "failure.json"),
      JSON.stringify({ capturedAt: new Date().toISOString(), phase, validFixture: false }) + "\n",
      { mode: 0o600, flag: "wx" },
    );

  const captureFetch = async (
    input: Parameters<typeof meteredFetch>[0],
    init?: Parameters<typeof meteredFetch>[1],
  ) => {
    if (dispatched || String(input) !== endpoint || init?.method !== "POST") {
      await failedCapture("request-refused");
      throw new Error("Capture dispatch refused.");
    }
    dispatched = true;
    let response: Response;
    try {
      response = await meteredFetch(input, { ...init, redirect: "error" });
    } catch {
      await failedCapture("transport-failed");
      throw new Error("Capture transport failed.");
    }
    let responseText: string;
    try {
      responseText = await response.clone().text();
    } catch {
      await failedCapture("response-read-failed");
      throw new Error("Capture response could not be read.");
    }
    await writeFile(
      join(output, "response.json"),
      JSON.stringify(
        {
          capturedAt: new Date().toISOString(),
          endpoint,
          method: "POST",
          requestText: String(init.body),
          status: response.status,
          contentType: response.headers.get("content-type"),
          responseText,
        },
        null,
        2,
      ) + "\n",
      { mode: 0o600, flag: "wx" },
    );
    return response;
  };
  globalThis.fetch = Object.assign(captureFetch, {
    preconnect: () => {
      throw new Error("Capture preconnect refused.");
    },
  });

  await askJev({
    apiKey,
    goal: "Open Help",
    page: {
      url: "https://example.com/",
      title: "Public protocol fixture",
      text: '- button "Help" [ref=e1]',
    },
    history: [],
    signal: run.signal,
  });
  console.log(`Saved private Jev protocol capture: ${join(output, "response.json")}`);
} catch {
  console.error(
    `Jev protocol capture failed.${directory ? ` Private evidence: ${directory}` : ""}`,
  );
  process.exitCode = 1;
} finally {
  globalThis.fetch = meteredFetch;
  try {
    run.close();
  } catch {
    console.error("Jev protocol capture accounting failed.");
    process.exitCode = 1;
  }
}
