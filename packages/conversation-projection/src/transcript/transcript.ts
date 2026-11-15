/* eslint-disable anti-slop/no-runtime-typeof -- These projections narrow schema-validated JsonValue data without recursively validating and cloning it again. */
import {
  jsonValueSchema,
  messageText,
  type ChatMessage,
  type JsonValue,
} from "../messages/messages";
import { interAgentReplySender, userMessagePresentation } from "../messages/presentation";
import { quietAskInputSchema } from "@quietlabs/contract";
import { browserDetailsSchema } from "@quietlabs/contract/browser-evidence";
import { z } from "zod";
import type {
  ChangedFile,
  FileEditDisplay,
  QuietToolBlock,
  QuietToolView,
  QuietTranscriptEntry,
  QuietTranscriptProjection,
  NormalizedToolCall,
  ToolActivityOverride,
  ToolRenderKind,
  ToolResultDisplay,
  ToolSearchHit,
  TranscriptPlanStep,
} from "./types";

const finiteNumberSchema = z.union([
  z.number().finite(),
  z.string().trim().min(1).transform(Number).pipe(z.number().finite()),
]);
const toolResultEventSchema = z.object({
  event_type: z.literal("tool_complete"),
  name: z.string(),
  tid: z.string().optional(),
  preview: z.string().optional(),
  is_error: z.boolean().optional(),
  browser: browserDetailsSchema.optional(),
});

export function normalizeToolCalls(events: NonNullable<ChatMessage["tool_calls"]>) {
  const calls: NormalizedToolCall[] = [];
  for (const [index, event] of events.entries()) {
    const call = normalizeToolCall(event, index);
    const matchingIndex = call.id
      ? calls.findIndex((candidate) => candidate.id === call.id)
      : calls.findIndex(
          (candidate) =>
            !candidate.id && !candidate.completed && candidate.name === call.name && call.completed,
        );
    if (matchingIndex < 0) calls.push(call);
    else {
      const existing = calls[matchingIndex];
      if (existing) calls[matchingIndex] = mergeToolCall(existing, call);
    }
  }
  return calls;
}

export function toolArgumentRows(args?: Record<string, JsonValue>) {
  return Object.entries(args ?? {})
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, value]) => ({ key, value: toolDisplayText(value) }));
}

export function toolResultDisplay(call: NormalizedToolCall): ToolResultDisplay | undefined {
  const preview = call.preview?.trim();
  if (!preview) return undefined;
  const parsed = parseNestedJson(preview);
  const parsedText = parsed === undefined ? undefined : readableResultText(parsed, call.name);
  const text = parsedText?.trim() || preview;
  return {
    text,
    monospaced: isTerminalTool(call.name) || text.includes("\n") || parsedText !== undefined,
  };
}

export function toolStatusDetail(call: NormalizedToolCall) {
  if (call.failed) return "Failed";
  if (!call.completed) return "Running";
  return call.duration === undefined ? "Completed" : `Completed in ${call.duration.toFixed(1)}s`;
}

function toolViewStatus(call: NormalizedToolCall): QuietToolView["status"] {
  if (call.failed) return "error";
  return call.completed ? "success" : "pending";
}

export function buildQuietToolView(call: NormalizedToolCall): QuietToolView {
  return {
    args: toolArgumentRows(call.args),
    call,
    result: toolResultDisplay(call),
    searchHits: toolSearchHits(call),
    status: toolViewStatus(call),
    statusDetail: toolStatusDetail(call),
    title: toolDisplayTitle(call),
  };
}

export function projectQuietToolBlocks(
  events: NonNullable<ChatMessage["tool_calls"]> | undefined,
): QuietToolBlock[] {
  const blocks: QuietToolBlock[] = [];
  for (const call of normalizeToolCalls(events ?? [])) {
    const kind = toolRenderKind(call);
    if (kind === "silent") continue;
    if (kind === "activity") {
      const previous = blocks.at(-1);
      const view = buildQuietToolView(call);
      if (previous?.kind === "activity") {
        previous.views.push(view);
        previous.summary = summarizeToolRun(
          previous.views.map((item) => item.call),
          previous.views.some((item) => item.status === "pending"),
        );
      } else {
        blocks.push({ kind, summary: view.title, views: [view] });
      }
      continue;
    }
    if (kind === "ask") {
      blocks.push({ call, kind });
      continue;
    }
    if (kind === "file_edit") {
      blocks.push({ call, display: fileEditDisplay(call), kind });
      continue;
    }
    if (kind === "image") {
      blocks.push({ call, kind, path: generatedImagePath(call) });
      continue;
    }
  }
  return blocks;
}

/** The runtime's label for a settled memory or skill write (#100), and the call it becomes. */
const MEMORY_WRITE_LABELS = {
  "Memory updated": "memory_updated",
  "Skill saved": "skill_saved",
} as const;

