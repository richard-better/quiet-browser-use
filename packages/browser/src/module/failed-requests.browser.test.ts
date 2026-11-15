import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { renderActResult } from "@quietlabs/browser-actions";
import { chromium, type Browser } from "patchright";
import { z } from "zod";
import { BrowserModule } from "./index";
import { testSessions } from "../testing/sessions";

/** A site whose shell loads while its backend fails, as EasyCarRelo's did behind nginx. */
let healthy = false;
const server = createServer((request, response) => {
  const url = new URL(request.url ?? "/", "http://site");
  if (url.pathname.startsWith("/v1/")) {
    if (url.pathname === "/v1/missing") response.statusCode = 404;
    else if (url.pathname === "/v1/listing" && !healthy) response.statusCode = 502;
    response.end("{}");
    return;
  }
  response.setHeader("content-type", "text/html; charset=utf-8");
  if (url.pathname === "/calm") {
    response.end("<!doctype html><h1>Calm</h1>");
    return;
  }
  response.end(`<!doctype html><title>Listings</title><h1>Popular Relocations</h1>
    <button onclick="fetch('/v1/listing')">Retry</button><script>
    for (const path of ["/v1/listing?token=hunter2", "/v1/missing", "/v1/ok"]) fetch(path);
  </script>`);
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
  directory = await mkdtemp(join(tmpdir(), "quiet-failed-requests-"));
});
after(async () => {
  await browser.close();
  await new Promise((resolve) => server.close(resolve));
  await rm(directory, { recursive: true, force: true });
});

test("an observation names the backend failure behind a blank page until it stops failing", async () => {
  healthy = false;
  const browserModule = new BrowserModule({
    sessions: testSessions({ temporaryContext: () => browser.newContext() }),
    credentials: { list: async () => [], read: async () => Promise.reject(new Error("none")) },
    artifactDirectory: directory,
    onHandoff: async () => {},
  });
  const capability = browserModule.bind(crypto.randomUUID(), ["temporary"]);
  try {
    const opened = await capability.execute("browser_open", {
      url: origin + "/",
      identity: "temporary",
    });
    const tab = opened.tab!;
    const observed = await capability.execute("browser_observe", { tab, full: true });
    assert.deepEqual(observed.observation!.failedRequests, [`GET ${origin}/v1/listing: HTTP 502`]);

    const observe = () => capability.execute("browser_observe", { tab, full: true });
    const navigate = async (path: string) => {
      await capability.execute("browser_act", {
        tab,
        action: { type: "navigate", url: origin + path },
      });
      return await observe();
    };
    const calm = await navigate("/calm");
    assert.equal(calm.observation!.failedRequests, undefined);

    const back = await navigate("/");
    assert.equal(back.observation!.failedRequests!.length, 1);

    healthy = true;
    const retry = back.observation!.elements.find((element) => element.name === "Retry")!;
    await capability.execute("browser_act", {
      tab,
      action: { type: "click", target: retry.ref },
    });
    assert.equal((await observe()).observation!.failedRequests, undefined);
  } finally {
    await browserModule.close();
  }
});

test("the model reads the failed requests above the page", () => {
  const text = renderActResult({
    ok: true,
    snapshot: {
      url: "https://site.example/",
      title: "Listings",
      tabs: [],
      text: "- heading",
      full: "- heading",
      failedRequests: ["GET https://api.site.example/v1/listing: HTTP 502"],
    },
  });
  assert.ok(
    text.indexOf("GET https://api.site.example/v1/listing: HTTP 502") < text.indexOf("- heading"),
  );
  assert.match(text, /missing content may not mean it is empty/);
});
