import { messageText, type ChatMessage, type MessageAuthorship } from "./messages";
import { z } from "zod";

function unquoteReference(value: string) {
  const trimmed = value.trim();
  const quote = trimmed[0];
  if (quote && quote === trimmed.at(-1) && ["`", '"', "'"].includes(quote)) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

export type MessageReferenceKind =
  | "file"
  | "folder"
  | "image"
  | "line"
  | "thread"
  | "terminal"
  | "tool"
  | "url";

export type MessageReferenceSegment =
  | { kind: "text"; text: string }
  | {
      kind: "reference";
      referenceKind: MessageReferenceKind;
      value: string;
    };

const MESSAGE_REFERENCE =
  /@(file|folder|url|image|tool|line|terminal|thread):(`[^`\n]+`|"[^"\n]+"|'[^'\n]+'|\S+)/g;
const messageReferenceKindSchema = z.enum([
  "file",
  "folder",
  "image",
  "line",
  "thread",
  "terminal",
  "tool",
  "url",
]);

export function messageReferenceSegments(value: string): MessageReferenceSegment[] {
  const segments: MessageReferenceSegment[] = [];
  let offset = 0;
  for (const match of value.matchAll(MESSAGE_REFERENCE)) {
    const index = match.index ?? 0;
    if (index > offset) segments.push({ kind: "text", text: value.slice(offset, index) });
    const referenceKind = match[1];
    const reference = match[2];
    const parsedKind = messageReferenceKindSchema.safeParse(referenceKind);
    if (parsedKind.success && reference) {
      segments.push({
        kind: "reference",
        referenceKind: parsedKind.data,
        value: unquoteReference(reference.replace(/[,.;!?]+$/, "")),
      });
      const punctuation = reference.match(/[,.;!?]+$/)?.[0];
      if (punctuation) segments.push({ kind: "text", text: punctuation });
    }
    offset = index + match[0].length;
  }
  if (offset < value.length) segments.push({ kind: "text", text: value.slice(offset) });
  return segments.length ? segments : [{ kind: "text", text: value }];
}

const PROCESS_NOTIFICATION = /^\[IMPORTANT:\s*(Background process [\s\S]*)\]$/;
const AGENT_MESSAGE =
  /^(?:Message from (?:🤖\s*)?([^:\n(]{1,64}?)(?:\s*\(@([a-z0-9][a-z0-9_-]{0,63})\))?:\s*|\[Message from agent '([^']{1,64})'\]\s*)([\s\S]*)$/u;

export type UserMessagePresentation =
  | { kind: "human" }
  | { body: string; kind: "quiet"; sender: string; triggerLabel?: string }
  | { kind: "hidden" }
  | { body: string; kind: "agent"; sender: string }
  | { detail: string; headline: string; kind: "process" };

/** Label the runtime writes on the composer turn a declined connect offer produces. */
const DECLINED_CONNECT_TURN = /^Declined connecting /;

export function userMessagePresentation(
  value: string,
  authorship?: MessageAuthorship,
): UserMessagePresentation {
  const text = value.trim();
  if (
    authorship?.actor === "quiet" &&
    authorship.trigger === "internal_event" &&
    (authorship.trigger_id?.startsWith("browser-resume:") ||
      authorship.trigger_label === "Browser control returned")
  ) {
    return { kind: "process", headline: "Browser control returned", detail: text };
  }
  // A labelled composer message is the owner's answer to a card (a skip or a connect outcome),
  // shown as a compact event rather than as something they typed. A declined connect offer has
  // no card or event worth showing, so the outcome turn stays invisible.
  if (
    authorship?.actor === "human" &&
    authorship.trigger === "composer" &&
    DECLINED_CONNECT_TURN.test(authorship.trigger_label?.trim() ?? "")
  ) {
    return { kind: "hidden" };
  }
  if (
    authorship?.actor === "human" &&
    authorship.trigger === "composer" &&
    authorship.trigger_label?.trim()
  ) {
    return { kind: "process", headline: authorship.trigger_label.trim(), detail: text };
  }
  if (authorship?.actor === "quiet") {
    return {
      kind: "quiet",
      sender: authorship.label?.trim() || "Quiet",
      body: text,
      triggerLabel: authorship.trigger_label?.trim(),
    };
  }
  if (authorship?.actor === "agent") {
    return {
      kind: "agent",
      sender: authorship.label?.trim() || authorship.actor_id?.trim() || "agent",
      body: text,
    };
  }
  const process = PROCESS_NOTIFICATION.exec(text);
  if (process) {
    const body = process[1] ?? "";
    const newline = body.indexOf("\n");
    return {
      kind: "process",
      headline: (newline < 0 ? body : body.slice(0, newline)).trim(),
      detail: newline < 0 ? "" : body.slice(newline + 1).trim(),
    };
  }
  const agent = AGENT_MESSAGE.exec(text);
  if (agent) {
    return {
      kind: "agent",
      sender: (agent[1] || agent[3] || "agent").trim(),
      body: (agent[4] || "").trim(),
    };
  }
  return { kind: "human" };
}

/** Mirrors Desktop's rule for collapsing an assistant reply inside an inter-agent exchange. */
export function interAgentReplySender(messages: ChatMessage[], assistantIndex: number) {
  if (messages[assistantIndex]?.role !== "assistant") return undefined;
  for (let index = assistantIndex - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (!message) continue;
    if (message.role === "assistant") return undefined;
    if (message.role !== "user") continue;
    const presentation = userMessagePresentation(messageText(message));
    return presentation.kind === "agent" ? presentation.sender : undefined;
  }
  return undefined;
}

/**
 * Labels the Runtime gives the notices it posts on its own (see AgentMessages in packages/runtime):
 * actions that needed the owner, a blocked exfiltration, a first-time destination, a paused task. They are
 * stored as assistant text so they surface the chat, but Quiet did not say them.
 */
const RUNTIME_NOTICE_LABELS: ReadonlySet<string> = new Set([
  "Needed you",
  "Exfiltration blocked",
  "New destination",
  "Task paused",
]);

/** How a context compaction reads as a system message: this line, then its summary. */
const CONTEXT_COMPACTION = "[Context compaction]\n";

/** A system message standing for a context compaction with `summary`. */
export function contextCompactionText(summary: string) {
  return `${CONTEXT_COMPACTION}${summary}`;
}

/** The summary of a context compaction message, or undefined for any other message. */
export function contextCompactionSummary(message: ChatMessage) {
  const text = message.role === "system" ? messageText(message) : "";
  return text.startsWith(CONTEXT_COMPACTION) ? text.slice(CONTEXT_COMPACTION.length) : undefined;
}

/** Whether a message is a Runtime notice to show as a notice row rather than Quiet's words. */
export function isRuntimeNotice(message: ChatMessage) {
  const authorship = message.authorship;
  return (
    message.role === "assistant" &&
    authorship?.actor === "agent" &&
    authorship.trigger === "internal_event" &&
    RUNTIME_NOTICE_LABELS.has(authorship.trigger_label ?? "")
  );
}

/** Prefix of the notice the runtime writes when a run fails; older notices lack `is_error`. */
const RUN_FAILURE = "The response failed:";

/**
 * The notice to show for a failed run, or undefined for any other message. A provider's error
 * page is markup for a browser, so only its status survives.
 */
export function runFailureNotice(message: ChatMessage) {
  const text = messageText(message).trim();
  if (!message.is_error && !text.startsWith(RUN_FAILURE)) return undefined;
  if (!/<!doctype html|<html[\s>]/iu.test(text)) return text;
  const reason = text.startsWith(RUN_FAILURE) ? text.slice(RUN_FAILURE.length).trim() : text;
  const status = /^\d{3}\b/u.exec(reason)?.[0];
  return `${RUN_FAILURE} the model provider answered ${status ? `${status} ` : ""}with an error page.`;
}

/** A notice shown as one system line: a short label, and its full words behind a tap. */
export type SystemNoticeLine = {
  kind: "fallback" | "failure" | "steer" | "command" | "notice";
  label: string;
  detail?: string;
};

const MODEL_FALLBACK =
  /^(?<failed>\S+) kept failing, so this continues on (?<next>\S+?)\.(?:\s+(?<reason>[\s\S]+))?$/u;
const SHORT_NOTICE = 48;

/**
 * How a notice from Quiet about its own work reads as a system line, like a context compaction:
 * a model switch, a failed response, a steer, a command's output or any other notice gets a
 * short label, and whatever does not fit in it opens under the line.
 */
export function systemNoticeLine(text: string, failed = false): SystemNoticeLine {
  const trimmed = text.trim();
  const fallback = MODEL_FALLBACK.exec(trimmed)?.groups;
  if (fallback) {
    const reason = fallback.reason?.trim();
    return {
      kind: "fallback",
      label: `Switched to ${fallback.next}`,
      detail: `${fallback.failed} kept failing.${reason ? `\n\n${reason}` : ""}`,
    };
  }
  const failure = runFailureNotice({ role: "system", content: trimmed, is_error: failed });
  if (failure) {
    const reason = failure.startsWith(RUN_FAILURE)
      ? failure.slice(RUN_FAILURE.length).trim()
      : failure;
    return { kind: "failure", label: "Response failed", detail: capitalized(reason) || undefined };
  }
  const steer = /^steer:([\s\S]+)$/u.exec(trimmed)?.[1];
  if (steer) return { kind: "steer", label: "Steered", detail: steer.trim() };
  const [, command, output] = /^slash:(\/[^\n]+)\n([\s\S]*)$/u.exec(trimmed) ?? [];
  if (command)
    return { kind: "command", label: command.trim(), detail: output?.trim() || undefined };
  if (!trimmed.includes("\n") && trimmed.length <= SHORT_NOTICE)
    return { kind: "notice", label: trimmed };
  const first = /^[^\n]*?[.!?](?=\s|$)/u.exec(trimmed)?.[0] ?? /^[^\n]*/u.exec(trimmed)?.[0] ?? "";
  const label =
    first.length <= SHORT_NOTICE ? first : `${first.slice(0, SHORT_NOTICE - 1).trimEnd()}…`;
  return { kind: "notice", label, detail: trimmed };
}

function capitalized(text: string) {
  return text.charAt(0).toUpperCase() + text.slice(1);
}