function projectPolicyActivity(message: ChatMessage): ChatMessage {
  if (message.role !== "system") return message;
  const match =
    /^(?:Policy (approved|denied)|(Memory updated|Skill saved)): ([^\n]+)(?:\n([\s\S]*))?$/.exec(
      messageText(message),
    );
  if (!match) return message;
  const memoryLabel = match[2];
  const title = match[3]!;
  const approvalId = message.authorship?.trigger_id;
  // A relaxed-smart denial that told the owner afterwards reads differently from an ordinary
  // one: it is not asking anything, it already happened and the owner is being informed.
  const notified = message.approval_policy?.disposition === "notify";
  const args: JsonValue = Object.assign(
    { title },
    approvalId ? { approvalId } : null,
    notified ? { notified: true, reason: message.approval_policy?.reason ?? "" } : null,
  );
  return {
    ...message,
    role: "assistant",
    content: "",
    tool_calls: [
      {
        name:
          memoryLabel === "Memory updated" || memoryLabel === "Skill saved"
            ? MEMORY_WRITE_LABELS[memoryLabel]
            : `policy_${match[1]}`,
        args,
        result: match[4] ?? "",
        status: match[1] === "denied" ? "failed" : "completed",
      },
    ],
  };
}

/** A message that is pure reasoning: no visible text, tool calls, or attachments of its own. */
function isReasoningOnlyMessage(message: ChatMessage) {
  return (
    message.role === "assistant" &&
    Boolean(message.reasoning) &&
    !messageText(message).trim() &&
    !message.tool_calls?.length &&
    !message.attachments?.length
  );
}

/**
 * Merges adjacent reasoning-only messages from the same run into one, so a thread stored with
 * one row per streamed reasoning token (a token-level model, before #146's runtime fix) still
 * renders as a single reasoning block, matching what the runtime now persists directly.
 */
function mergeAdjacentReasoning(messages: ChatMessage[]): ChatMessage[] {
  const merged: ChatMessage[] = [];
  for (const message of messages) {
    const previous = merged[merged.length - 1];
    if (
      previous &&
      isReasoningOnlyMessage(previous) &&
      isReasoningOnlyMessage(message) &&
      previous.run_id !== undefined &&
      previous.run_id === message.run_id
    ) {
      merged[merged.length - 1] = {
        ...previous,
        reasoning: (previous.reasoning ?? "") + (message.reasoning ?? ""),
        timestamp: message.timestamp ?? previous.timestamp,
      };
      continue;
    }
    merged.push(message);
  }
  return merged;
}

export function projectQuietTranscript(
  messages: ChatMessage[],
  options: { settled: boolean; groupActivities?: boolean; showPolicyApprovals?: boolean },
): QuietTranscriptProjection {
  messages = mergeAdjacentReasoning(messages);
  const hiddenApprovalIndexes = new Set(
    messages.flatMap((message, index) =>
      options.showPolicyApprovals === false &&
      message.role === "system" &&
      messageText(message).startsWith("Policy approved:")
        ? [index]
        : [],
    ),
  );
  messages = messages.map(projectPolicyActivity);
  const activity = groupToolActivities(
    messages.filter((_, index) => !hiddenApprovalIndexes.has(index)),
    options.groupActivities,
  );
  const visible = messages.flatMap((message, rawIndex) => {
    if (hiddenApprovalIndexes.has(rawIndex)) return [];
    if (["tool", "tool_result", "function"].includes(message.role ?? ""))
      return message.reactions?.length ? [{ message, rawIndex }] : [];
    const activityOverride = activity.get(message);
    const calls = normalizeToolCalls(
      activityOverride === undefined ? (message.tool_calls ?? []) : (activityOverride ?? []),
    );
    const reactionOnly =
      calls.length > 0 && calls.every((call) => call.name === "react_to_message" && !call.failed);
    if (
      (reactionOnly || activityOverride === null) &&
      !messageText(message).trim() &&
      !message.reasoning &&
      !message.reasoning_details &&
      !message.attachments?.length &&
      !message.reactions?.length
    )
      return [];
    return [{ message, rawIndex }];
  });
  const visibleMessages = visible.map((entry) => entry.message);
  const toolEventsOf = (message: ChatMessage) => {
    const events = activity.get(message);
    return events === undefined ? message.tool_calls : (events ?? undefined);
  };
  // The turn's edits land in its work before the reply, which is a message of its own, so the
  // summary on the last entry gathers them from everything since the owner's last message.
  const turnStart = visibleMessages.findLastIndex((message) => message.role === "user") + 1;
  const turnToolEvents = visibleMessages
    .slice(turnStart)
    .flatMap((message) => toolEventsOf(message) ?? []);
  // A memory update has no files, so the turn's file summary stays on the message before it.
  const lastChangedFilesIndex = visible.findLastIndex(({ message }) => !message.memory_update);
  const entries = visible.map(({ message, rawIndex }, visibleIndex): QuietTranscriptEntry => {
    const toolEvents = toolEventsOf(message);
    const calls = normalizeToolCalls(toolEvents ?? []);
    const generatedImagePaths = calls.flatMap((call) => {
      const path = generatedImagePath(call);
      return path ? [path] : [];
    });
    const replyToAgent = interAgentReplySender(visibleMessages, visibleIndex);
    const changedFiles =
      options.settled && visibleIndex === lastChangedFilesIndex
        ? changedFilesFromToolCalls(turnToolEvents)
        : [];
    const entry: QuietTranscriptEntry = {
      changedFiles,
      generatedImagePaths,
      message,
      rawIndex,
      tools: projectQuietToolBlocks(toolEvents),
      visibleIndex,
    };
    if (replyToAgent) entry.replyToAgent = replyToAgent;
    if (message.role === "user")
      entry.userPresentation = userMessagePresentation(messageText(message), message.authorship);
    return entry;
  });
  return { entries, plan: latestTranscriptPlanSteps(messages) };
}

