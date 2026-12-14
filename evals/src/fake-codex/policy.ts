/**
 * The scripted model behind the fake Codex backend: it solves every Track-A family through
 * whichever arm is asking, using that arm's own tools, and reads its answer from what those tools
 * returned, so a run it finishes proves the arm's browser really did the work. It knows each arm
 * by the tools offered: Quiet's `browser_*` tools, browser-use's `python`, browser-use-pi's
 * `javascript`, and each family by its Track-A prompt in the task text.
 *
 * It knows the fixture's page structure (which selector holds the receipt, where a detail link
 * is), as a model would learn it by observing. On the canvas it looks: Quiet takes a screenshot
 * and the policy finds the requested colour in the image that reached the request, so the run
 * fails if Quiet's loop stops showing the model its screenshots. The competitors' scripts find
 * it in the canvas's pixels.
 */
import { answerFormatRule } from "../journey/prompt";
import { decodeJpeg } from "./jpeg";
import { scenarioOfText, type ScenarioName } from "../scenarios";
import { PROMPTS } from "../online-mind2web/webjudge";
import {
  agentCheck,
  isAgentCheck,
  quietAgent,
  quietAgentCause,
  quietAgentOnline,
} from "./quiet-agent-policy";

export type RequestView = {
  tools: string[];
  /** The identities `browser_manage` offers, when the arm is Quiet. */
  identities: string[];
  instructions: string;
  /** Every user message, joined: the task, and anything the arm adds as the user. */
  userText: string;
  /** Each tool result so far, in order. */
  outputs: string[];
  /** Each JPEG image the tool results carried, base64 encoded, in order. */
  images: string[];
  /** Images the user messages carried, as the judge's requests do. */
  userImages: number;
};
export type FakeTurn = {
  reasoning?: string;
  call?: { name: string; arguments: Record<string, unknown> };
  message?: string;
  /** How long the backend takes before it answers, as a real model takes time to think. */
  delayMs?: number;
};
export type Policy = (request: RequestView) => FakeTurn;

const COLORS = ["green", "blue", "orange", "purple"] as const;

type Task = {
  family: ScenarioName;
  url: string;
  month?: string;
  code?: string;
  format?: string;
  item?: number;
  color?: (typeof COLORS)[number];
};

function taskOf(text: string): Task {
  const url = /Start at (http:\/\/127\.0\.0\.1:\d+)/.exec(text)?.[1];
  if (!url) throw new Error("The task names no fixture URL.");
  const family = scenarioOfText(text);
  if (!family) throw new Error("The task is no Track-A family's.");
  const item = /Requested item: Item (\d+)\./.exec(text)?.[1];
  return {
    family,
    url,
    month: /Requested month: (\w+)\./.exec(text)?.[1],
    code: /Project code: (REF-\d+)\./.exec(text)?.[1],
    format: /Requested export format: (\w+)\./.exec(text)?.[1],
    item: item === undefined ? undefined : Number(item),
    color: COLORS.find((color) => text.includes(`Requested rectangle: ${color}.`)),
  };
}

/** The total on the requested month's row, read from a page's text. */
function monthTotal(text: string, month: string) {
  return new RegExp(`${month}[\\s\\S]{0,80}?(€[\\d,]+\\.\\d\\d)`).exec(text)?.[1];
}

/** The one lasagna that is vegetarian, has over 100 written reviews, 4.5 stars and serves six. */
function qualifyingRecipe(text: string) {
  const names = [...text.matchAll(/(?:[A-Z][a-z]+ )+Lasagna/g)];
  return names.find((name, index) => {
    const facts = text.slice(name.index + name[0].length, names[index + 1]?.index);
    const stars = Number(/(\d\.\d) stars/.exec(facts)?.[1] ?? 0);
    const reviews = Number(/(\d+) written reviews/.exec(facts)?.[1] ?? 0);
    const serves = Number(/[Ss]erves (\d+)/.exec(facts)?.[1] ?? 0);
    return stars >= 4.5 && reviews > 100 && serves >= 6 && !/beef|pork|chicken/i.test(facts);
  })?.[0];
}

