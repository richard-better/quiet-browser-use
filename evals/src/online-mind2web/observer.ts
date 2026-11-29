/**
 * The harness's own look at the agent's browser, taken the same way for every arm: at each model
 * request the proxy carries (`proxy.open`'s `beforeForward`), it finds the browser the arm
 * launched (`chromium.ts` logs every launch), connects to its DevTools port, and records the
 * page the agent works on: a JPEG screenshot of its viewport, its URL and title, and the start of
 * its text. A request is the moment the agent stops to ask the model, so each look is the page
 * as the model is about to decide on it, as Online-Mind2Web's trajectory screenshots are, and
 * the last one is the page the agent gave its final answer on.
 *
 * It connects with a separate DevTools client and enables no domain on the page; the text is read
 * in an isolated world the page's scripts cannot see.
 *
 * Which page: the agent's working page, chosen by one rule for every arm (`agentPage`). Only web
 * pages count: an `about:`, `chrome:`, `data:` or extension page, a worker, or a page on the
 * reserved `.invalid` domain (Quiet's evidence encoder, `https://encoder.invalid/`) is never the
 * agent's. A direct tool loop can name the page its last tool used, so a popup's late redirect
 * cannot steal the capture. Otherwise, among the web pages, the one last opened or navigated, as Chrome reports
 * every target's creation and URL changes to a browser-level client. Focus says nothing here:
 * Patchright shows every page as visible and focused, and browser-use's `switch_tab` and
 * browser-use-pi's `tabs.get` attach to a tab without bringing it to the front.
 */
import { readFile, stat, writeFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import type { PageLook } from "./blocking";

/** One look at the agent's page, at a model request. */
export type Look = PageLook & {
  /** The proxy's sequence number of the request it was taken at. */
  request: number;
  at: string;
  /** The screenshot's file under the run's trace directory, when one was taken. */
  screenshot?: string;
  /** The URLs of the other page targets open at the look, which the rule passed over. */
  others?: string[];
  error?: string;
  /** Whether the arm identified its working page or the navigation fallback chose it. */
  selection?: "tool" | "navigation";
};

const LOOK_TIMEOUT_MS = 8_000;
const COMMAND_TIMEOUT_MS = 5_000;
/** Text kept per look: enough to recognise a bot check, not a copy of the page. */
const TEXT_CHARACTERS = 2_000;
/** Chrome for Testing's profile when a launcher passes no `--user-data-dir`. */
const DEFAULT_PROFILE = "Library/Application Support/Google/Chrome for Testing";

type TargetInfo = { targetId: string; type: string; url: string; title: string };
/** A page target and when the agent last opened or navigated it, in the observer's own order. */
type TrackedPage = TargetInfo & { activity: number };

/** Why a page target is not the agent's working page, or undefined when it can be. */
export function notAgentPage(url: string): string | undefined {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return "not a web page";
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return "not a web page";
  // RFC 6761 reserves `.invalid`: it never resolves, so no site the agent visits is on it.
  if (parsed.hostname === "invalid" || parsed.hostname.endsWith(".invalid")) return "a helper page";
  return undefined;
}

/**
 * The agent's working page among the open page targets: the web page it most recently opened or
 * navigated, unless the tool loop identified a still-open working page. Undefined with no web page.
 */
export function agentPage<T extends { url: string; activity: number; targetId?: string }>(
  pages: Iterable<T>,
  selected?: { url: string; targetId?: string },
) {
  const candidates = [...pages];
  if (selected) {
    const matches = candidates.filter(
      (page) =>
        !notAgentPage(page.url) &&
        (selected.targetId ? page.targetId === selected.targetId : page.url === selected.url),
    );
    if (matches.length) return agentPage(matches);
  }
  let chosen: T | undefined;
  for (const page of candidates)
    if (!notAgentPage(page.url) && (!chosen || page.activity > chosen.activity)) chosen = page;
  return chosen;
}

/** A DevTools protocol client over one WebSocket, with flattened sessions. */
class Cdp {
  #next = 0;
  readonly #pending = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (error: Error) => void }
  >();
  readonly #listeners = new Map<string, ((params: unknown) => void)[]>();

  private constructor(readonly socket: WebSocket) {
    socket.addEventListener("message", (event) => {
      const message = z
        .object({
          id: z.number().optional(),
          method: z.string().optional(),
          params: z.unknown().optional(),
          result: z.unknown().optional(),
          error: z.object({ message: z.string() }).optional(),
        })
        .parse(JSON.parse(String(event.data)));
      if (message.id !== undefined) {
        const pending = this.#pending.get(message.id);
        this.#pending.delete(message.id);
        if (message.error) pending?.reject(new Error(message.error.message));
        else pending?.resolve(message.result);
      } else if (message.method)
        for (const listener of this.#listeners.get(message.method) ?? []) listener(message.params);
    });
    socket.addEventListener("close", () => {
      for (const pending of this.#pending.values())
        pending.reject(new Error("The DevTools connection closed."));
      this.#pending.clear();
    });
  }

  static async open(url: string) {
    const socket = new WebSocket(url);
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error("DevTools did not accept a connection.")),
        COMMAND_TIMEOUT_MS,
      );
      socket.addEventListener("open", () => (clearTimeout(timer), resolve()));
      socket.addEventListener(
        "error",
        () => (clearTimeout(timer), reject(new Error(`Cannot connect to ${url}.`))),
      );
    });
    return new Cdp(socket);
  }

  get open() {
    return this.socket.readyState === WebSocket.OPEN;
  }

  on(method: string, listener: (params: unknown) => void) {
    this.#listeners.set(method, [...(this.#listeners.get(method) ?? []), listener]);
  }

  send(method: string, params: Record<string, unknown> = {}, sessionId?: string) {
    const id = ++this.#next;
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new Error(`${method} timed out.`));
      }, COMMAND_TIMEOUT_MS);
      this.#pending.set(id, {
        resolve: (value) => (clearTimeout(timer), resolve(value)),
        reject: (error) => (clearTimeout(timer), reject(error)),
      });
      this.socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  }

  close() {
    this.socket.close();
  }
}