/**
 * Tools whose own title already names the step factually and specifically, so it wins over the
 * agent's label: searches name the query, reads and browser steps the site, helper steps the
 * helper, skill steps the skill.
 */
const TEMPLATE_TITLED_TOOLS = new Set([
  "web_search",
  "web_extract",
  "browser_manage",
  "browser_observe",
  "thread_start",
  "thread_wait",
  "thread_message",
  "thread_stop",
  "thread_report",
  "threads_list",
  "skill_view",
  "skill_manage",
]);
const LABEL_LIMIT = 80;

/**
 * The few words the agent gave a call as its display name (#277), or undefined when it gave none
 * or the tool's own title reads better. A label is the agent's claim about the call, so it only
 * ever names a step; approvals never read it.
 */
export function toolLabel(call: NormalizedToolCall) {
  if (TEMPLATE_TITLED_TOOLS.has(call.name) || call.name.startsWith("page_")) return undefined;
  const label = call.args?.label;
  if (typeof label !== "string") return undefined;
  const text = label.replace(/\s+/g, " ").trim();
  if (!text) return undefined;
  return text.length > LABEL_LIMIT ? `${text.slice(0, LABEL_LIMIT - 1).trimEnd()}…` : text;
}

export function toolDisplayTitle(call: NormalizedToolCall) {
  if (call.name === "memory_updated" || call.name === "skill_saved") {
    const title = firstString(call.args?.title) ?? "the owner's memory";
    return `${call.name === "memory_updated" ? "Memory updated" : "Skill saved"}: ${title}`;
  }
  if (call.name === "policy_approved" || call.name === "policy_denied") {
    const title = firstString(call.args?.title) ?? "Tool execution";
    // A relaxed-smart denial already happened; the owner is being told, not asked, so it reads
    // differently from an ordinary "Policy denied" card.
    if (call.name === "policy_denied" && call.args?.notified === true)
      return `Needed you, told afterwards: ${title}`;
    return `${call.name === "policy_approved" ? "Policy approved" : "Policy denied"}: ${title}`;
  }
  const agentLabel = toolLabel(call);
  if (agentLabel) return agentLabel;
  const pending = !call.completed;
  const args = call.args ?? {};
  const context = firstString(args.context, args.preview)?.trim();
  if (call.name === "read") {
    const path = firstString(args.path, args.file, args.filepath)?.trim();
    const basename = path?.replaceAll("\\", "/").split("/").filter(Boolean).at(-1);
    const target = context || basename || path;
    const verb = pending ? "Reading" : "Read";
    return target ? `${verb} ${target}` : `${verb} file`;
  }
  if (call.name === "web_extract") {
    const target = urlDisplayTarget(firstString(args.url, args.target));
    const verb = pending ? "Reading" : "Read";
    return target ? `${verb} ${target}` : `${verb} webpage`;
  }
  if (call.name === "web_search") {
    const query = firstString(args.search_term, args.query, args.context)?.trim();
    const verb = pending ? "Searching" : "Searched";
    return query ? `${verb} “${compactToolTitle(query)}”` : `${verb} the web`;
  }
  if (call.name === "bash") {
    const command = firstString(args.command)?.trim();
    const action = pending ? "Running" : "Ran";
    return command ? `${action} ${compactToolTitle(command, 100)}` : `${action} command`;
  }
  const label = call.name.replaceAll("_", " ").trim();
  return label ? label[0]!.toUpperCase() + label.slice(1) : "Tool";
}