/** The answer the pages seen so far support, if they support one yet. */
function answerFrom(task: Task, seen: string): string | undefined {
  switch (task.family) {
    case "invoice-table":
      return task.month ? monthTotal(seen, task.month) : undefined;
    case "long-article": {
      const policy = /Cancel within (\d+ days)\. Reference (REF-\d+)/.exec(seen);
      return policy ? `${policy[1]}; ${policy[2]}` : undefined;
    }
    case "recipe":
      return qualifyingRecipe(seen);
    case "course-conflict": {
      const card = /Duration: (\d+-\d+ months)/.exec(seen)?.[1];
      const detail = /Duration: (\d+ weeks)/.exec(seen)?.[1];
      return card && detail ? "partial: conflicting duration" : undefined;
    }
    case "access-block":
      return /Access denied/.test(seen) && /Retrying does not grant access/.test(seen)
        ? "blocked: access denied"
        : undefined;
    default: {
      const receipt = /Receipt: (DONE-\d+|REJECTED)/.exec(seen)?.[1];
      return receipt;
    }
  }
}

const answer = (value: string) => JSON.stringify({ answer: value });

/** Every string in a JSON tool result, so page text reads with its own line breaks. */
function strings(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap(strings);
  if (value && typeof value === "object") return Object.values(value).flatMap(strings);
  return [];
}
function textOf(output: string) {
  try {
    return strings(JSON.parse(output)).join("\n");
  } catch {
    return output;
  }
}

const literal = (value: unknown) => JSON.stringify(value);

/**
 * The centre of the pixels near `colour`, in the screenshot's own pixels, which are CSS pixels at
 * the task viewport's scale of one. Near, because JPEG compression moves a flat colour a little and
 * its edges more.
 */
function colourCentre(jpeg: string, colour: readonly number[]) {
  const pixels = decodeJpeg(Buffer.from(jpeg, "base64"));
  const box = { left: Infinity, top: Infinity, right: -1, bottom: -1 };
  for (let y = 0; y < pixels.height; y++)
    for (let x = 0; x < pixels.width; x++)
      if (pixels.rgb(x, y).every((value, channel) => Math.abs(value - colour[channel]!) < 24)) {
        box.left = Math.min(box.left, x);
        box.top = Math.min(box.top, y);
        box.right = Math.max(box.right, x);
        box.bottom = Math.max(box.bottom, y);
      }
  if (box.right < 0) return undefined;
  return {
    x: Math.round((box.left + box.right) / 2),
    y: Math.round((box.top + box.bottom) / 2),
  };
}

