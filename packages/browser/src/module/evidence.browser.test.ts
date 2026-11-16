import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { ALL_FORMATS, BufferSource, Input } from "mediabunny";
import { z } from "zod";
import type { BrowserArtifact, BrowserResult } from "@quietlabs/browser-contract";
import type { EncodeFrame } from "./evidence/encoder";
import { encodeVideo } from "./evidence/encoder";
import type { EvidenceEncoder } from "./evidence/recorder";
import { browserModuleTests } from "../testing/module-tests";
import { signIn } from "../testing/sign-in";

const suite = browserModuleTests();
const { setup, tab, open } = suite;

const COOKIE_VALUE = "COOKIE-VALUE-4b1e7f";
const AUTH_TOKEN = "AUTH-TOKEN-9d8c2a";
const CARD_NUMBER = "4242 4242 4242 4242";
/** The ticking output paints several times a second, so the screencast has frames to keep. */
const TICKING_OUTPUT =
  `<output id="tick"></output>` +
  `<script>setInterval(() => { document.getElementById("tick").textContent = String(Date.now()); }, 200);</script>`;

/**
 * A page that sets a cookie and makes one request carrying an Authorization header, so the network
 * log has something to redact. The server's own Set-Cookie and Authorization values must never
 * reach the saved HAR.
 */
async function evidenceServer(): Promise<{ origin: string; close(): Promise<void> }> {
  const server: Server = createServer((request, response) => {
    if (request.url === "/api/echo") {
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ ok: true }));
      return;
    }
    response.setHeader("content-type", "text/html; charset=utf-8");
    if (request.url === "/form") {
      response.end(
        `<!doctype html><title>Card</title><label>Card number <input id="card" autofocus></label>` +
          TICKING_OUTPUT,
      );
      return;
    }
    response.setHeader("set-cookie", `session=${COOKIE_VALUE}; Path=/; HttpOnly`);
    response.end(
      `<!doctype html><title>Evidence</title><h1>Evidence page</h1><button>Save</button>` +
        TICKING_OUTPUT +
        `<script>fetch("/api/echo", { headers: { authorization: "Bearer ${AUTH_TOKEN}" } });</script>`,
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = z.object({ port: z.number() }).parse(server.address());
  return {
    origin: `http://127.0.0.1:${address.port}`,
    close: () =>
      new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      ),
  };
}

/** Records every frame set the recorder encodes, and encodes them for real. */
function spyEncoder() {
  const encoded: EncodeFrame[][] = [];
  const encode: EvidenceEncoder = async (page, frames, options) => {
    encoded.push(frames.slice());
    return encodeVideo(page, frames, options);
  };
  return { encode, encoded };
}

/** The recorder tags its video as a recording; the name only tells the codec's extension. */
const isRecording = (item: BrowserArtifact) => item.evidence === "recording";

async function artifactsOf(
  s: Awaited<ReturnType<typeof setup>>,
  taskId: string,
  result: BrowserResult,
) {
  const artifacts = result.artifacts ?? [];
  const video = artifacts.find(isRecording);
  const log = artifacts.find((item) => item.evidence === "network-log");
  return {
    video,
    log,
    async bytes(artifact: BrowserArtifact) {
      return await s.module.readArtifact(taskId, artifact.id);
    },
  };
}

test(
  "a failed step saves an MP4 and a redacted HAR of the tab's last minute",
  { timeout: 30_000 },
  async () => {
    const server = await evidenceServer();
    const spy = spyEncoder();
    const s = await setup({ humanInput: false, evidenceEncoder: spy.encode });
    const a = s.a;
    try {
      const opened = await a.execute("browser_open", {
        url: server.origin + "/evidence",
        identity: "temporary",
      });
      const id = tab(opened);
      await sleep(1500);
      const failed = await a.execute("browser_act", {
        tab: id,
        action: { type: "click", target: "stale-ref" },
      });
      assert.equal(failed.status, "failed");
      const saved = await artifactsOf(s, s.taskId, failed);
      assert.ok(saved.video, "the failed step keeps a video");
      assert.ok(saved.log, "the failed step keeps a HAR");
      assert.equal(saved.video.mediaType, "video/mp4");
      assert.equal(saved.log.mediaType, "application/json");

      const video = await saved.bytes(saved.video);
      const input = new Input({ formats: ALL_FORMATS, source: new BufferSource(video) });
      try {
        assert.ok((await input.computeDuration()) > 0, "the video has a duration");
      } finally {
        input.dispose();
      }

      const har = (await saved.bytes(saved.log)).toString("utf8");
      const parsed = z
        .object({
          log: z.object({ entries: z.array(z.object({ request: z.object({ url: z.string() }) })) }),
        })
        .parse(JSON.parse(har));
      assert.ok(
        parsed.log.entries.some((entry) => entry.request.url.endsWith("/api/echo")),
        "the page's own request is in the HAR",
      );
      assert.ok(!har.includes(COOKIE_VALUE), "the cookie value is not in the HAR");
      assert.ok(!har.includes(AUTH_TOKEN), "the Authorization value is not in the HAR");
      assert.equal(spy.encoded.length, 1);

      // The video was encoded in a headless browser of the recorder's own: its page is neither
      // one of the task's tabs nor a page of the browser the task works in.
      const listed = await a.execute("browser_tabs", {});
      assert.deepEqual(
        listed.tabs?.map((item) => item.id),
        [id],
      );
      const pages = suite.browser.contexts().flatMap((context) => context.pages());
      assert.ok(
        pages.every((page) => !page.url().includes("encoder.invalid")),
        pages.map((page) => page.url()).join(", "),
      );
      assert.equal(s.encoderBrowsers.length, 1);
      assert.equal(s.encoderBrowsers[0]!.isConnected(), true);
      await s.module.close();
      assert.equal(s.encoderBrowsers[0]!.isConnected(), false, "it closes with the recorder");
    } finally {
      await s.close();
      await server.close();
    }
  },
);