export function toolSearchHits(call: NormalizedToolCall, limit = 6): ToolSearchHit[] {
  if (call.name !== "web_search" || call.failed || !call.preview) return [];
  const values = collectSearchResultValues(parseNestedJson(call.preview));
  return values
    .flatMap((value): ToolSearchHit[] => {
      const row = asObject(value);
      if (!row) return [];
      const title = firstString(row.title, row.name)?.trim();
      const url = firstString(row.url, row.href, row.link)?.trim();
      const snippet = firstString(row.snippet, row.description, row.body)?.trim();
      if (!title && !url) return [];
      const hit: ToolSearchHit = {};
      if (title) hit.title = title;
      if (url) hit.url = url;
      if (snippet) hit.snippet = snippet;
      return [hit];
    })
    .slice(0, Math.max(0, limit));
}

function summarizeToolRun(calls: NormalizedToolCall[], live: boolean) {
  type Category = "edit" | "explore" | "run" | "other";
  const categories: Category[] = ["edit", "explore", "run", "other"];
  const byCategory = new Map<Category, NormalizedToolCall[]>();
  for (const call of calls) {
    const category = toolRunCategory(call.name);
    const group = byCategory.get(category);
    if (group) group.push(call);
    else byCategory.set(category, [call]);
  }
  const narrating = live ? (calls.find((call) => !call.completed) ?? calls.at(-1)) : undefined;
  const liveCategory = narrating ? toolRunCategory(narrating.name) : undefined;
  const clauses = categories.flatMap((category) => {
    const group = byCategory.get(category);
    if (!group) return [];
    const present = category === liveCategory;
    const copy = toolRunCategoryCopy(category, present);
    const target = group.length === 1 ? toolRunTarget(group[0]!) : undefined;
    const text =
      target && (present || category !== "run")
        ? `${copy.verb} ${target}`
        : `${copy.verb} ${group.length} ${group.length === 1 ? copy.singular : copy.plural}`;
    return [text];
  });
  return clauses
    .map((clause, index) => (index ? clause[0]!.toLowerCase() + clause.slice(1) : clause))
    .join(", ");
}

export function generatedImagePath(call: NormalizedToolCall) {
  if (call.name !== "image_generate" || !call.completed || call.failed || !call.preview) return;
  const result = asObject(parseNestedJson(call.preview));
  if (!result || result.success === false) return;
  return firstString(result.host_image, result.image)?.trim() || undefined;
}

export function fileEditDisplay(call: NormalizedToolCall): FileEditDisplay | undefined {
  if (!isFileEditToolName(call.name)) return undefined;
  const result = asObject(parseNestedJson(call.preview ?? ""));
  const rawDiff = firstString(result?.inline_diff, result?.diff)?.trim();
  if (!rawDiff) return undefined;
  const diff = rawDiff;
  let added = 0;
  let removed = 0;
  for (const line of diff.split("\n")) {
    if (line.startsWith("+") && !line.startsWith("+++")) added += 1;
    else if (line.startsWith("-") && !line.startsWith("---")) removed += 1;
  }
  const path =
    firstString(call.args?.path, call.args?.file, call.args?.filepath) ??
    firstString(result?.path, result?.file, result?.filepath, result?.resolved_path) ??
    "Changed file";
  return { added, diff, path, removed };
}

/** Consolidates the landed file edits in one assistant turn, in first-touched order. */
function changedFilesFromToolCalls(
  events: NonNullable<ChatMessage["tool_calls"]> | undefined,
): ChangedFile[] {
  const changed = new Map<string, ChangedFile>();
  for (const call of normalizeToolCalls(events ?? [])) {
    if (!call.completed || call.failed) continue;
    const edit = fileEditDisplay(call);
    if (!edit) continue;
    const existing = changed.get(edit.path);
    if (existing) {
      existing.added += edit.added;
      existing.removed += edit.removed;
      continue;
    }
    changed.set(edit.path, {
      added: edit.added,
      name: edit.path.replaceAll("\\", "/").split("/").filter(Boolean).at(-1) || edit.path,
      path: edit.path,
      removed: edit.removed,
    });
  }
  return [...changed.values()];
}

export function toolRenderKind(call: NormalizedToolCall): ToolRenderKind {
  // An ask is a chat message; an ask_user call whose arguments are not an ask shows as an activity.
  if (call.name === "ask_user" && quietAskInputSchema.safeParse(call.args).success) return "ask";
  if (call.name === "image_generate") return "image";
  if (isFileEditToolName(call.name)) return "file_edit";
  if (call.name === "plan" || (call.name === "react_to_message" && !call.failed)) return "silent";
  return "activity";
}

export function latestTranscriptPlanSteps(messages: ChatMessage[]) {
  return recordedTranscriptPlanSteps(messages) ?? [];
}