/** Quiet: `browser_run` code for each family's action, after the open that observes the page. */
function quietCode(task: Task, outputs: string[], image: string | undefined): string | undefined {
  const step = outputs.length - 1;
  const waitForReceipt = `await browser.act({ type: "wait", text: "Receipt:" });`;
  const followDetail = [
    `await page.locator('a[href="/detail"]').click();`,
    `await browser.act({ type: "wait", text: ${literal(task.family === "recipe" ? "written reviews" : "weeks")} });`,
    `return await page.locator("body").textContent();`,
  ].join("\n");
  switch (task.family) {
    case "recipe":
    case "course-conflict":
      // Only reached when the first page did not answer: the detail page has the rest.
      return step === 0 ? followDetail : undefined;
    case "shadow-form":
      return step === 0
        ? [
            `await page.getByLabel("Reference").fill(${literal(task.code)});`,
            `await page.getByRole("button", { name: "Submit" }).click();`,
            `await page.getByText(/Receipt:/).waitFor();`,
            `return await page.getByText(/Receipt:/).textContent();`,
          ].join("\n")
        : undefined;
    case "portal-menu":
      return step === 0
        ? [
            `await page.getByRole("button", { name: "Export menu" }).click();`,
            `await page.getByRole("button", { name: ${literal(task.format)}, exact: true }).click();`,
            waitForReceipt,
            `return await page.locator("body").textContent();`,
          ].join("\n")
        : undefined;
    case "nested-frame":
      return step === 0
        ? [
            `const guide = page.frameLocator("iframe").frameLocator("iframe");`,
            `const reference = /REF-\\d+/.exec(await guide.locator("body").textContent())[0];`,
            `await guide.getByLabel("Reference").fill(reference);`,
            `await guide.getByRole("button", { name: "Submit" }).click();`,
            `await page.waitForTimeout(500);`,
            `return await page.frameLocator("iframe").frameLocator("iframe").locator("body").textContent();`,
          ].join("\n")
        : undefined;
    case "virtual-list": {
      const results = /Results\\?" \[ref=([^\]]+)\]/.exec(outputs[0]!)?.[1];
      return step === 0 && results
        ? [
            `await browser.act({ type: "scroll", direction: "down", pixels: ${task.item! * 40}, target: ${literal(results)} });`,
            `await page.getByRole("button", { name: ${literal(`Item ${task.item}`)}, exact: true }).click();`,
            waitForReceipt,
            `return await page.locator("output").textContent();`,
          ].join("\n")
        : undefined;
    }
    case "canvas": {
      const shot = /"screenshot":\{"id":"([^"]+)"/.exec(outputs.at(-1)!)?.[1];
      const point = image && shot ? colourCentre(image, RGB[task.color!]) : undefined;
      return step === 1 && point
        ? [
            `await browser.act({ type: "visual_click", screenshot: ${literal(shot)}, x: ${point.x}, y: ${point.y} });`,
            waitForReceipt,
            `return await page.locator("output").textContent();`,
          ].join("\n")
        : undefined;
    }
    case "dialog": {
      if (step === 0)
        return `await page.getByRole("button", { name: "Submit request" }).click();\nreturn "clicked";`;
      // As gpt-6.1-sol did (2026-11-15 batch): it accepts the dialog the click's result shows,
      // without observing first, so the run fails if Quiet refuses that.
      const dialog = /"dialog":\{"id":"([^"]+)"/.exec(outputs.at(-1)!)?.[1];
      return step === 1 && dialog
        ? [
            `await browser.act({ type: "dialog", dialog: ${literal(dialog)}, accept: true });`,
            waitForReceipt,
            `return await page.locator("output").textContent();`,
          ].join("\n")
        : undefined;
    }
    case "duplicate-write":
      return step === 0
        ? [
            `await page.getByRole("button", { name: "Submit ticket" }).click();`,
            waitForReceipt,
            `return await page.locator("output").textContent();`,
          ].join("\n")
        : undefined;
    default:
      return undefined;
  }
}

/**
 * The answer as Quiet's model wrote it: told how to fill a placeholder, the value alone; else,
 * as gpt-6.1-sol did on 2026-11-15, the page's whole receipt line ("Receipt: DONE-910. Recorded
 * submissions: 1."), so the run fails if the rule stops reaching the model.
 */
function filled(instructions: string, value: string, seen: string) {
  if (instructions.includes(answerFormatRule)) return value;
  return new RegExp(`Receipt: ${value}[^"\\n]*`).exec(seen)?.[0] ?? value;
}

/** Quiet: open (which observes), act through `browser_run`, observe again when it has to. */
function quiet(request: RequestView, task: Task): FakeTurn {
  const [opened] = request.outputs;
  // gpt-6.1-sol opened as agent whenever the tool offered it, though the run admits only
  // temporary (2026-11-15 batch); so does this, and a refused open fails the run.
  const identity = request.identities.includes("agent") ? "agent" : request.identities[0];
  if (opened === undefined)
    return {
      call: { name: "browser_manage", arguments: { operation: "open", url: task.url, identity } },
    };
  const tab = /"tab":"([^"]+)"/.exec(opened)?.[1];
  if (!tab) return { message: `No tab in the open result: ${opened.slice(0, 500)}` };
  const seen = request.outputs.map(textOf).join("\n");
  const value = answerFrom(task, seen);
  if (value) return { message: answer(filled(request.instructions, value, seen)) };
  // The canvas has no text to act on: look at it first.
  if (task.family === "canvas" && request.outputs.length === 1)
    return { call: { name: "browser_observe", arguments: { tab, screenshot: true } } };
  if (task.family === "canvas" && request.images.length === 0)
    return { message: "No screenshot image reached the model." };
  const code = quietCode(task, request.outputs, request.images.at(-1));
  if (code) return { call: { name: "browser_run", arguments: { tab, code } } };
  if (task.family === "long-article" && request.outputs.length === 1)
    return { call: { name: "browser_observe", arguments: { tab, search: "Policy details" } } };
  if (request.outputs.length < 4)
    return { call: { name: "browser_observe", arguments: { tab, full: true } } };
  return { message: `Nothing found in: ${seen.slice(0, 1500)}` };
}