test("two failed steps within a minute save one bundle", { timeout: 30_000 }, async () => {
  const server = await evidenceServer();
  const spy = spyEncoder();
  const s = await setup({ humanInput: false, evidenceEncoder: spy.encode });
  try {
    const opened = await s.a.execute("browser_open", {
      url: server.origin + "/evidence",
      identity: "temporary",
    });
    const id = tab(opened);
    await sleep(1500);
    const first = await s.a.execute("browser_act", {
      tab: id,
      action: { type: "click", target: "stale-ref" },
    });
    assert.ok(first.artifacts?.some(isRecording));
    await sleep(1000);
    const second = await s.a.execute("browser_act", {
      tab: id,
      action: { type: "click", target: "stale-ref" },
    });
    assert.equal(second.status, "failed");
    assert.deepEqual(second.artifacts ?? [], [], "the second step adds no bundle");
    assert.equal(spy.encoded.length, 1);
  } finally {
    await s.close();
    await server.close();
  }
});

test(
  "a failure whose video cannot be encoded keeps the original result",
  { timeout: 30_000 },
  async () => {
    const server = await evidenceServer();
    const s = await setup({
      humanInput: false,
      evidenceEncoder: async () => {
        throw new Error("encoder unavailable");
      },
    });
    try {
      const opened = await s.a.execute("browser_open", {
        url: server.origin + "/evidence",
        identity: "temporary",
      });
      const id = tab(opened);
      await sleep(1500);
      const failed = await s.a.execute("browser_act", {
        tab: id,
        action: { type: "click", target: "stale-ref" },
      });
      assert.equal(failed.status, "failed");
      assert.equal(failed.artifacts, undefined);
      assert.equal(failed.tab, id);
    } finally {
      await s.close();
      await server.close();
    }
  },
);

test(
  "the owner's control leaves nothing from before or during it in the saved video",
  { timeout: 30_000 },
  async () => {
    const server = await evidenceServer();
    const spy = spyEncoder();
    const s = await setup({ humanInput: false, evidenceEncoder: spy.encode });
    const a = s.a;
    try {
      const opened = await a.execute("browser_open", {
        url: server.origin + "/evidence",
        identity: "temporary",
      });
      const id = tab(opened);
      await sleep(1200);
      await s.module.takeover(s.taskId, id, "Owner review");
      await sleep(1500);
      const resumeStarted = Date.now();
      await s.module.resume(s.taskId, id);
      await sleep(1500);
      const failed = await a.execute("browser_act", {
        tab: id,
        action: { type: "click", target: "stale-ref" },
      });
      assert.equal(failed.status, "failed");
      assert.equal(spy.encoded.length, 1, "the failed step encodes its window");
      const frames = spy.encoded[0]!;
      assert.ok(frames.length > 0);
      assert.ok(
        frames.every((frame) => frame.at >= resumeStarted),
        "no frame from before the owner took the tab reaches the video",
      );
    } finally {
      await s.close();
      await server.close();
    }
  },
);

