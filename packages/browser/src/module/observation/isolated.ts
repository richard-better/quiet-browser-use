import type { Frame, Page } from "patchright";

/**
 * Runs `script(input)` in `frame`'s isolated world, where Playwright keeps each element's snapshot
 * ref (`_ariaRef`); the main world cannot see them. One call walks the whole frame, which
 * Playwright's locators did not: `locator("*")` did not answer in 30 seconds on Public Storage's
 * 19,000-element page (live comparison 2026-11-22T12-43-35.908Z), and `locator("img")` took up to
 * 6 seconds on Samsung's TV listing. Sent as source, since esbuild's keepNames wraps named
 * functions in `__name`, which the page does not define; `input` is sent as JSON.
 */
export function evaluateIsolated<Input>(
  frame: Frame,
  script: (input: Input) => unknown,
  input: Input,
): Promise<unknown> {
  const program = `(() => { const __name = (f) => f; return (${script})(${JSON.stringify(input) ?? "undefined"}); })()`;
  return frame.evaluate(program, undefined, undefined, true);
}

/** One queue per frame and snapshot. Only synchronous, read-only annotation scripts belong here. */
export function snapshotReads(page: Page) {
  const main = frameReads(page.mainFrame());
  return {
    main,
    frames: page.frames().map((frame) => (frame === page.mainFrame() ? main : frameReads(frame))),
  };
}
export type SnapshotReads = ReturnType<typeof snapshotReads>;

function frameReads(frame: Frame) {
  const scripts: string[] = [];
  let pending: Promise<unknown[]> | undefined;
  async function flush(): Promise<unknown[]> {
    pending = undefined;
    // A throwing reader must not discard the other annotations in this frame.
    const program = `(() => { const __name = (f) => f; return [${scripts.splice(0).join(",")}].map(read => { try { return read(); } catch { return null; } }); })()`;
    const values: unknown = await frame.evaluate(program, undefined, undefined, true);
    if (!Array.isArray(values)) throw new Error("Invalid snapshot annotations");
    return values;
  }
  return async <Input>(script: (input: Input) => unknown, input: Input): Promise<unknown> => {
    const index = scripts.push(`() => (${script})(${JSON.stringify(input) ?? "undefined"})`) - 1;
    pending ??= Promise.resolve().then(flush);
    return (await pending)[index];
  };
}
