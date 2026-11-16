import type { BrowserInput, BrowserResult } from "@quietlabs/browser-contract";
import { getQuickJS, type QuickJSDeferredPromise } from "quickjs-emscripten";
import { z } from "zod";
import { pageFacadeSource } from "./code-locators";

type Execute = (
  name: "browser_observe" | "browser_act" | "browser_batch" | "browser_locator",
  input: BrowserInput,
) => Promise<BrowserResult>;
type RunOptions = {
  signal?: AbortSignal;
  /** The tab's current URL, read synchronously as Playwright's page.url() is. */
  url?: () => string;
};
type Limits = {
  timeoutMs: number;
  cpuMs: number;
  memoryBytes: number;
  sourceBytes: number;
  valueBytes: number;
};
const defaults: Limits = {
  timeoutMs: 60_000,
  cpuMs: 1000,
  memoryBytes: 16 * 1024 * 1024,
  sourceBytes: 16_000,
  valueBytes: 64 * 1024,
};
const envelope = z.object({ output: z.json(), state: z.record(z.string(), z.json()) });
const methods = z.enum(["browser_observe", "browser_act", "browser_batch", "browser_locator"]);

export class BrowserCode {
  private readonly states = new Map<string, string>();
  private readonly active = new Map<string, { abort: () => void; done: Promise<void> }>();
  private readonly limits: Limits;

  constructor(limits: Partial<Limits> = {}) {
    this.limits = { ...defaults, ...limits };
  }

  async dispose(taskId: string): Promise<void> {
    this.states.delete(taskId);
    const active = this.active.get(taskId);
    active?.abort();
    await active?.done;
    this.states.delete(taskId);
  }