test(
  "owner typing during a handoff keeps the tab unrecorded until the page is a new document",
  { timeout: 60_000 },
  async () => {
    const server = await evidenceServer();
    const spy = spyEncoder();
    const s = await setup({ humanInput: false, evidenceEncoder: spy.encode });
    const a = s.a;
    try {
      const opened = await a.execute("browser_open", {
        url: server.origin + "/form",
        identity: "temporary",
      });
      const id = tab(opened);
      // The temporary identity has its own context, so the page is found across the browser.
      const page = s.owner
        .browser()!
        .contexts()
        .flatMap((context) => context.pages())
        .find((candidate) => candidate.url().endsWith("/form"));
      assert.ok(page, "the form page is open");
      await sleep(1200);
      const handoff = await s.module.takeover(s.taskId, id, "Enter the card number");
      const frame = await s.module.liveFrame(s.taskId, id);
      await s.module.liveInput(s.taskId, id, handoff.generation, frame.id, {
        type: "type",
        text: CARD_NUMBER,
      });
      assert.equal(await page.inputValue("#card"), CARD_NUMBER, "the owner typed the card");
      await sleep(500);
      await s.module.resume(s.taskId, id);
      await sleep(1500);
      const failed = await a.execute("browser_act", {
        tab: id,
        action: { type: "click", target: "stale-ref" },
      });
      assert.equal(failed.status, "failed");
      assert.equal(spy.encoded.length, 0, "the typed card is on screen, so nothing is encoded");
      assert.ok(!failed.artifacts?.some(isRecording));

      await page.goto(server.origin + "/after");
      const navigated = Date.now();
      await sleep(1500);
      const later = await a.execute("browser_act", {
        tab: id,
        action: { type: "click", target: "stale-ref" },
      });
      assert.equal(later.status, "failed");
      assert.equal(spy.encoded.length, 1, "a new document lets the window record again");
      assert.ok(spy.encoded[0]!.length > 0);
      assert.ok(
        spy.encoded[0]!.every((frame) => frame.at >= navigated),
        "no frame from the form reaches the video",
      );
    } finally {
      await s.close();
      await server.close();
    }
  },
);

test(
  "credential entry withholds raw recording after sign-in navigation",
  { timeout: 60_000 },
  async () => {
    const spy = spyEncoder();
    const s = await setup({ humanInput: false, evidenceEncoder: spy.encode });
    const a = s.a;
    try {
      const opened = await open(a, "/");
      const id = tab(opened);
      const page = s.owner.pages()[0]!;
      let committed: number | undefined;
      page.on("framenavigated", (frame) => {
        if (frame === page.mainFrame() && frame.url().endsWith("/documents") && !committed)
          committed = Date.now();
      });
      await sleep(1200);
      const signedIn = await signIn(a, {
        tab: id,
        account: "work-account",
      });
      assert.equal(signedIn.signedInAs, "work-account");
      await sleep(1500);
      const failed = await a.execute("browser_act", {
        tab: id,
        action: { type: "click", target: "stale-ref" },
      });
      assert.equal(failed.status, "failed");
      assert.ok(committed !== undefined, "the sign-in navigated to the documents page");
      assert.equal(spy.encoded.length, 0, "a new document can still echo known credentials");
      assert.equal(failed.artifacts?.some(isRecording) ?? false, false);
    } finally {
      await s.close();
    }
  },
);

test(
  "a handoff returns the window it froze before the owner took the tab",
  { timeout: 30_000 },
  async () => {
    const server = await evidenceServer();
    const spy = spyEncoder();
    const s = await setup({ humanInput: false, evidenceEncoder: spy.encode });
    try {
      const opened = await s.a.execute("browser_open", {
        url: server.origin + "/evidence",
        identity: "temporary",
      });
      const id = tab(opened);
      await sleep(1500);
      const observed = await s.a.execute("browser_observe", { tab: id });
      assert.equal(observed.status, "succeeded");
      const handoff = await s.a.execute("browser_handoff", {
        tab: id,
        reason: "Review the evidence page",
      });
      assert.equal(handoff.status, "needs_owner");
      assert.ok(
        handoff.artifacts?.some(isRecording),
        "the handoff keeps the window the agent recorded",
      );
      assert.equal(spy.encoded.length, 1);
      assert.ok(spy.encoded[0]!.length > 0);
    } finally {
      await s.close();
      await server.close();
    }
  },
);

test("discarding a task waits for the failure evidence it is saving, which it stops", async () => {
  const server = await evidenceServer();
  const encoding = Promise.withResolvers<void>();
  let running = false;
  // Encodes until it is aborted, as a long recording does.
  const encode: EvidenceEncoder = async (_page, _frames, options) => {
    running = true;
    encoding.resolve();
    try {
      return await new Promise<never>((_resolve, reject) => {
        options?.signal?.addEventListener("abort", () => reject(options.signal?.reason), {
          once: true,
        });
      });
    } finally {
      running = false;
    }
  };
  const s = await setup({ humanInput: false, evidenceEncoder: encode });
  try {
    const opened = await s.a.execute("browser_open", {
      url: server.origin + "/evidence",
      identity: "temporary",
    });
    const id = tab(opened);
    await sleep(1500);
    const failing = s.a.execute("browser_act", {
      tab: id,
      action: { type: "click", target: "stale-ref" },
    });
    await encoding.promise;
    await s.module.dispose(s.taskId);
    // A discard reply says nothing of the run still runs, its evidence save included.
    assert.equal(running, false);
    assert.equal((await failing).status, "failed");
  } finally {
    await s.close();
    await server.close();
  }
});
