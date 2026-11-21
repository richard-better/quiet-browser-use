/**
 * Replays a recorded Quiet run through this checkout's tool loop, with no model and no browser:
 * each model request is answered with the reply the proxy recorded for it, and each browser call
 * with the result the run's trace recorded. What the loop sends is therefore what this checkout
 * would have sent on the same trajectory, so a change to the loop or to what the tools return can
 * be measured on real runs, free. At the revision that recorded the run, the replay's requests are
 * the recorded ones byte for byte. A screenshot recorded in another format than this checkout's
 * capture uses is re-encoded the way the capture encodes it, by Chromium (`reencode`).
 *
 *   mise run bench:replay -- .quiet/evaluations/benchmark/<batch> [...]
 */
import { readdir, readFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { chromium, type Browser, type Page } from "patchright";
import { z } from "zod";
import {
  resolveBrowserModelCall,
  type BrowserInput,
  type BrowserResult,
} from "@quietlabs/browser-contract";
import type { JourneyTrace } from "./journey/prompt";
import { SCREENSHOT_QUALITY } from "../../packages/browser/src/module/observation/visual";
import { runToolJourney } from "./journey/tool-journey";
import { quietModel } from "./arms/quiet";
import { dialectOf } from "./chat/protocol";
import { ResponseStream, responsesRequest, SseSplitter, toCodexRequest } from "./codex/protocol";
import type { LedgerEntry } from "./proxy/proxy";

/** One request the replayed loop sent. */
export type ReplayedRequest = {
  /** The body's size as the proxy's ledger counts it (`requestBytes`). */
  bytes: number;
  /** The body as the proxy forwards it to the Codex backend. */
  upstream: ReturnType<typeof toCodexRequest>;
};

/** Results a loop refused without reaching the browser; the replayed loop refuses them again. */
const NOT_DISPATCHED = [
  /^Batch stopped after changed or uncertain state/u,
  /^Invalid browser tool/u,
];

const dispatched = (step: JourneyTrace) =>
  !NOT_DISPATCHED.some((pattern) => pattern.test(step.result.message ?? ""));

/** The recorded model exchanges of a run, in the order they were made. */
async function exchanges(run: string) {
  const directory = join(run, "model");
  const numbers = [
    ...new Set(
      (await readdir(directory))
        .map((name) => /^(\d+)-request\.json$/u.exec(name)?.[1])
        .filter((number) => number !== undefined)
        .map(Number),
    ),
  ].toSorted((a, b) => a - b);
  return Promise.all(
    numbers.map(async (number) => {
      const sse = await readFile(join(directory, `${number}-response.sse`)).catch(() => undefined);
      if (!sse) return { number, completed: undefined };
      const stream = new ResponseStream();
      const splitter = new SseSplitter();
      for (const data of [...splitter.push(sse), ...splitter.end()]) stream.accept(data);
      try {
        return { number, completed: stream.completed() };
      } catch {
        return { number, completed: undefined };
      }
    }),
  );
}

const userText = z
  .object({
    input: z
      .array(z.unknown())
      .nonempty()
      .transform(([first]) => first)
      .pipe(
        z.object({
          role: z.literal("user"),
          content: z.union([
            z.string(),
            z
              .array(z.object({ text: z.string() }).loose())
              .transform((parts) => parts.map((part) => part.text).join("\n")),
          ]),
        }),
      ),
  })
  .transform((body) => body.input.content);

type Screenshot = NonNullable<NonNullable<BrowserResult["observation"]>["screenshot"]>;

/**
 * Re-encodes recorded screenshots as this checkout's capture encodes them (`captureVisual`):
 * Chromium's JPEG at `SCREENSHOT_QUALITY` of the same pixels. Close the browser when done.
 */
export async function screenshotEncoder() {
  let browser: Browser | undefined;
  let page: Page | undefined;
  const done = new Map<string, string>();
  return {
    async encode(screenshot: Screenshot): Promise<Screenshot> {
      if (screenshot.mimeType === "image/jpeg" || !screenshot.data) return screenshot;
      let data = done.get(screenshot.data);
      if (data === undefined) {
        browser ??= await chromium.launch({ headless: true });
        page ??= await browser.newPage();
        await page.setViewportSize({ width: screenshot.width, height: screenshot.height });
        await page.setContent(
          `<body style="margin:0"><img src="data:${screenshot.mimeType};base64,${screenshot.data}"></body>`,
        );
        await page.locator("img").evaluate((image: HTMLImageElement) => image.decode());
        data = (await page.screenshot({ type: "jpeg", quality: SCREENSHOT_QUALITY })).toString(
          "base64",
        );
        done.set(screenshot.data, data);
      }
      return { ...screenshot, mimeType: "image/jpeg", data };
    },
    async close() {
      await browser?.close();
    },
  };
}

/** Replays one recorded Quiet run (a batch's `runs/<run>` directory). */
export async function replayQuietRun(
  run: string,
  encoder?: Awaited<ReturnType<typeof screenshotEncoder>>,
): Promise<ReplayedRequest[]> {
  const recorded = await exchanges(run);
  const first = recorded[0];
  if (!first) return [];
  const firstRequest = JSON.parse(
    await readFile(join(run, "model", `${first.number}-request.json`), "utf8"),
  ) as { prompt_cache_key?: string };
  const prompt = userText.parse(firstRequest);
  const steps = (await readFile(join(run, "quiet-trace.jsonl"), "utf8"))
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as JourneyTrace)
    .filter(dispatched);
  const requests: ReplayedRequest[] = [];
  const fetch = async (_url: string | URL | Request, init?: RequestInit) => {
    const text = String(init?.body ?? "");
    requests.push({
      bytes: Buffer.byteLength(text),
      upstream: toCodexRequest(responsesRequest.parse(JSON.parse(text))),
    });
    const completed = recorded[requests.length - 1]?.completed;
    if (completed === undefined)
      return new Response(JSON.stringify({ error: { message: "No recorded reply." } }), {
        status: 502,
        headers: { "content-type": "application/json" },
      });
    return new Response(JSON.stringify(completed), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  let next = 0;
  const browser = {
    identities: async () => ["temporary"] as const,
    async execute(name: string, input: BrowserInput): Promise<BrowserResult> {
      const step = steps[next++];
      if (!step || resolveBrowserModelCall(step.tool, step.input).name !== name)
        throw new Error(
          `The replay left the recorded run at browser call ${next}: ${name} ${JSON.stringify(input)}.`,
        );
      const screenshot = step.result.observation?.screenshot;
      if (!encoder || !screenshot) return step.result;
      return {
        ...step.result,
        observation: { ...step.result.observation!, screenshot: await encoder.encode(screenshot) },
      };
    },
  };
  const manifest = JSON.parse(
    await readFile(join(run, "..", "..", "manifest.json"), "utf8").catch(() => "{}"),
  ) as { model?: string; effort?: string };
  if (manifest.model && dialectOf(manifest.model) !== "responses")
    throw new Error(
      `${run} ran ${manifest.model} over Chat Completions; replay reads Responses recordings only.`,
    );
  await runToolJourney({
    model: quietModel({
      apiUrl: "http://replay.invalid/v1",
      token: "replay",
      model: manifest.model ?? "gpt-6.1-sol",
      reasoningEffort: manifest.effort ?? "medium",
      promptCacheKey: firstRequest.prompt_cache_key ?? basename(run),
      fetch: fetch as typeof globalThis.fetch,
    }),
    modelId: manifest.model ?? "gpt-6.1-sol",
    prompt,
    browser,
    maxTurns: recorded.length,
  });
  return requests.slice(0, recorded.length);
}

/** An item's weight in a request, with each image counted as about 1,000 tokens of text. */
function weight(item: unknown) {
  return JSON.stringify(item).replace(
    /data:image\/[a-z]+;base64,[A-Za-z0-9+/=]+/gu,
    "x".repeat(4_000),
  ).length;
}

/**
 * How much of each request repeats the previous one from its start, as share of the requests'
 * weight: what a prompt cache can serve, if every request reaches the same cache.
 */
export function cacheablePrefix(requests: readonly ReplayedRequest[]) {
  let total = 0;
  let cacheable = 0;
  let previous: unknown[] | undefined;
  for (const { upstream } of requests) {
    const { input, instructions, tools } = upstream as {
      input: unknown[];
      instructions: string;
      tools?: unknown;
    };
    const items = [instructions, tools ?? null, ...input];
    const weights = items.map(weight);
    total += weights.reduce((sum, value) => sum + value, 0);
    if (previous) {
      let same = 0;
      while (
        same < Math.min(previous.length, items.length) &&
        JSON.stringify(previous[same]) === JSON.stringify(items[same])
      )
        same += 1;
      cacheable += weights.slice(0, same).reduce((sum, value) => sum + value, 0);
    }
    previous = items;
  }
  return { total, cacheable };
}

const share = ({ total, cacheable }: { total: number; cacheable: number }) =>
  `${total ? ((100 * cacheable) / total).toFixed(0) : 0}%`;

const quantile = (values: readonly number[], q: number) => {
  const sorted = values.toSorted((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] ?? 0;
};

const kb = (bytes: number) => `${(bytes / 1000).toFixed(1)} KB`;

async function main(batches: string[]) {
  if (!batches.length) {
    console.error("Usage: mise run bench:replay -- <batch directory>...");
    process.exit(2);
  }
  const all: number[] = [];
  const recordedAll: number[] = [];
  const weights = { total: 0, cacheable: 0 };
  const encoder = await screenshotEncoder();
  console.log("| Run | Requests | Recorded bytes | Replayed bytes | Largest | Cacheable |");
  console.log("| --- | ---: | ---: | ---: | ---: | ---: |");
  try {
    for (const batch of batches) {
      const ledger = (await readFile(join(batch, "ledger.jsonl"), "utf8"))
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as LedgerEntry);
      const runs = (await readdir(join(batch, "runs"))).filter((name) =>
        /-quiet-r\d+$/u.test(name),
      );
      for (const name of runs.toSorted()) {
        const run = join(batch, "runs", name);
        const requests = await replayQuietRun(run, encoder);
        const recorded = ledger.filter((entry) => entry.run === name).map((e) => e.requestBytes);
        const bytes = requests.map((request) => request.bytes);
        all.push(...bytes);
        recordedAll.push(...recorded);
        const prefix = cacheablePrefix(requests);
        weights.total += prefix.total;
        weights.cacheable += prefix.cacheable;
        const sum = (values: number[]) => values.reduce((total, value) => total + value, 0);
        console.log(
          `| ${basename(run)} | ${requests.length}/${recorded.length} | ${kb(sum(recorded))} | ${kb(sum(bytes))} | ${kb(Math.max(0, ...bytes))} | ${share(prefix)} |`,
        );
      }
    }
  } finally {
    await encoder.close();
  }
  console.log(
    `\nRecorded: ${recordedAll.length} requests, median ${kb(quantile(recordedAll, 0.5))}, p90 ${kb(quantile(recordedAll, 0.9))}, max ${kb(Math.max(0, ...recordedAll))}.`,
  );
  console.log(
    `Replayed: ${all.length} requests, median ${kb(quantile(all, 0.5))}, p90 ${kb(quantile(all, 0.9))}, max ${kb(Math.max(0, ...all))}; cacheable prefix ${share(weights)}.`,
  );
}

if (import.meta.main) await main(process.argv.slice(2));