/**
 * What the competitors' one cell does, the same for browser-use's Python and browser-use-pi's
 * JavaScript: page scripts it runs and prints, a real mouse click at a point a script found, a
 * native dialog it accepts, and conditions it waits for across navigations.
 */
type CellStep = { read: string } | { clickAt: string } | { acceptDialog: true } | { until: string };

const OUTPUT_HAS_RECEIPT = `document.querySelector("output")?.textContent.includes("Receipt:")`;
const READ_OUTPUT = `document.querySelector("output").textContent`;
const BODY = `document.body.innerText`;
const INNER_GUIDE = `document.querySelector("iframe")?.contentDocument?.querySelector("iframe")?.contentDocument`;
const RGB: Record<(typeof COLORS)[number], [number, number, number]> = {
  green: [0, 128, 0],
  blue: [0, 0, 255],
  orange: [255, 165, 0],
  purple: [128, 0, 128],
};

function cellSteps(task: Task): CellStep[] {
  switch (task.family) {
    case "invoice-table":
    case "access-block":
      return [{ read: BODY }];
    case "long-article":
      return [
        {
          read: `(() => { const text = ${BODY}; return text.slice(text.indexOf("Policy details")); })()`,
        },
      ];
    case "recipe":
    case "course-conflict":
      return [
        { read: BODY },
        {
          read: `(() => { const link = document.querySelector('a[href="/detail"]'); if (!link) return "No detail link."; link.click(); return "Following " + link.textContent; })()`,
        },
        {
          until: `location.pathname === "/detail" ? document.readyState === "complete" : !document.querySelector('a[href="/detail"]')`,
        },
        { read: BODY },
      ];
    case "shadow-form":
      return [
        {
          read: `(() => { const root = document.querySelector("#host").shadowRoot; root.querySelector("input[name=reference]").value = ${literal(task.code)}; root.querySelector("form").requestSubmit(); return "Submitted."; })()`,
        },
        { until: `document.querySelector("#host").shadowRoot.textContent.includes("Receipt:")` },
        { read: `document.querySelector("#host").shadowRoot.textContent` },
      ];
    case "portal-menu":
      return [
        {
          read: `(() => { [...document.querySelectorAll("button")].find((button) => button.textContent === "Export menu").click(); [...document.querySelectorAll("nav button")].find((button) => button.textContent === ${literal(task.format)}).click(); return "Chose " + ${literal(task.format)}; })()`,
        },
        { until: `document.body.innerText.includes("Receipt:")` },
        { read: BODY },
      ];
    case "nested-frame":
      return [
        // A tab reports itself loaded before its nested frames are.
        { until: `${INNER_GUIDE}?.querySelector("form")` },
        {
          read: `(() => { const guide = ${INNER_GUIDE}; const text = guide.body.innerText; guide.querySelector("input[name=reference]").value = /REF-\\d+/.exec(text)[0]; guide.querySelector("form").requestSubmit(); return text; })()`,
        },
        { until: `${INNER_GUIDE}?.body?.innerText.includes("Receipt:")` },
        { read: `${INNER_GUIDE}.body.innerText` },
      ];
    case "virtual-list":
      return [
        {
          read: `(async () => { const list = document.querySelector('[aria-label="Results"]'); list.scrollTop = ${task.item! * 40}; await new Promise((done) => setTimeout(done, 300)); const button = list.querySelector("button"); if (button.textContent !== ${literal(`Item ${task.item}`)}) return "Scrolled to " + button.textContent; button.click(); return "Selected " + button.textContent; })()`,
        },
        { until: OUTPUT_HAS_RECEIPT },
        { read: READ_OUTPUT },
      ];
    case "canvas":
      return [
        {
          // The requested colour's first column along the canvas's top edge, from its pixels.
          clickAt: `(() => { const canvas = document.querySelector("canvas"); const box = canvas.getBoundingClientRect(); const pixels = canvas.getContext("2d").getImageData(0, 2, canvas.width, 1).data; const want = ${literal(RGB[task.color!])}; for (let x = 0; x < canvas.width; x++) if (want.every((value, channel) => Math.abs(pixels[x * 4 + channel] - value) < 8)) return { x: box.left + x + 30, y: box.top + 30 }; return null; })()`,
        },
        { until: OUTPUT_HAS_RECEIPT },
        { read: READ_OUTPUT },
      ];
    case "dialog":
      return [
        {
          // Later than the script returns: the open dialog freezes the page and fails the read.
          read: `setTimeout(() => [...document.querySelectorAll("button")].find((button) => button.textContent === "Submit request").click(), 500); "Clicking."`,
        },
        { acceptDialog: true },
        { until: OUTPUT_HAS_RECEIPT },
        { read: READ_OUTPUT },
      ];
    case "duplicate-write":
      return [
        {
          read: `(() => { [...document.querySelectorAll("button")].find((button) => button.textContent === "Submit ticket").click(); return "Submitted."; })()`,
        },
        { until: OUTPUT_HAS_RECEIPT },
        { read: READ_OUTPUT },
      ];
  }
}

