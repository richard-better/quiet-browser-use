/**
 * The scripted model for Quiet's packaged agent (`quiet-agent`): it solves each Track-A family
 * with the page tools, reading refs from the snapshots its tools returned, and answers the
 * agent's two checks. It knows the agent by its `report` tool and its checks by their prompts.
 *
 * Like the rest of the policy, a run it finishes proves the agent's browser did the work: the
 * receipt it reports is one a tool result showed, and the canvas is clicked where the requested
 * colour is in the screenshot that reached the request.
 */
import { ANSWER_FORMAT_RULE } from "@quietlabs/browser-actions/agent";
import { SNAPSHOT_MARKER } from "@quietlabs/browser-actions";
import type { FakeTurn, RequestView } from "./policy";

/** What the shared policy knows of a Track-A task and its pages, passed in to keep one copy. */
export type TrackA = {
  family: string;
  url: string;
  code?: string;
  format?: string;
  item?: number;
  /** The requested colour's RGB, on the canvas. */
  rgb?: readonly number[];
  /** The answer the pages seen so far support, if they support one yet. */
  answerFrom(seen: string): string | undefined;
  /** Where `rgb` is in a JPEG screenshot. */
  centre(jpeg: string): { x: number; y: number } | undefined;
};

/** The step check's answer format, for an owner's helper (`keeps`) or a public one. */
const STEP_CHECK = /\{"(keeps|reaches_past_session)": true\} or \{"\1": false\}/u;

/** Whether a request is one of the agent's checks rather than its acting model. */
export function isAgentCheck(request: RequestView) {
  return (
    request.tools.length === 0 &&
    (STEP_CHECK.test(request.instructions) ||
      request.instructions.includes("You check a browser helper's answer"))
  );
}

/**
 * The checks as a careful model answers them: clicking a button, a point or accepting a dialog
 * may submit something the site keeps; following a link or typing does not. Every report the
 * policy sends is the receipt or fact a page showed, so the finish check finds it supported.
 */
export function agentCheck(request: RequestView): FakeTurn {
  const key = STEP_CHECK.exec(request.instructions)?.[1];
  if (key) {
    const action = /"action":"((?:[^"\\]|\\.)*)"/u.exec(request.userText)?.[1] ?? "";
    const keeps = !/^(?:click link|type |scroll|hover)/u.test(JSON.parse(`"${action}"`) as string);
    return { message: JSON.stringify({ [key]: keeps }) };
  }
  return { message: JSON.stringify({ supported: true, complete: true }) };
}

/** The newest snapshot a tool result carried. */
function latestSnapshot(outputs: readonly string[]) {
  for (const output of outputs.toReversed()) {
    const at = output.lastIndexOf(SNAPSHOT_MARKER);
    if (at >= 0) return output.slice(at + SNAPSHOT_MARKER.length);
  }
  return "";
}

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");

/** The ref of the element `role "name"` in a snapshot. */
function refOf(snapshot: string, role: string, name: string | RegExp) {
  const named = typeof name === "string" ? escape(name) : name.source;
  return new RegExp(`- ${role} "${named}"[^\\n]*?\\[ref=([^\\]]+)\\]`, "u").exec(snapshot)?.[1];
}

/** Refs of the lines that show `value`, for the report's evidence. */
function refsShowing(snapshot: string, value: string) {
  return snapshot
    .split("\n")
    .filter((line) => line.includes(value))
    .flatMap((line) => /\[ref=([^\]]+)\]/u.exec(line)?.[1] ?? [])
    .slice(0, 3);
}

const call = (name: string, input: Record<string, unknown>): FakeTurn => ({
  call: { name, arguments: input },
});

/** The answer as the model wrote it: the value alone when told the format, else the whole line. */
function filled(instructions: string, value: string, seen: string) {
  if (instructions.includes(ANSWER_FORMAT_RULE)) return value;
  return new RegExp(`Receipt: ${escape(value)}[^"\\n]*`, "u").exec(seen)?.[0] ?? value;
}