/** The plan steps the latest `plan` call left, or undefined when no message called it. */
export function recordedTranscriptPlanSteps(
  messages: ChatMessage[],
): TranscriptPlanStep[] | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (!message?.tool_calls?.length) continue;
    const plan = normalizeToolCalls(message.tool_calls).find((call) => call.name === "plan");
    if (!plan) continue;
    const direct = plan.args?.plan;
    const result = asObject(parseNestedJson(plan.preview ?? ""))?.plan;
    let values: JsonValue[] = [];
    if (Array.isArray(direct)) values = direct;
    else if (Array.isArray(result)) values = result;
    return values.flatMap((value, planIndex): TranscriptPlanStep[] => {
      const item = asObject(value);
      const content = item ? firstString(item.content, item.text)?.trim() : undefined;
      const rawStatus = item ? firstString(item.status) : undefined;
      const status = transcriptPlanStatus(rawStatus);
      return content ? [{ content, id: firstString(item?.id) ?? `plan-${planIndex}`, status }] : [];
    });
  }
  return undefined;
}

function transcriptPlanStatus(value?: string): TranscriptPlanStep["status"] {
  if (value === "cancelled") return "cancelled";
  if (value === "completed") return "completed";
  if (value === "in_progress") return "in_progress";
  return "pending";
}

export function stripGeneratedImageEchoes(text: string, paths: string[]) {
  if (!paths.length) return text;
  let visible = text.replace(/!\[[^\]\n]*\]\([^)\n]*\)/g, "");
  for (const path of paths) visible = visible.replaceAll(`MEDIA:${path}`, "").replaceAll(path, "");
  return visible
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
}

export function groupToolActivities(messages: ChatMessage[], groupActivities = true) {
  const overrides = new Map<ChatMessage, ToolActivityOverride>();
  const turns: { userAnchor?: ChatMessage; turn: ChatMessage[] }[] = [];
  let index = 0;
  while (index < messages.length) {
    let userAnchor: ChatMessage | undefined;
    if (messages[index]?.role === "user") {
      userAnchor = messages[index];
      index += 1;
    }
    const turn: ChatMessage[] = [];
    while (index < messages.length && messages[index]?.role !== "user") {
      const message = messages[index];
      if (message) turn.push(message);
      index += 1;
    }
    turns.push({ userAnchor, turn });
  }
  // An owner message or a notice can arrive while a tool still runs; its result, written after
  // that message, still belongs with the call that started it.
  const callTurns = new Map<string, number>();
  turns.forEach(({ turn }, turnIndex) => {
    for (const message of turn) {
      if (message.role !== "assistant" || !message.tool_calls?.length) continue;
      for (const call of normalizeToolCalls(message.tool_calls))
        if (call.id) callTurns.set(call.id, turnIndex);
    }
  });
  turns.forEach(({ turn }, turnIndex) => {
    const moves = turn.flatMap((message) => {
      if (!["tool", "tool_result", "function"].includes(message.role ?? "")) return [];
      const home = callTurns.get(message.tool_call_id ?? message.tool_use_id ?? "");
      return home === undefined || home === turnIndex ? [] : [{ message, home }];
    });
    for (const { message, home } of moves) {
      turn.splice(turn.indexOf(message), 1);
      turns[home]!.turn.push(message);
    }
  });

  for (const { userAnchor, turn } of turns) {
    const resultMessages = turn.filter((message) =>
      ["tool", "tool_result", "function"].includes(message.role ?? ""),
    );
    const groups: ChatMessage[][] = [];
    let group: ChatMessage[] = [];
    const flush = () => {
      if (group.length) groups.push(group);
      group = [];
    };
    for (const message of turn) {
      if (message.role === "assistant" && message.tool_calls?.length) {
        group.push(message);
        if (!groupActivities) flush();
        continue;
      }
      if (
        message.role === "assistant" &&
        (Boolean(chatMessageText(message)?.trim()) || Boolean(message.reasoning?.trim()))
      )
        flush();
    }
    flush();

    if (!groups.length && resultMessages.length) {
      const anchor =
        turn.find((message) => !["tool", "tool_result", "function"].includes(message.role ?? "")) ??
        userAnchor;
      if (anchor)
        overrides.set(
          anchor,
          resultMessages.map((message) => toolResultEvent(message)),
        );
      continue;
    }

    let fallbackResultIndex = 0;
    for (const activityMessages of groups) {
      const anchor = activityMessages[0];
      if (!anchor) continue;
      const events = activityMessages.flatMap((message) => message.tool_calls ?? []);
      const startedCalls = normalizeToolCalls(events).filter(
        (call) =>
          call.name !== "policy_approved" &&
          call.name !== "policy_denied" &&
          call.name !== "memory_updated" &&
          call.name !== "skill_saved",
      );
      const matchedResults = resultMessages.filter((message) => {
        const resultID = message.tool_call_id ?? message.tool_use_id ?? message.message_id;
        return resultID ? startedCalls.some((call) => call.id === resultID) : false;
      });
      if (!matchedResults.length && groups.length === 1) {
        matchedResults.push(...resultMessages.slice(fallbackResultIndex));
        fallbackResultIndex = resultMessages.length;
      }
      if (!groupActivities && !matchedResults.length && startedCalls.length) {
        const unkeyedResults = resultMessages.filter(
          (message) => !message.tool_call_id && !message.tool_use_id && !message.message_id,
        );
        matchedResults.push(
          ...unkeyedResults.slice(fallbackResultIndex, fallbackResultIndex + startedCalls.length),
        );
        fallbackResultIndex += matchedResults.length;
      }
      for (const [resultIndex, message] of matchedResults.entries()) {
        const matching =
          startedCalls.find(
            (call) =>
              call.id &&
              [message.tool_call_id, message.tool_use_id, message.message_id].includes(call.id),
          ) ?? startedCalls[resultIndex];
        events.push(toolResultEvent(message, matching));
      }
      if (activityMessages.length < 2 && !matchedResults.length) continue;
      overrides.set(anchor, events);
      for (const message of activityMessages.slice(1)) overrides.set(message, null);
    }
  }
  return overrides;
}