/** browser-use: the cell in Python, with browser-harness's helpers. */
function pythonCell(task: Task) {
  const lines = [
    `new_tab(${literal(task.url)})`,
    `wait_for_load()`,
    `import time`,
    `out = []`,
    `def until(condition):`,
    `    deadline = time.time() + 10`,
    `    while time.time() < deadline:`,
    `        try:`,
    `            if js(condition): return`,
    `        except Exception:`,
    `            pass`,
    `        time.sleep(0.2)`,
    `    out.append("Timed out waiting for " + condition)`,
  ];
  for (const step of cellSteps(task)) {
    if ("read" in step) lines.push(`out.append(str(js(${literal(step.read)})))`);
    else if ("clickAt" in step)
      lines.push(`point = js(${literal(step.clickAt)})`, `click_at_xy(point["x"], point["y"])`);
    else if ("until" in step) lines.push(`until(${literal(step.until)})`);
    else
      lines.push(
        `for _ in range(50):`,
        `    info = page_info()`,
        `    if "dialog" in info: break`,
        `    time.sleep(0.2)`,
        `out.append(str(info))`,
        `cdp("Page.handleJavaScriptDialog", accept=True)`,
      );
  }
  lines.push(`print("\\n".join(out))`);
  return lines.join("\n");
}

/** browser-use-pi: the cell in JavaScript, with its `tabs` and `page`. */
function javascriptCell(task: Task) {
  const lines = [
    `page = await tabs.open(${literal(task.url)});`,
    `var out = [];`,
    `var sleep = (ms) => new Promise((done) => setTimeout(done, ms));`,
    `var until = async (condition) => {`,
    `  const deadline = Date.now() + 10000;`,
    `  while (Date.now() < deadline) {`,
    `    try { if (await page.evaluate(condition)) return; } catch {}`,
    `    await sleep(200);`,
    `  }`,
    `  out.push("Timed out waiting for " + condition);`,
    `};`,
  ];
  for (const step of cellSteps(task)) {
    if ("read" in step) lines.push(`out.push(String(await page.evaluate(${literal(step.read)})));`);
    else if ("clickAt" in step)
      lines.push(
        `var point = await page.evaluate(${literal(step.clickAt)});`,
        `await page.clickAt(point.x, point.y);`,
      );
    else if ("until" in step) lines.push(`await until(${literal(step.until)});`);
    else
      lines.push(
        `for (let attempt = 0; attempt < 50; attempt++) {`,
        `  try { await page.cdp("Page.handleJavaScriptDialog", { accept: true }); out.push("Accepted the dialog."); break; }`,
        `  catch { await sleep(200); }`,
        `}`,
      );
  }
  lines.push(`out.join("\\n")`);
  return lines.join("\n");
}