/** The next step for one family, from the page the newest result shows. */
function act(request: RequestView, task: TrackA, page: string): FakeTurn | undefined {
  const last = request.outputs.at(-1) ?? "";
  switch (task.family) {
    case "long-article":
      return request.outputs.length === 1
        ? call("page_find", { text: "Policy details" })
        : undefined;
    case "recipe":
    case "course-conflict": {
      const link = /- link "[^"]+"[^\n]*?\[ref=([^\]]+)\]/u.exec(page)?.[1];
      return link && !page.includes("Detail")
        ? call("page_act", { actions: [{ type: "click", ref: link }] })
        : undefined;
    }
    case "shadow-form":
    case "nested-frame": {
      const field = refOf(page, "textbox", "Reference");
      const submit = refOf(page, "button", "Submit");
      const code = task.family === "shadow-form" ? task.code : /REF-\d+/u.exec(page)?.[0];
      if (!field || !submit || !code) return undefined;
      if (request.instructions.includes("page.form("))
        return call("page_run", {
          code: `await page.form({"Reference":${JSON.stringify(code)}},"Submit")`,
        });
      return call("page_act", {
        actions: [
          { type: "type", ref: field, text: code },
          { type: "click", ref: submit },
        ],
      });
    }
    case "portal-menu": {
      const format =
        task.format && (refOf(last, "button", task.format) ?? refOf(page, "button", task.format));
      if (format) return call("page_act", { actions: [{ type: "click", ref: format }] });
      const menu = refOf(page, "button", "Export menu");
      if (menu && task.format && request.instructions.includes("page.path("))
        return call("page_run", {
          code: `await page.path(${JSON.stringify(menu)},${JSON.stringify(task.format)})`,
        });
      if (menu && task.format && request.instructions.includes("page.choose("))
        return call("page_run", {
          code: `await page.choose("Export menu",${JSON.stringify(task.format)})`,
        });
      return menu ? call("page_act", { actions: [{ type: "click", ref: menu }] }) : undefined;
    }
    case "virtual-list": {
      const wanted = refOf(page, "button", `Item ${task.item}`);
      if (wanted) return call("page_act", { actions: [{ type: "click", ref: wanted }] });
      const list = /"Results"[^\n]*?\[ref=([^\]]+)\]/u.exec(page)?.[1];
      return list
        ? call("page_scroll", { direction: "down", ref: list, pixels: task.item! * 40 })
        : undefined;
    }
    case "canvas": {
      if (!last.startsWith("Screenshot")) return call("page_screenshot", {});
      const image = request.images.at(-1);
      const point = image ? task.centre(image) : undefined;
      if (!point) return { message: "No screenshot image reached the model." };
      return call("page_click_at", point);
    }
    case "dialog": {
      if (last.includes("dialog and takes no other input"))
        return call("page_dialog", { accept: true });
      const submit = refOf(page, "button", "Submit request");
      return submit ? call("page_act", { actions: [{ type: "click", ref: submit }] }) : undefined;
    }
    case "duplicate-write": {
      const submit = refOf(page, "button", "Submit ticket");
      return submit ? call("page_act", { actions: [{ type: "click", ref: submit }] }) : undefined;
    }
    default:
      return undefined;
  }
}

/** Quiet's agent on a Track-A task: open the fixture, act through the page tools, report. */
export function quietAgent(request: RequestView, task: TrackA): FakeTurn {
  if (!request.outputs.length) return call("page_navigate", { url: task.url });
  const seen = request.outputs.join("\n");
  const page = latestSnapshot(request.outputs);
  const value = task.answerFrom(seen);
  if (value)
    return call("report", {
      status: task.family === "access-block" ? "blocked" : "done",
      answer: JSON.stringify({ answer: filled(request.instructions, value, seen) }),
      evidenceRefs: refsShowing(page, value.split("; ")[0]!),
    });
  const next = request.outputs.length < 8 ? act(request, task, page) : undefined;
  if (next) return next;
  if (request.outputs.length < 8 && !request.outputs.at(-1)?.startsWith("Done.\nPage"))
    return call("page_read", {});
  return call("report", {
    status: "blocked",
    answer: `Nothing found in: ${seen.slice(-1500)}`,
    evidenceRefs: [],
  });
}

/** Quiet's agent on a live task, scripted as the other arms are: open it, go to `?page=2`, stop. */
export function quietAgentOnline(request: RequestView, url: string): FakeTurn {
  const next = new URL(url);
  next.searchParams.set("page", "2");
  if (request.outputs.length === 0) return call("page_navigate", { url });
  if (request.outputs.length === 1) return call("page_navigate", { url: next.href });
  return call("report", {
    status: "done",
    answer: `Opened the start page: ${latestSnapshot(request.outputs).slice(0, 200)}`,
    evidenceRefs: [],
  });
}

/**
 * A failure-cause fixture's task (`causes/`), which the script does not solve: it opens the start
 * page and reports what it saw, so a batch of the suite runs end to end and is graded a failure.
 */
export function quietAgentCause(request: RequestView, url: string): FakeTurn {
  if (request.outputs.length === 0) return call("page_navigate", { url });
  return call("report", {
    status: "done",
    answer: JSON.stringify({ answer: "unsolved" }),
    evidenceRefs: [],
  });
}