function toolResultEvent(
  message: ChatMessage,
  matching?: NormalizedToolCall,
): z.infer<typeof toolResultEventSchema> {
  const event: z.infer<typeof toolResultEventSchema> = {
    event_type: "tool_complete",
    name: message.name ?? matching?.name ?? "Tool",
  };
  const toolID = message.tool_call_id ?? message.tool_use_id ?? matching?.id;
  const preview = chatMessageText(message);
  if (toolID) event.tid = toolID;
  if (preview) event.preview = preview;
  if (message.is_error !== undefined) event.is_error = message.is_error;
  if (message.browser) event.browser = message.browser;
  return event;
}

function chatMessageText(message: ChatMessage) {
  if (typeof message.content === "string") return message.content;
  if (!Array.isArray(message.content)) return undefined;
  const values = message.content.flatMap((item) => {
    const itemText = stringValue(item);
    if (itemText !== undefined) return [itemText];
    const object = asObject(item);
    const text = object ? firstString(object.text, object.content, object.message) : undefined;
    return text ? [text] : [];
  });
  return values.join("\n") || undefined;
}

function normalizeToolCall(value: JsonValue, index: number): NormalizedToolCall {
  const text = stringValue(value);
  if (text !== undefined) {
    return {
      name: text.split(/\s|\(/, 1)[0] || "Tool",
      preview: text,
      failed: false,
      completed: true,
    };
  }
  const object = deepestToolObject(value);
  if (!object) return { name: `Tool ${index + 1}`, failed: false, completed: true };
  const functionObject = asObject(object.function);
  const name =
    firstString(object.name, object.tool_name, object.tool, functionObject?.name) || "Tool";
  const eventType = firstString(object.event_type, object.event, object.type)?.toLowerCase() ?? "";
  const status = firstString(object.status)?.toLowerCase() ?? "";
  const transportFailed =
    object.is_error === true || Boolean(object.error) || status === "failed" || status === "error";
  const args = normalizeArgs(object.args ?? object.arguments ?? functionObject?.arguments);
  const previewValue =
    object.preview ??
    object.snippet ??
    object.result ??
    object.output ??
    object.content ??
    object.message;
  const preview = previewString(previewValue);
  const result = asObject(parseNestedJson(preview ?? ""));
  const failed = toolResultFailed(result, transportFailed);
  const completed =
    failed ||
    eventType.includes("complete") ||
    ["completed", "complete", "success", "succeeded", "done"].includes(status) ||
    "snippet" in object ||
    (eventType === "" && ("preview" in object || "duration" in object));
  const duration = numericValue(object.duration);
  const browser = browserDetailsSchema.safeParse(object.browser).data;
  return {
    id: firstString(object.tid, object.id, object.tool_call_id, object.tool_use_id, object.call_id),
    name,
    args,
    preview,
    duration,
    browser,
    failed,
    completed,
  };
}

function toolResultFailed(result: Record<string, JsonValue> | undefined, transportFailed: boolean) {
  if (transportFailed) return true;
  if (!result) return false;
  if (result.success === false || result.ok === false || result.error != null) return true;
  const status = firstString(result.status)?.toLowerCase();
  if (status && /\b(error|failed|failure)\b/.test(status)) return true;
  return false;
}

function deepestToolObject(value: JsonValue): Record<string, JsonValue> | undefined {
  let current = asObject(value);
  for (let depth = 0; current && depth < 4; depth += 1) {
    if (
      ["name", "tool_name", "tool", "args", "arguments", "preview", "snippet", "tid"].some(
        (key) => key in current!,
      )
    ) {
      return current;
    }
    const nested = ["data", "tool_call", "toolCall", "call", "payload"]
      .map((key) => asObject(current?.[key]))
      .find(Boolean);
    if (!nested) return current;
    current = nested;
  }
  return current;
}

function mergeToolCall(existing: NormalizedToolCall, update: NormalizedToolCall) {
  return {
    id: update.id ?? existing.id,
    name: update.name === "Tool" ? existing.name : update.name,
    args: update.args ?? existing.args,
    preview: update.preview ?? existing.preview,
    duration: update.duration ?? existing.duration,
    browser: update.browser ?? existing.browser,
    failed: existing.failed || update.failed,
    completed: existing.completed || update.completed,
  };
}

function normalizeArgs(value: JsonValue | undefined) {
  const text = stringValue(value);
  if (text !== undefined) {
    try {
      return asObject(jsonValueSchema.parse(JSON.parse(text)));
    } catch {
      return undefined;
    }
  }
  return asObject(value);
}

function readableResultText(value: JsonValue, toolName: string): string | undefined {
  if (typeof value === "string") {
    const normalized = normalizeDisplayString(value);
    const nested = parseNestedJson(normalized);
    return nested === undefined
      ? normalized.trim() || undefined
      : readableResultText(nested, toolName);
  }
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (value === null) return undefined;
  if (Array.isArray(value)) {
    const textValues = value.map((item) => {
      const object = asObject(item);
      return object ? firstString(object.text, object.content, object.message) : undefined;
    });
    if (textValues.length && textValues.every(Boolean)) return textValues.join("\n");
    return toolDisplayText(value);
  }

  const object = value;

  if (
    isTerminalTool(toolName) ||
    ["output", "stdout", "stderr", "exit_code", "exitCode"].some((key) => key in object)
  ) {
    const sections: string[] = [];
    const output = firstString(object.output, object.stdout);
    if (output) sections.push(normalizeDisplayString(output));
    const stderr = firstString(object.stderr);
    if (stderr) sections.push(normalizeDisplayString(stderr));
    if (object.error != null) sections.push(`Error: ${toolDisplayText(object.error)}`);
    const exitCode = numericValue(object.exit_code ?? object.exitCode);
    if (exitCode !== undefined && (exitCode !== 0 || !sections.length)) {
      sections.push(`Exit code: ${Math.trunc(exitCode)}`);
    }
    if (sections.length) return sections.join("\n");
  }

  for (const key of [
    "result",
    "results",
    "preview",
    "content",
    "text",
    "message",
    "summary",
    "data",
    "items",
  ]) {
    if (object[key] == null) continue;
    const text = readableResultText(object[key], toolName);
    if (text?.trim()) return text;
  }
  if (object.error != null) return `Error: ${toolDisplayText(object.error)}`;
  return Object.keys(object).length ? toolDisplayText(object) : undefined;
}

function toolDisplayText(value: JsonValue, indentation = 0): string {
  const indent = " ".repeat(indentation);
  if (value === null) return `${indent}null`;
  if (typeof value === "string") {
    return normalizeDisplayString(value)
      .split("\n")
      .map((line) => `${indent}${line}`)
      .join("\n");
  }
  if (typeof value === "number" || typeof value === "boolean") return `${indent}${value}`;
  if (Array.isArray(value)) {
    if (!value.length) return `${indent}[]`;
    return value
      .map((item) => {
        if (isInlineValue(item)) return `${indent}- ${inlineValue(item)}`;
        return `${indent}-\n${toolDisplayText(item, indentation + 2)}`;
      })
      .join("\n");
  }
  if (!Object.keys(value).length) return `${indent}{}`;
  return Object.entries(value)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, item]) =>
      isInlineValue(item)
        ? `${indent}${key}: ${inlineValue(item)}`
        : `${indent}${key}:\n${toolDisplayText(item, indentation + 2)}`,
    )
    .join("\n");
}