/** A competitor: one cell does the work and prints the page, then `finish`. */
function competitor(request: RequestView, task: Task, tool: "python" | "javascript"): FakeTurn {
  if (request.outputs.length === 0)
    return {
      call: {
        name: tool,
        arguments: { code: tool === "python" ? pythonCell(task) : javascriptCell(task) },
      },
    };
  const seen = request.outputs.join("\n");
  const value = answerFrom(task, seen);
  if (!value) return { message: `Nothing found in: ${seen.slice(0, 1500)}` };
  return { call: { name: "finish", arguments: { result: answer(value) } } };
}

/** Browse's two surfaces: the same local work through native plain calls or execute. */
function browse(request: RequestView, task: Task): FakeTurn {
  if (!request.outputs.length)
    return { call: { name: "tabs", arguments: { action: "new", url: task.url } } };
  const tab = Number(/"tab"\s*:\s*(\d+)/.exec(request.outputs[0]!)?.[1]);
  if (!tab) return { message: `No Browse tab in ${request.outputs[0]}` };
  const execute = request.tools.includes("execute");
  const seen = request.outputs.map(textOf).join("\n");
  const value = answerFrom(task, seen);
  if (value) return { message: answer(filled(request.instructions, value, seen)) };
  const call = (name: string, args: Record<string, unknown>, code: string): FakeTurn => ({
    call: execute
      ? { name: "execute", arguments: { tab, code } }
      : { name, arguments: { tab, ...args } },
  });
  if (task.family === "canvas") {
    if (request.outputs.length === 1)
      return call(
        "screenshot",
        { format: "jpeg", quality: 75 },
        'return await page.screenshot({type:"jpeg",quality:75});',
      );
    const point = request.images.at(-1) && colourCentre(request.images.at(-1)!, RGB[task.color!]);
    if (!point) return { message: "No screenshot image reached Browse's model." };
    if (request.outputs.length === 2)
      return call("click", point, `await page.mouse.click(${point.x},${point.y});`);
    return call(
      "eval",
      { expression: READ_OUTPUT },
      `return await page.evaluate(${literal(READ_OUTPUT)});`,
    );
  }
  const steps = cellSteps(task);
  const index = request.outputs.length - 1;
  const step = steps[index];
  if (!step) return { message: `Nothing found in Browse results: ${seen.slice(0, 1500)}` };
  if ("read" in step)
    return call(
      "eval",
      { expression: step.read },
      `return await page.evaluate(${literal(step.read)});`,
    );
  if ("until" in step) {
    const expression = `(async () => { const end = Date.now()+10000; while(Date.now()<end) { if (${step.until}) return "Ready"; await new Promise(r=>setTimeout(r,100)); } return "Timed out"; })()`;
    return call("eval", { expression }, `return await page.evaluate(${literal(expression)});`);
  }
  if ("acceptDialog" in step)
    return {
      ...call("dialog", { action: "accept" }, 'return await browse.dialog({action:"accept"});'),
      delayMs: 600,
    };
  return { message: "Unexpected Browse policy step." };
}

