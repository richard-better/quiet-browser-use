import type { Frame } from "patchright";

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