const targetInfo = z
  .object({ targetId: z.string(), type: z.string(), url: z.string(), title: z.string() })
  .loose();

/** A browser launch as the wrapper logged it. */
type Launch = { pid: number; profile: string; startedAt: number };

function launchesIn(log: string): Launch[] {
  return log
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [pid, home, profile, startedAt] = line.split("\t");
      return {
        pid: Number(pid),
        profile: profile || join(home ?? "", DEFAULT_PROFILE),
        startedAt: Number(startedAt),
      };
    });
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

export class BrowserObserver {
  readonly looks: Look[] = [];
  #cdp: Cdp | undefined;
  #launch: Launch | undefined;
  /** Open page targets, each with its latest activity. */
  readonly #targets = new Map<string, TrackedPage>();
  #activity = 0;
  #selected: { url: string; targetId?: string } | undefined;
  #logOffset = 0;

  constructor(
    private readonly launchLog: string,
    private readonly traceDirectory: string,
  ) {}

  /** A direct loop knows which page its last tool used; popup redirects do not change it. */
  selectPage(page: { url: string; targetId?: string }) {
    this.#selected = page;
  }

  /** Only browsers launched from now on belong to this run. */
  async start() {
    this.#logOffset = (await readFile(this.launchLog, "utf8").catch(() => "")).length;
  }

