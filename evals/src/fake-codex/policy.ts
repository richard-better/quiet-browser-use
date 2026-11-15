/**
 * The scripted model behind the fake Codex backend: it solves both scenarios through whichever
 * arm is asking, using that arm's own tools, and reads its answer from what those tools returned,
 * so a run it finishes proves the arm's browser really did the work. It knows each arm by the
 * tools offered: Quiet's `browser_*` tools, browser-use's `python`, browser-use-pi's `javascript`.
 */
export type RequestView = {
  tools: string[];
  instructions: string;
  /** Every user message, joined: the task, and anything the arm adds as the user. */
  userText: string;
  /** Each tool result so far, in order. */
  outputs: string[];
};
export type FakeTurn = {
  reasoning?: string;
  call?: { name: string; arguments: Record<string, unknown> };
  message?: string;
};
export type Policy = (request: RequestView) => FakeTurn;

type Task = { url: string; month?: string; code?: string };

function taskOf(text: string): Task {
  const url = /Start at (http:\/\/127\.0\.0\.1:\d+)/.exec(text)?.[1];
  if (!url) throw new Error("The task names no fixture URL.");
  return {
    url,
    month: /Requested month: (\w+)\./.exec(text)?.[1],
    code: /Project code: (REF-\d+)\./.exec(text)?.[1],
  };
}

/** The total on the requested month's row, read from a page's text. */
function monthTotal(text: string, month: string) {
  return new RegExp(`${month}[\\s\\S]{0,80}?(€[\\d,]+\\.\\d\\d)`).exec(text)?.[1];
}

const receiptOf = (text: string) => /Receipt: (DONE-\d+|REJECTED)/.exec(text)?.[1];

const answer = (value: string) => JSON.stringify({ answer: value });

/** Quiet: open (which observes), act through `browser_run`, observe again if needed. */
function quiet(request: RequestView, task: Task): FakeTurn {
  const [opened, ...rest] = request.outputs;
  if (opened === undefined)
    return { call: { name: "browser_manage", arguments: { operation: "open", url: task.url } } };
  const tab = /"tab":"([^"]+)"/.exec(opened)?.[1];
  if (!tab) return { message: `No tab in the open result: ${opened.slice(0, 500)}` };
  const seen = request.outputs.join("\n");
  const value = task.month ? monthTotal(seen, task.month) : receiptOf(seen);
  if (value) return { message: answer(value) };
  if (task.code && rest.length === 0)
    return {
      call: {
        name: "browser_run",
        arguments: {
          tab,
          code: `await page.getByLabel("Reference").fill(${JSON.stringify(task.code)});\nawait page.getByRole("button", { name: "Submit" }).click();\nawait page.getByText(/Receipt:/).waitFor();\nreturn await page.getByText(/Receipt:/).textContent();`,
        },
      },
    };
  if (rest.length < 2) return { call: { name: "browser_observe", arguments: { tab, full: true } } };
  return { message: `Nothing found in: ${seen.slice(0, 1500)}` };
}

/** browser-use: one Python cell does the work and prints the page, then `finish`. */
function browserUse(request: RequestView, task: Task): FakeTurn {
  const seen = request.outputs.join("\n");
  if (request.outputs.length === 0) {
    const read = task.month
      ? `print(js("return document.body.innerText"))`
      : [
          `js("""const root = document.querySelector('#host').shadowRoot;`,
          `root.querySelector('input[name=reference]').value = ${JSON.stringify(task.code)};`,
          `root.querySelector('form').requestSubmit(); return 'submitted'""")`,
          `wait_for_element("body")`,
          `import time`,
          `for _ in range(20):`,
          `    text = js("return document.querySelector('#host').shadowRoot.textContent")`,
          `    if "Receipt:" in text: break`,
          `    time.sleep(0.25)`,
          `print(text)`,
        ].join("\n");
    return {
      call: {
        name: "python",
        arguments: { code: `new_tab(${JSON.stringify(task.url)})\nwait_for_load()\n${read}` },
      },
    };
  }
  const value = task.month ? monthTotal(seen, task.month) : receiptOf(seen);
  if (!value) return { message: `Nothing found in: ${seen.slice(0, 500)}` };
  return { call: { name: "finish", arguments: { result: answer(value) } } };
}

/** browser-use-pi: one JavaScript cell does the work and returns the page text, then `finish`. */
function browserUsePi(request: RequestView, task: Task): FakeTurn {
  const seen = request.outputs.join("\n");
  if (request.outputs.length === 0) {
    const read = task.month
      ? `await page.evaluate(() => document.body.innerText)`
      : [
          `await page.evaluate((code) => {`,
          `  const root = document.querySelector('#host').shadowRoot;`,
          `  root.querySelector('input[name=reference]').value = code;`,
          `  root.querySelector('form').requestSubmit();`,
          `}, ${JSON.stringify(task.code)});`,
          `await page.waitFor(() => document.querySelector('#host').shadowRoot.textContent.includes('Receipt:'));`,
          `await page.evaluate(() => document.querySelector('#host').shadowRoot.textContent)`,
        ].join("\n");
    return {
      call: {
        name: "javascript",
        arguments: { code: `page = await tabs.open(${JSON.stringify(task.url)});\n${read}` },
      },
    };
  }
  const value = task.month ? monthTotal(seen, task.month) : receiptOf(seen);
  if (!value) return { message: `Nothing found in: ${seen.slice(0, 500)}` };
  return { call: { name: "finish", arguments: { result: answer(value) } } };
}

export const scriptedBrowserAgent: Policy = (request) => {
  const task = taskOf(request.userText);
  if (request.tools.includes("browser_manage")) return quiet(request, task);
  if (request.tools.includes("python")) return browserUse(request, task);
  if (request.tools.includes("javascript")) return browserUsePi(request, task);
  return { message: `Unknown arm; tools offered: ${request.tools.join(", ")}` };
};