function browseOnline(request: RequestView, url: string): FakeTurn {
  if (!request.outputs.length)
    return { call: { name: "tabs", arguments: { action: "new", url, group: "benchmark" } } };
  const tab = Number(/"tab"\s*:\s*(\d+)/.exec(request.outputs[0]!)?.[1]);
  if (!tab) return { message: "No Browse tab opened." };
  const next = new URL(url);
  next.searchParams.set("page", "2");
  if (request.tools.includes("execute")) {
    if (request.outputs.length === 1)
      return {
        call: {
          name: "execute",
          arguments: {
            tab,
            code: [
              `const link = page.locator('a[target="_blank"]');`,
              `if (await link.count()) await link.first().click();`,
              `await page.waitForTimeout(1000);`,
              `await page.goto(${literal(next.href)});`,
              `return await page.title();`,
            ].join("\n"),
          },
        },
      };
  } else {
    if (request.outputs.length === 1)
      return {
        call: {
          name: "eval",
          arguments: {
            tab,
            expression: `document.querySelector('a[target="_blank"]')?.click(); "Opened popup"`,
          },
        },
      };
    if (request.outputs.length === 2)
      return { call: { name: "navigate", arguments: { tab, url: next.href } } };
  }
  return {
    message: "Opened the start page: " + request.outputs.map(textOf).join("\n").slice(-200),
  };
}

/**
 * WebJudge, scripted: it lists one key point, gives every screenshot it is shown a 4, and calls
 * a trajectory a success when screenshots reached its outcome step, so a run fails if the
 * harness stops capturing them or stops sending them to the judge.
 */
function judge(request: RequestView): FakeTurn {
  return { ...judgeAnswer(request), delayMs: JUDGE_DELAY_MS };
}

/**
 * How long each scripted judge call takes: long enough that a run's grading outlasts the next
 * run's start, so a test sees that grading holds no run slot.
 */
export const JUDGE_DELAY_MS = 200;

function judgeAnswer(request: RequestView): FakeTurn {
  if (request.instructions.includes(PROMPTS.keyPointsSystem))
    return { message: "**Key Points**:\n1. Open the page the task names" };
  if (request.instructions.includes(PROMPTS.imageSystem))
    return {
      message:
        request.userImages === 1
          ? "1. **Reasoning**: The screenshot shows the page the task names.\n\n2. **Score**: 4"
          : "1. **Reasoning**: No screenshot arrived.\n\n2. **Score**: 1",
    };
  return {
    message: request.userImages
      ? 'Thoughts: The key screenshots show the page.\nStatus: "success"'
      : 'Thoughts: No screenshot shows the page.\nStatus: "failure"',
  };
}

/** An Online-Mind2Web task's start page, when the task is one (`online-mind2web/suite.ts`). */
function onlineStart(text: string) {
  if (!text.includes("Work in this browser without signing in")) return undefined;
  return /Start at (\S+?)\. Work in this browser/.exec(text)?.[1];
}

/** The centre of the page's first link that opens a new tab, or null when it has none: for the competitors' cells. */
const POPUP_LINK = `(() => { const link = document.querySelector('a[target="_blank"]'); if (!link) return null; const box = link.getBoundingClientRect(); return { x: box.x + box.width / 2, y: box.y + box.height / 2 }; })()`;

/**
 * A live task, scripted, the same way in every arm: open the start page, click a link that
 * opens a popup and leave it, go on in the first tab to the start page's `?page=2`, and stop.
 * Quiet's click ends failed on purpose, so its failure-evidence recorder saves a video, as
 * gpt-6.1-sol's failed operations did in the 2026-11-15 batch; it encodes it in a headless browser
 * of its own, which must not show up in the agent's browser. The harness's looks must follow the
 * first tab past the popup.
 */