function isInlineValue(value: JsonValue) {
  const text = stringValue(value);
  const object = asObject(value);
  return (
    value === null ||
    typeof value === "number" ||
    typeof value === "boolean" ||
    (text !== undefined && !normalizeDisplayString(text).includes("\n")) ||
    (Array.isArray(value) && !value.length) ||
    (object !== undefined && !Object.keys(object).length)
  );
}

function inlineValue(value: JsonValue) {
  if (Array.isArray(value)) return "[]";
  if (asObject(value) !== undefined) return "{}";
  return String(value);
}

const parsedToolResults = new Map<string, JsonValue | undefined>();
const MAX_PARSED_TOOL_RESULT_CHARACTERS = 4 * 1024 * 1024;
const MAX_PARSED_TOOL_RESULTS = 256;
let parsedToolResultCharacters = 0;

function parseNestedJson(text: string): JsonValue | undefined {
  if (parsedToolResults.has(text)) {
    const cached = parsedToolResults.get(text);
    parsedToolResults.delete(text);
    parsedToolResults.set(text, cached);
    return cached;
  }
  const parsed = decodeNestedJson(text);
  if (text.length > MAX_PARSED_TOOL_RESULT_CHARACTERS) return parsed;
  while (
    parsedToolResults.size >= MAX_PARSED_TOOL_RESULTS ||
    parsedToolResultCharacters + text.length > MAX_PARSED_TOOL_RESULT_CHARACTERS
  ) {
    const oldest = parsedToolResults.keys().next().value;
    if (oldest === undefined) break;
    parsedToolResults.delete(oldest);
    parsedToolResultCharacters -= oldest.length;
  }
  parsedToolResults.set(text, parsed);
  parsedToolResultCharacters += text.length;
  return parsed;
}

