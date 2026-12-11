import type { BrowserInput, BrowserResult } from "@quietlabs/browser-contract";
import { ScriptRuntime, type Limits } from "@quietlabs/browser-sandbox";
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
const methods = z.enum(["browser_observe", "browser_act", "browser_batch", "browser_locator"]);
const facade = `
        const browser = Object.freeze({
          // The page text and controls also sit on the result itself, where code reaches for them;
          // a result always carries its text, whatever the model was shown before.
          observe: async (options = {}) => {
            const result = parse(await call("browser_observe", stringify(options)));
            const seen = result.observation;
            return seen ? { ...result, text: seen.text, elements: seen.elements } : result;
          },
          act: async (action) => parse(await call("browser_act", stringify({action}))),
          batch: async (actions) => parse(await call("browser_batch", stringify({actions})))
        });
        ${pageFacadeSource}
`;

export class BrowserCode {
  private readonly runtime: ScriptRuntime;
  constructor(limits: Partial<Limits> = {}) {
    this.runtime = new ScriptRuntime(facade, limits, callLabel);
  }
  dispose(taskId: string) {
    return this.runtime.dispose(taskId);
  }
  run(taskId: string, code: string, execute: Execute, options: RunOptions = {}) {
    return this.runtime.run(
      taskId,
      code,
      async (name, input) => {
        const result = await execute(methods.parse(name), input);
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
        return guestResult;
      },
      options,
    );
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
