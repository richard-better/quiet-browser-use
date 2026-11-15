import * as bun from "bun:test";

export * from "bun:test";

/** How long hooks wait for a timed-out test before they run anyway, so a hung test still ends. */
const SETTLE_LIMIT_MS = 30_000;
const HOOK_BUDGET_MS = 30_000;

type Body = (...args: never[]) => void | Promise<void>;
type Options = number | bun.TestOptions;
type Runner = (label: string, first?: Body | Options, second?: Body | Options) => void;

/**
 * `test`, `it`, `afterEach` and `afterAll` whose hooks wait for the test's own work.
 *
 * When a test times out, Bun runs its hooks and the next test at once while the test's body goes on,
 * so a hook that deletes a directory does so under a live database or process. These hooks first
 * wait for the body to end, up to `limitMs`. Timing out still fails the test. Only a file's own
 * hooks wait, so a file imports all of its tests and hooks from this module. A test taking a `done`
 * callback is not supported.
 */
export function settledTests(limitMs = SETTLE_LIMIT_MS) {
  let unsettled: Promise<void> | undefined;

  function tracked(body: Body): Body {
    return (...args) => {
      const result = body(...args);
      if (!(result instanceof Promise)) return result;
      const settled: Promise<void> = result.then(clear, clear);
      function clear() {
        if (unsettled === settled) unsettled = undefined;
      }
      unsettled = settled;
      return result;
    };
  }

  function runner<T extends ReadonlyArray<unknown>>(base: bun.Test<T>) {
    // SAFETY: every runner of Bun's, modified or not, takes a label, a body and options in either order.
    // oxlint-disable-next-line anti-slop/no-chained-type-assertions -- Bun's overloads hide this shape.
    const call = base as unknown as Runner;
    const wrapped: Runner = (label, first, second) => {
      if (first instanceof Function) return call(label, tracked(first), second);
      if (second instanceof Function) return call(label, first, tracked(second));
      return call(label, first, second);
    };
    // SAFETY: the wrapper forwards the arguments unchanged and only wraps the body.
    // oxlint-disable-next-line anti-slop/no-chained-type-assertions -- Object.assign adds the modifiers.
    return wrapped as unknown as bun.Test<T>;
  }

  function withModifiers(base: typeof bun.test): typeof bun.test {
    return Object.assign(runner(base), {
      ...base,
      only: runner(base.only),
      skip: base.skip,
      todo: base.todo,
      each: (table: Parameters<typeof base.each>[0]) => runner(base.each(table)),
      if: (condition: boolean) => runner(base.if(condition)),
      skipIf: (condition: boolean) => runner(base.skipIf(condition)),
    });
  }

  function hook(register: typeof bun.afterEach) {
    return <T>(body: () => void | Promise<T>, timeout = HOOK_BUDGET_MS) =>
      register(async () => {
        const waiting = unsettled;
        unsettled = undefined;
        if (waiting) await Promise.race([waiting, Bun.sleep(limitMs)]);
        await body();
      }, timeout + limitMs);
  }

  return {
    test: withModifiers(bun.test),
    it: withModifiers(bun.it),
    afterEach: hook(bun.afterEach),
    afterAll: hook(bun.afterAll),
  };
}

export const { test, it, afterEach, afterAll } = settledTests();