function decodeNestedJson(text: string): JsonValue | undefined {
  let current: JsonValue = text.trim();
  for (let depth = 0; depth < 4; depth += 1) {
    const stringCurrent = stringValue(current);
    if (stringCurrent === undefined) return current;
    try {
      current = jsonValueSchema.parse(JSON.parse(stringCurrent));
    } catch {
      if (depth === 0 && stringCurrent.includes('\\"')) {
        try {
          current = jsonValueSchema.parse(JSON.parse(stringCurrent.replaceAll('\\"', '"')));
          continue;
        } catch {
          return undefined;
        }
      }
      return depth ? stringCurrent : undefined;
    }
  }
  return current;
}

function normalizeDisplayString(value: string) {
  return value
    .replaceAll("\r\n", "\n")
    .replaceAll("\\\\r\\\\n", "\n")
    .replaceAll("\\r\\n", "\n")
    .replaceAll("\\\\n", "\n")
    .replaceAll("\\n", "\n")
    .replaceAll("\\\\t", "\t")
    .replaceAll("\\t", "\t");
}

function collectSearchResultValues(value: JsonValue | undefined): JsonValue[] {
  if (Array.isArray(value)) return value;
  const record = asObject(value);
  if (!record) return [];
  for (const key of [
    "web",
    "results",
    "search_results",
    "sources",
    "web_sources",
    "items",
    "organic_results",
    "organic",
    "matches",
    "documents",
  ]) {
    const candidate = record[key];
    if (Array.isArray(candidate)) return candidate;
    if (asObject(candidate)) {
      const nested = collectSearchResultValues(candidate);
      if (nested.length) return nested;
    }
  }
  for (const key of ["data", "result", "output", "response", "payload"]) {
    const nested = collectSearchResultValues(record[key]);
    if (nested.length) return nested;
  }
  return [];
}

function compactToolTitle(value: string, max = 48) {
  const compact = value.replace(/\s+/g, " ").trim();
  return compact.length > max ? `${compact.slice(0, max - 1)}…` : compact;
}

function toolRunCategory(name: string): "edit" | "explore" | "run" | "other" {
  if (isFileEditToolName(name)) return "edit";
  if (name === "bash") return "run";
  if (
    ["ls", "read", "grep", "find", "web_extract", "web_search"].includes(name) ||
    name.startsWith("browser_")
  )
    return "explore";
  return "other";
}

function toolRunCategoryCopy(category: "edit" | "explore" | "run" | "other", present: boolean) {
  if (category === "edit")
    return { verb: present ? "Editing" : "Edited", singular: "file", plural: "files" };
  if (category === "explore")
    return { verb: present ? "Exploring" : "Explored", singular: "file", plural: "files" };
  if (category === "run")
    return { verb: present ? "Running" : "Ran", singular: "command", plural: "commands" };
  return { verb: present ? "Using" : "Used", singular: "tool", plural: "tools" };
}

function toolRunTarget(call: NormalizedToolCall) {
  const args = call.args ?? {};
  if (toolRunCategory(call.name) === "run")
    return compactToolTitle(firstString(args.context, args.command, args.code) ?? "", 100);
  const path = firstString(args.path, args.file, args.filepath);
  if (path) return path.replaceAll("\\", "/").split("/").filter(Boolean).at(-1);
  return firstString(args.query, args.url)?.trim();
}

function urlDisplayTarget(value?: string) {
  if (!value) return undefined;
  try {
    const url = new URL(value);
    return `${url.hostname}${url.pathname === "/" ? "" : url.pathname}`;
  } catch {
    return compactToolTitle(value);
  }
}

function isFileEditToolName(name: string) {
  return ["edit_file", "patch", "write_file"].includes(name);
}

function previewString(value: JsonValue | undefined) {
  if (value === undefined || value === null) return undefined;
  return stringValue(value) ?? JSON.stringify(value);
}

function firstString(...values: (JsonValue | undefined)[]) {
  return values.map(stringValue).find((value) => value !== undefined && Boolean(value.trim()));
}

function numericValue(value: JsonValue | undefined) {
  const result = finiteNumberSchema.safeParse(value);
  return result.success ? result.data : undefined;
}

function asObject(value: JsonValue | undefined): Record<string, JsonValue> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value : undefined;
}

function stringValue(value: JsonValue | undefined) {
  return typeof value === "string" ? value : undefined;
}

function isTerminalTool(name: string) {
  const normalized = name.toLowerCase();
  return ["terminal", "shell", "bash", "zsh", "command", "exec"].some((part) =>
    normalized.includes(part),
  );
}