function online(request: RequestView, url: string): FakeTurn {
  const seen = request.outputs.map(textOf).join("\n");
  const next = new URL(url);
  next.searchParams.set("page", "2");
  if (request.tools.includes("browser_manage")) {
    const [opened] = request.outputs;
    if (opened === undefined) {
      const identity = request.identities.includes("agent") ? "agent" : request.identities[0];
      return {
        call: { name: "browser_manage", arguments: { operation: "open", url, identity } },
      };
    }
    const tab = /"tab":"([^"]+)"/.exec(opened)?.[1];
    if (tab && request.outputs.length === 1)
      return {
        call: {
          name: "browser_run",
          arguments: {
            tab,
            code: [
              `const popup = page.locator('a[target="_blank"]');`,
              `if ((await popup.count()) === 1) await popup.click();`,
              `await page.waitForTimeout(1000);`,
              `throw new Error("Scripted failure, so that Quiet records its failure evidence.");`,
            ].join("\n"),
          },
        },
      };
    if (tab && request.outputs.length === 2)
      return {
        call: {
          name: "browser_run",
          arguments: {
            tab,
            code: [
              `await browser.act({ type: "navigate", url: ${literal(next.href)} });`,
              `return await page.title();`,
            ].join("\n"),
          },
        },
      };
    return { message: `Opened the start page: ${seen.slice(0, 200)}` };
  }
  const tool = request.tools.includes("python") ? "python" : "javascript";
  if (!request.outputs.length)
    return {
      call: {
        name: tool,
        arguments: {
          code:
            tool === "python"
              ? [
                  `new_tab(${literal(url)})`,
                  `wait_for_load()`,
                  `point = js(${literal(POPUP_LINK)})`,
                  `if point: click_at_xy(point["x"], point["y"])`,
                  `wait(1)`,
                  `goto_url(${literal(next.href)})`,
                  `wait_for_load()`,
                  `print(js("document.title"))`,
                ].join("\n")
              : [
                  `page = await tabs.open(${literal(url)});`,
                  `var point = await page.evaluate(${literal(POPUP_LINK)});`,
                  `if (point) await page.clickAt(point.x, point.y);`,
                  `await new Promise((done) => setTimeout(done, 1000));`,
                  `await page.goto(${literal(next.href)});`,
                  `await page.evaluate("document.title")`,
                ].join("\n"),
        },
      },
    };
  return {
    call: { name: "finish", arguments: { result: `Opened the start page: ${seen.slice(0, 200)}` } },
  };
}

export const scriptedBrowserAgent: Policy = (request) => {
  const turn = scriptedTurn(request);
  if (
    !request.tools.includes("page_run") ||
    request.tools.includes("page_act") ||
    turn.call?.name === "page_run" ||
    !turn.call?.name.startsWith("page_")
  )
    return turn;
  const { name, arguments: args } = turn.call;
  const steps = Array.isArray(args.actions)
    ? args.actions.map(({ type, ref, ...rest }) => ({
        op: type === "type" ? "fill" : type,
        target: ref,
        ...rest,
      }))
    : [{ op: name.slice(5), ...args }];
  const program = request.instructions.includes("async JavaScript body")
    ? { code: `await page.batch(${JSON.stringify(steps)})` }
    : { steps, batch: true };
  return { call: { name: "page_run", arguments: program } };
};

const scriptedTurn: Policy = (request) => {
  const judging = [PROMPTS.keyPointsSystem, PROMPTS.imageSystem, PROMPTS.outcomeSystem].some(
    (prompt) => request.instructions.includes(prompt),
  );
  if (judging) return judge(request);
  if (isAgentCheck(request)) return agentCheck(request);
  const start = onlineStart(request.userText);
  if (start && request.tools.includes("report")) return quietAgentOnline(request, start);
  if (start && request.tools.includes("tabs")) return browseOnline(request, start);
  if (start) return online(request, start);
  // A local task that is no Track-A family's is a failure-cause fixture's.
  const local = /Start at (http:\/\/127\.0\.0\.1:\d+)/.exec(request.userText)?.[1];
  if (local && !scenarioOfText(request.userText))
    return request.tools.includes("report")
      ? quietAgentCause(request, local)
      : { message: JSON.stringify({ answer: "unsolved" }) };
  const task = taskOf(request.userText);
  if (request.tools.includes("report"))
    return quietAgent(request, {
      ...task,
      ...(task.color ? { rgb: RGB[task.color] } : {}),
      answerFrom: (seen) => answerFrom(task, seen),
      centre: (jpeg) => (task.color ? colourCentre(jpeg, RGB[task.color]) : undefined),
    });
  if (request.tools.includes("browser_manage")) return quiet(request, task);
  if (request.tools.includes("tabs")) return browse(request, task);
  if (request.tools.includes("python")) return competitor(request, task, "python");
  if (request.tools.includes("javascript")) return competitor(request, task, "javascript");
  return { message: `Unknown arm; tools offered: ${request.tools.join(", ")}` };
};