  async run(
    taskId: string,
    code: string,
    execute: Execute,
    { signal, url }: RunOptions = {},
  ): Promise<{ output: BrowserInput; message?: string }> {
    if (this.active.has(taskId))
      return { output: null, message: "Browser code is already running for this tab." };
    if (Buffer.byteLength(code) > this.limits.sourceBytes)
      return { output: null, message: "Browser code exceeds the source limit." };
    const controller = new AbortController();
    let finish = () => {};
    const done = new Promise<void>((resolve) => {
      finish = resolve;
    });
    this.active.set(taskId, { abort: () => controller.abort(), done });
    const abort = () => controller.abort();
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) controller.abort();
    try {
      return await this.evaluate(taskId, code, execute, url, controller.signal);
    } catch (error) {
      return {
        output: null,
        message: error instanceof Error ? error.message : "Browser code failed.",
      };
    } finally {
      signal?.removeEventListener("abort", abort);
      this.active.delete(taskId);
      finish();
    }
  }

  private async evaluate(
    taskId: string,
    code: string,
    execute: Execute,
    url: (() => string) | undefined,
    signal: AbortSignal,
  ) {
    const quickjs = await getQuickJS();
    using runtime = quickjs.newRuntime();
    runtime.setMemoryLimit(this.limits.memoryBytes);
    runtime.setMaxStackSize(256 * 1024);
    const deadline = Date.now() + this.limits.timeoutMs;
    let cpuRemaining = this.limits.cpuMs;
    let cpuStart = performance.now();
    let stopped = false;
    /** The code has returned; calls it already made still settle, later ones are refused. */
    let returned = false;
    let failure: string | undefined;
    let inFlight: Promise<void> | undefined;
    const promises: QuickJSDeferredPromise[] = [];
    const expired = () => signal.aborted || Date.now() >= deadline || cpuRemaining <= 0;
    runtime.setInterruptHandler(() => expired() || performance.now() - cpuStart >= cpuRemaining);
    using vm = runtime.newContext();
    const cpu = <T>(operation: () => T): T => {
      cpuStart = performance.now();
      try {
        return operation();
      } finally {
        cpuRemaining -= performance.now() - cpuStart;
      }
    };
    const bounded = (value: BrowserInput, limit = this.limits.valueBytes, what = "value") => {
      const text = JSON.stringify(value);
      if (text === undefined || Buffer.byteLength(text) > limit)
        throw new Error(
          `Browser code's ${what} is more than ${Math.floor(limit / 1024)} KB of JSON. Return only the fields the task needs, such as names, prices and counts, not a whole observation or page text; read a page with browser_observe and its search or page options.`,
        );
      return text;
    };
    using call = vm.newFunction("browserCall", (nameHandle, inputHandle) => {
      if (stopped || failure || expired()) throw new Error(failure ?? "Browser code stopped.");
      if (returned) {
        failure = `Browser code called ${callLabel(vm.getString(nameHandle), vm.getString(inputHandle))} after it returned, so the call was not made. Await every browser call before returning.`;
        throw new Error(failure);
      }
      if (inFlight) {
        failure = "Browser operations must be awaited sequentially.";
        throw new Error(failure);
      }
      const promise = vm.newPromise();
      promises.push(promise);
      try {
        const name = methods.parse(vm.getString(nameHandle));
        const text = vm.getString(inputHandle);
        if (Buffer.byteLength(text) > this.limits.valueBytes)
          throw new Error("Browser input exceeds the size limit.");
        const input = z.json().parse(JSON.parse(text));
        inFlight = Promise.resolve().then(async () => {
          try {
            if (stopped || failure || expired())
              throw new Error(failure ?? "Browser code stopped.");
            const result = await execute(name, input);
            if (!stopped && !expired()) {
              const screenshot = result.observation?.screenshot;
              const guestResult = screenshot
                ? {
                    ...result,
                    observation: {
                      ...result.observation,
                      screenshot: { ...screenshot, data: "" },
                    },
                  }
                : result;
              using value = vm.newString(
                bounded(z.json().parse(JSON.parse(JSON.stringify(guestResult))), 1024 * 1024),
              );
              promise.resolve(value);
            }
          } catch (error) {
            failure = error instanceof Error ? error.message : "Browser operation failed.";
            if (!stopped && !expired()) {
              using value = vm.newError(failure);
              promise.reject(value);
            }
          } finally {
            inFlight = undefined;
          }
        });
      } catch (error) {
        failure = error instanceof Error ? error.message : "Invalid browser operation.";
        using value = vm.newError(failure);
        promise.reject(value);
      }
      return promise.handle;
    });
    vm.setProp(vm.global, "__browserCall", call);
    using pageUrl = vm.newFunction("pageUrl", () => {
      if (stopped || failure || expired()) throw new Error(failure ?? "Browser code stopped.");
      if (!url) throw new Error("page.url() is not available.");
      try {
        return vm.newString(url());
      } catch (error) {
        failure = error instanceof Error ? error.message : "page.url() failed.";
        throw new Error(failure);
      }
    });
    vm.setProp(vm.global, "__pageUrl", pageUrl);
    try {
      const source = `(async (call, pageUrl, state) => {
        const stringify = JSON.stringify, parse = JSON.parse;
        const browser = Object.freeze({
          // Code reads what it observes, so text unchanged since the last look is not suppressed,
          // and the page text and controls also sit on the result itself, where code reaches for them.
          observe: async (options = {}) => {
            const result = parse(await call("browser_observe", stringify({ full: true, ...options })));
            const seen = result.observation;
            return seen ? { ...result, text: seen.text, elements: seen.elements } : result;
          },
          act: async (action) => parse(await call("browser_act", stringify({action}))),
          batch: async (actions) => parse(await call("browser_batch", stringify({actions})))
        });
        ${pageFacadeSource}
        delete globalThis.__browserCall;
        delete globalThis.__pageUrl;
        const output = await (async () => { "use strict";\n${code}\n})();
        return stringify({ output: output === undefined ? null : output, state });
      })(__browserCall, __pageUrl, JSON.parse(${JSON.stringify(this.states.get(taskId) ?? "{}")}))`;
      using result = cpu(() => vm.evalCode(source, "browser-code.js"));
      if (result.error) throw new Error(bounded(z.json().parse(vm.dump(result.error))));
      while (true) {
        if (failure) throw new Error(failure);
        if (expired())
          throw new Error(signal.aborted ? "Browser code canceled." : "Browser code timed out.");
        const status = vm.getPromiseState(result.value);
        if (status.type === "fulfilled") {
          using value = status.value;
          const text = vm.getString(value);
          if (Buffer.byteLength(text) > this.limits.valueBytes * 2)
            bounded(
              z.json().parse(text),
              this.limits.valueBytes * 2,
              "return value with its state",
            );
          const parsed = envelope.parse(JSON.parse(text));
          bounded(parsed.output, undefined, "return value");
          const state = bounded(parsed.state, undefined, "state");
          // A call the code made without awaiting still runs to completion, so its effect never
          // depends on scheduling and its failure is reported. Its continuations then run, and
          // any browser call they make is refused by name.
          returned = true;
          while (inFlight) {
            await inFlight;
            if (failure) break;
            using settled = cpu(() => runtime.executePendingJobs());
            if (settled.error) throw new Error(bounded(z.json().parse(vm.dump(settled.error))));
          }
          stopped = true;
          if (failure) throw new Error(failure);
          if (signal.aborted) throw new Error("Browser code canceled.");
          this.states.set(taskId, state);
          return { output: parsed.output };
        }
        if (status.type === "rejected") {
          using error = status.error;
          throw new Error(bounded(z.json().parse(vm.dump(error))));
        }
        using jobs = cpu(() => runtime.executePendingJobs(1));
        if (jobs.error) throw new Error(bounded(z.json().parse(vm.dump(jobs.error))));
        if (!jobs.value) {
          if (!inFlight)
            throw new Error("Browser code awaits a promise with no pending browser operation.");
          await inFlight;
        }
      }
    } finally {
      stopped = true;
      await inFlight;
      for (const promise of promises) if (promise.alive) promise.dispose();
    }
  }
}

/** How code names a browser call: browser.act() for the browser API, click() for the facade. */
function callLabel(name: string, input: string): string {
  if (name !== "browser_locator") return `${name.replace("browser_", "browser.")}()`;
  try {
    const method = z.object({ method: z.string() }).safeParse(JSON.parse(input)).data?.method;
    return method ? `${method}()` : "a page method";
  } catch {
    return "a page method";
  }
}
