import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { chromium, type Browser } from "patchright";
import { BrowserModule, noCredentials } from "@quietlabs/browser";
import {
  browserToolkit,
  realtimeDecision,
  reactToFrames,
  realtimePage,
  type BrowserAgentModel,
} from "@quietlabs/browser-actions/agent";
import { startPaidRun, SpendMeter, meteredModel } from "./spend-guard";
import { startProxy } from "./proxy/proxy";
import { parseCodexOAuth, readOwnerCodexOAuth } from "./owner-codex";
import { CODEX_BASE_URL } from "./codex/protocol";
import { quietAgentModel } from "./arms/agent-model";
import { connectRealtime } from "./codex/realtime-socket";
const fast = process.argv.includes("--text-socket");
const combined = process.argv.includes("--compare-combined");
const compareTransport = combined || process.argv.includes("--compare-transport");
const compare = compareTransport || process.argv.includes("--compare-input");
const pairs = combined ? 20 : 12;
if (fast && compare) throw Error("Choose either --text-socket or a comparison");
if ((fast || compare) && !process.argv.includes("--live"))
  throw Error("Model experiments require --live");
let useSocket = false;
const stages: Partial<Record<"sent" | "headers", number>> = {};
const model = "gpt-6.1-terra";
const directory = join(".quiet", "realtime", crypto.randomUUID());
const names = ["Maple", "Cedar", "Ash", "Oak", "Birch", "Pine"];
async function trial(browser: Browser, index: number, image: boolean, access?: BrowserAgentModel) {
  const reveal = index % 2 === 1;
  const target = names[index % names.length]!;
  const task = "Click " + target;
  const context = await browser.newContext({
    viewport: { width: 640, height: 360 },
    serviceWorkers: "block",
  });
  const url = "https://reaction.test/";
  const body = `<!doctype html><style>button{margin:10px;font-size:26px}</style>
 ${names.map((n, i) => `<button style="order:${(i + index) % names.length}" ${reveal && n === target ? "hidden" : ""}>${n}</button>`).join("")}
 <script>document.body.style.display="flex";document.body.style.flexWrap="wrap";
 document.onclick=e=>{document.body.dataset.hit=e.target.textContent; document.body.dataset.ms=performance.now()-Number(document.body.dataset.start)}</script>`;
  await context.route("**/*", (route) =>
    route.request().url() === url
      ? route.fulfill({ contentType: "text/html", body })
      : route.abort(),
  );
  const mod = new BrowserModule({
    sessions: {
      async acquire() {
        return context;
      },
      async release() {},
    },
    credentials: noCredentials,
    humanInput: false,
    artifactDirectory: directory,
    async onHandoff() {
      throw Error("Unexpected handoff");
    },
  });
  const signal = AbortSignal.timeout(20000);
  try {
    const kit = browserToolkit({
      browser: mod.bind(crypto.randomUUID(), ["temporary"]),
      toolMode: "mixed",
      access: "public",
      task,
      start: { url },
      checks: {
        model: "local/fixture",
        async commit() {
          return 0;
        },
        async finish() {
          throw Error("Unexpected report");
        },
      },
    });
    kit.startRun();
    await kit.opening(signal);
    const page = context.pages().find((p) => p.url() === url)!;
    const cdp = await context.newCDPSession(page);
    const first = Promise.withResolvers<void>();
    let frame = "",
      offer: ((frame: string) => void) | undefined;
    cdp.on("Page.screencastFrame", ({ sessionId, data }) => {
      void cdp.send("Page.screencastFrameAck", { sessionId }).catch(() => {});
      frame = data;
      first.resolve();
      offer?.(data);
    });
    await cdp.send("Page.startScreencast", { format: "jpeg", quality: 75 });
    await Promise.race([
      first.promise,
      new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason))),
    ]);
    const tools = realtimePage(kit);
    const start = () =>
      page.evaluate(() => {
        const hidden = document.querySelector("button[hidden]");
        if (hidden) hidden.removeAttribute("hidden");
        document.body.dataset.start = String(performance.now());
      });
    if (!reveal) await start();
    let calls = 0,
      requested = 0,
      firstDeltaMs = 0,
      commandMs = 0;
    await reactToFrames({
      signal,
      maxRequests: 4,
      subscribe(fn) {
        offer = fn;
        fn(frame);
        return () => {
          offer = undefined;
        };
      },
      onWait() {
        if (reveal && calls === 1) return start();
      },
      click(ref, signal) {
        commandMs = performance.now() - requested;
        return tools.click(ref, signal);
      },
      async *decide(jpeg, signal) {
        calls++;
        const refs = await tools.read(signal);
        requested = performance.now();
        firstDeltaMs = 0;
        if (!access) {
          const ref = refs
            .split("\n")
            .find((l) => l.includes(target))
            ?.match(/\[ref=([^\]]+)\]/)?.[1];
          yield ref ? "click " + ref + ";" : "wait;";
          return;
        }
        for await (const delta of realtimeDecision(
          access,
          task,
          refs,
          image ? jpeg : undefined,
          signal,
        )) {
          if (delta && !firstDeltaMs) firstDeltaMs = performance.now() - requested;
          yield delta;
        }
      },
    });
    const result = await page.evaluate(() => ({ ...document.body.dataset }));
    if (result.hit !== target || !Number.isFinite(Number(result.ms)))
      throw Error("Wrong click " + JSON.stringify(result));
    console.log(
      JSON.stringify({
        index,
        image,
        transport: useSocket ? "ws" : "http",
        ...Object.fromEntries(
          Object.entries(stages).map(([stage, time]) => [stage + "Ms", time - requested]),
        ),
        mode: access ? "terra" : "scripted",
        trigger: reveal ? "reveal" : "instruction",
        calls,
        ...(access ? { firstDeltaMs, commandMs } : {}),
        ms: Number(result.ms),
      }),
    );
  } finally {
    await mod.close();
    await context.close();
  }
}

