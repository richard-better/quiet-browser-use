import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type Browser } from "patchright";
import { z } from "zod";
import { BrowserModule } from "./index";
import { testSessions } from "../testing/sessions";

/** A report address that answers with the file itself, as an export link does. */
const server = createServer((request, response) => {
  const url = new URL(request.url ?? "/", "http://site");
  if (url.pathname === "/report.csv") {
    response.setHeader("content-type", "text/csv");
    response.setHeader("content-disposition", 'attachment; filename="report.csv"');
    response.end("month,total\nSeptember,42\n");
    return;
  }
  response.setHeader("content-type", "text/html; charset=utf-8");
  response.end("<!doctype html><title>Reports</title><h1>Reports</h1>");
});
let browser: Browser;
let directory: string;
let origin = "";
before(async () => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = z.object({ port: z.number() }).parse(server.address());
  origin = `http://127.0.0.1:${port}`;
  browser = await chromium.launch({
    channel: "chromium",
    executablePath: process.env.QUIET_TEST_CHROME,
    headless: process.env.QUIET_TEST_HEADED !== "1",
  });
  directory = await mkdtemp(join(tmpdir(), "quiet-download-navigation-"));
});
after(async () => {
  await browser.close();
  await new Promise((resolve) => server.close(resolve));
  await rm(directory, { recursive: true, force: true });
});

test("navigating to an address that downloads a file saves it and succeeds", async () => {
  const browserModule = new BrowserModule({
    sessions: testSessions({ temporaryContext: () => browser.newContext() }),
    credentials: { list: async () => [], read: async () => Promise.reject(new Error("none")) },
    artifactDirectory: directory,
    onHandoff: async () => {},
  });
  const taskId = crypto.randomUUID();
  const capability = browserModule.bind(taskId, ["temporary"]);
  try {
    const opened = await capability.execute("browser_open", {
      url: origin + "/",
      identity: "temporary",
    });
    const tab = opened.tab!;
    const navigated = await capability.execute("browser_act", {
      tab,
      action: { type: "navigate", url: origin + "/report.csv" },
    });
    assert.equal(navigated.status, "succeeded", JSON.stringify(navigated));
    const report = navigated.artifacts?.find((artifact) => artifact.name === "report.csv");
    assert.ok(report, JSON.stringify(navigated));
    assert.equal(
      (await browserModule.readArtifact(taskId, report.id)).toString(),
      "month,total\nSeptember,42\n",
    );
    assert.match(navigated.message ?? "", /downloaded report\.csv/i);
    // The tab stays on the page it showed, and reads it.
    assert.equal(navigated.observation?.title, "Reports");

    // Opening the file's address in a tab of its own saves it the same way.
    const fresh = await capability.execute("browser_open", {
      url: origin + "/report.csv?again=1",
      identity: "temporary",
      newTab: true,
    });
    assert.equal(fresh.status, "succeeded", JSON.stringify(fresh));
    assert.equal(fresh.artifacts?.filter((artifact) => artifact.name === "report.csv").length, 2);
  } finally {
    await browserModule.close();
  }
});
