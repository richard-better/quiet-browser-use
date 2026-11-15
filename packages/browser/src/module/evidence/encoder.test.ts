import assert from "node:assert/strict";
import { test } from "node:test";
import type { Page } from "patchright";
import { encodeVideo } from "./encoder";

/** How the stand-in answers page.evaluate: the script is ignored, its argument tells the calls apart. */
type Evaluate = (script: () => void, argument?: EncodeInput) => Promise<void>;
/** The batch argument encodeVideo sends; start and cleanup send none. */
type EncodeInput = { frames: { data: string; at: number }[]; firstAt: number; bitrate: number };

/** A page whose evaluate calls are answered by the test; encodeVideo calls nothing else on it. */
function pageWith(evaluate: Evaluate): Page {
  // SAFETY: encodeVideo reads only page.evaluate, so the stand-in provides nothing else.
  // oxlint-disable-next-line anti-slop/no-chained-type-assertions -- an evaluate-only stand-in.
  return { evaluate } as unknown as Page;
}

const frames = [{ data: Buffer.from("jpeg"), at: 0 }];
const never = () => new Promise<never>(() => {});

/** Rejects when the work has not settled in `ms`, so a hang fails the test instead of ending it. */
function within<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("still pending")), ms);
  });
  return Promise.race([work, expired]).finally(() => clearTimeout(timer));
}

test("encodeVideo gives up when the page never starts its encoder", async () => {
  const page = pageWith(never);
  await assert.rejects(within(encodeVideo(page, frames, { timeoutMs: 20 }), 1_000), /timed out/u);
});

test("encodeVideo does not wait forever for the page's cleanup", async () => {
  // start (no argument) resolves, the batch fails, and cleanup (no argument) hangs.
  let calls = 0;
  const page = pageWith(async (_script, argument) => {
    if (argument !== undefined) throw new Error("encoder failed");
    calls++;
    if (calls > 1) await never();
  });
  await assert.rejects(
    within(encodeVideo(page, frames, { timeoutMs: 1_000, cleanupTimeoutMs: 50 }), 1_000),
    /encoder failed/u,
  );
});