async function run(access?: BrowserAgentModel) {
  const browser = await chromium.launch({
    channel: "chromium",
    headless: true,
    args: [
      "--use-mock-keychain",
      "--disable-background-networking",
      "--host-resolver-rules=MAP * ~NOTFOUND",
    ],
  });
  try {
    for (let i = 0; i < (compare ? pairs : 6); i++) {
      const baselineFirst = i % 4 < 2;
      for (const baseline of compare ? [baselineFirst, !baselineFirst] : [true]) {
        useSocket = fast || (compareTransport && !baseline);
        await trial(browser, i, !fast && (baseline || (compareTransport && !combined)), access);
      }
    }
  } finally {
    await browser.close();
  }
}
await mkdir(directory, { recursive: true, mode: 0o700 });
if (process.argv.includes("--live")) {
  let summary = () => "No calls";
  const paid = startPaidRun({
    name: "Local click reaction",
    plan: [
      {
        model: meteredModel(model, "priority"),
        calls: compare ? pairs * 8 : 24,
        inputTokens: 1300,
        outputTokens: 20,
      },
    ],
    managed: { install: () => () => {}, summary: () => summary() },
  });
  const meter = new SpendMeter(paid.cap);
  summary = () => meter.summary();
  const credential = parseCodexOAuth(process.env.CODEX_OAUTH || (await readOwnerCodexOAuth()));
  const promptCacheKey = crypto.randomUUID();
  const socket =
    fast || compareTransport ? await connectRealtime(credential, promptCacheKey) : undefined;
  const proxy = await startProxy({
    upstream: CODEX_BASE_URL,
    onResponseStage(stage) {
      if (stage === "sent") delete stages.headers;
      if (!useSocket || stage === "sent") stages[stage] = performance.now();
    },
    credential,
    model,
    meter,
    ledgerPath: join(directory, "ledger.jsonl"),
  });
  const scope = proxy.open(
    { run: "reaction", arm: "quiet-agent", scenario: "reaction", repetition: 1 },
    directory,
    {
      serviceTier: "priority",
      async agentSocket(body, signal) {
        return useSocket ? socket!.request(body, signal) : undefined;
      },
    },
  );
  try {
    const access = quietAgentModel({
      apiUrl: scope.responsesUrl,
      token: scope.token,
      model,
      reasoningEffort: "off",
      serviceTier: "priority",
      promptCacheKey,
    });
    await run({
      ...access,
      streamFn: (model, context, options) =>
        access.streamFn(model, context, {
          ...options,
          onPayload: (params) => ({ ...(params as object), reasoning: { effort: "none" } }),
        }),
    });
  } finally {
    socket?.close();
    scope.close();
    await proxy.stop();
    paid.close();
  }
} else await run();