  /** The newest live browser this run launched, connected. */
  async #connect() {
    const log = (await readFile(this.launchLog, "utf8").catch(() => "")).slice(this.#logOffset);
    const launch = launchesIn(log)
      .filter((candidate) => alive(candidate.pid))
      .at(-1);
    if (!launch) {
      this.#cdp?.close();
      this.#cdp = undefined;
      return undefined;
    }
    if (this.#cdp?.open && this.#launch?.pid === launch.pid) return this.#cdp;
    this.#cdp?.close();
    this.#targets.clear();
    const portFile = join(launch.profile, "DevToolsActivePort");
    // A profile reused from an earlier launch keeps its old file until Chrome writes a new one.
    if ((await stat(portFile)).mtimeMs < (launch.startedAt - 1) * 1000)
      throw new Error("The browser has not opened its DevTools port yet.");
    const [port, path] = (await readFile(portFile, "utf8")).trim().split("\n");
    const cdp = await Cdp.open(`ws://127.0.0.1:${port}${path}`);
    cdp.on("Target.targetCreated", (params) => this.#track(params));
    cdp.on("Target.targetInfoChanged", (params) => this.#track(params));
    cdp.on("Target.targetDestroyed", (params) => {
      this.#targets.delete(z.object({ targetId: z.string() }).parse(params).targetId);
    });
    await cdp.send("Target.setDiscoverTargets", { discover: true });
    this.#cdp = cdp;
    this.#launch = launch;
    return cdp;
  }

  /**
   * Keeps a page target's URL and title, and counts its creation and every change of its URL as
   * activity. Other changes (a title, or a client attaching, as each look does) are not.
   */
  #track(params: unknown) {
    const info = targetInfo.parse(z.object({ targetInfo: z.unknown() }).parse(params).targetInfo);
    if (info.type !== "page") return;
    const { targetId, type, url, title } = info;
    const known = this.#targets.get(targetId);
    if (!known)
      this.#targets.set(targetId, { targetId, type, url, title, activity: ++this.#activity });
    else {
      if (known.url !== url) known.activity = ++this.#activity;
      Object.assign(known, { url, title });
    }
  }

  /** Looks at the agent's page now, for the model request numbered `request`. */
  async look(request: number) {
    const look: Look = { request, at: new Date().toISOString(), url: "", title: "" };
    try {
      await Promise.race([
        this.#take(look),
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error("The look timed out.")), LOOK_TIMEOUT_MS),
        ),
      ]);
    } catch (error) {
      look.error = error instanceof Error ? error.message : String(error);
    }
    this.looks.push(look);
    return look;
  }

  async #take(look: Look) {
    const cdp = await this.#connect();
    if (!cdp) throw new Error("No browser is running yet.");
    // Discovery events can trail a tab the agent just opened: ask for the current list too.
    const { targetInfos } = z
      .object({ targetInfos: z.array(z.unknown()) })
      .parse(await cdp.send("Target.getTargets"));
    const current = new Set<string>();
    for (const info of targetInfos) {
      this.#track({ targetInfo: info });
      current.add(targetInfo.parse(info).targetId);
    }
    for (const id of this.#targets.keys()) if (!current.has(id)) this.#targets.delete(id);
    const target = agentPage(this.#targets.values(), this.#selected);
    const others = [...this.#targets.values()].filter((page) => page !== target);
    if (others.length) look.others = others.map((page) => page.url);
    if (!target) throw new Error("The browser has no web page open.");
    look.selection =
      this.#selected &&
      (this.#selected.targetId
        ? this.#selected.targetId === target.targetId
        : this.#selected.url === target.url)
        ? "tool"
        : "navigation";
    look.url = target.url;
    look.title = target.title;
    const { sessionId } = z
      .object({ sessionId: z.string() })
      .parse(await cdp.send("Target.attachToTarget", { targetId: target.targetId, flatten: true }));
    try {
      // The target's own title lags behind a navigation; the document's does not.
      const page = await this.#read(cdp, sessionId).catch(() => undefined);
      if (page) Object.assign(look, page);
      const shot = await this.#screenshot(cdp, sessionId);
      const directory = join(this.traceDirectory, "screenshots");
      await mkdir(directory, { recursive: true, mode: 0o700 });
      const name = `${String(this.looks.length + 1).padStart(4, "0")}-request-${look.request}.jpg`;
      await writeFile(join(directory, name), Buffer.from(shot, "base64"), { mode: 0o600 });
      look.screenshot = join("screenshots", name);
    } finally {
      await cdp.send("Target.detachFromTarget", { sessionId }).catch(() => {});
    }
  }

  /**
   * The viewport as a JPEG. Chrome refuses ("Unable to capture screenshot") until a page has
   * drawn its first frame, which on a loaded machine can trail its load: a few tries, then the
   * look keeps its URL, title and text without an image.
   */
  async #screenshot(cdp: Cdp, sessionId: string) {
    for (let attempt = 1; ; attempt++) {
      try {
        return z
          .object({ data: z.string() })
          .parse(
            await cdp.send("Page.captureScreenshot", { format: "jpeg", quality: 75 }, sessionId),
          ).data;
      } catch (error) {
        if (attempt >= 4) throw error;
        await new Promise((resolve) => setTimeout(resolve, 300 * attempt));
      }
    }
  }

  /** The document's URL, title and the start of its text, read in an isolated world. */
  async #read(cdp: Cdp, sessionId: string) {
    const tree = z
      .object({ frameTree: z.object({ frame: z.object({ id: z.string() }) }) })
      .parse(await cdp.send("Page.getFrameTree", {}, sessionId));
    const world = z
      .object({ executionContextId: z.number() })
      .parse(
        await cdp.send(
          "Page.createIsolatedWorld",
          { frameId: tree.frameTree.frame.id, worldName: "quiet-benchmark-observer" },
          sessionId,
        ),
      );
    const evaluated = z
      .object({
        result: z.object({
          value: z.object({ url: z.string(), title: z.string(), text: z.string() }),
        }),
      })
      .parse(
        await cdp.send(
          "Runtime.evaluate",
          {
            expression: `({ url: location.href, title: document.title, text: (document.body ? document.body.innerText : "").slice(0, ${TEXT_CHARACTERS}) })`,
            contextId: world.executionContextId,
            returnByValue: true,
          },
          sessionId,
        ),
      );
    return evaluated.result.value;
  }

  /** Disconnects; the looks stay in `looks` and in `looks.json` beside the screenshots. */
  async stop() {
    this.#cdp?.close();
    this.#cdp = undefined;
    await writeFile(
      join(this.traceDirectory, "looks.json"),
      JSON.stringify(this.looks, null, 2) + "\n",
      { mode: 0o600 },
    );
    return this.looks;
  }
}
