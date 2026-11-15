import type {
  DurableEntry,
  DurableInboxState,
  DurableLiveState,
} from "@quietlabs/durable-conversation/contracts";
import {
  parseAnswerContent,
  RELAYED_ANSWER_ENTRY,
  quietAskInputSchema,
  quietAskSchema,
  type QuietAsk,
} from "@quietlabs/contract";
import type { ChatAsk } from "@quietlabs/contract/conversation-view";
import { z } from "zod";

/**
 * Quiet's asks: each `ask_user` call, and each owner message that asks, as the chat shows them. An
 * ask is open until an owner input answers it, from the moment Quiet admits the answer: one still
 * waiting for the run to take it closes the ask as well, so the owner cannot answer it twice. Quiet waits on an open ask while an `ask_user_wait`
 * call runs for it (or for any ask), and once the run is no longer working, when nothing else is
 * left for it to do.
 */

/**
 * An ask as the chat shows it: the message it is asked with, and its state. `callId` is the
 * `ask_user` call that posted it, when a call did.
 */
export type AskRecord = { message: string; ask: ChatAsk; callId?: string };

const ASK_USER = "ask_user";
const ASK_USER_WAIT = "ask_user_wait";
const ASK_TOOLS = new Set([ASK_USER, ASK_USER_WAIT]);

const waitSchema = z.object({ ask: z.string().optional() });
const ownerAskSchema = z.object({
  content: z.string(),
  ask: quietAskSchema,
  askedBy: z.literal("t3").optional(),
  delivered: z.unknown().optional(),
});
/** A relayed ask that closed without the owner's answer, as T3 Code stopped waiting for it. */
const ASK_CLOSED = "quiet.ask-closed";
const askClosedSchema = z.object({ ask: z.string() });

/** The `ask_user_wait` calls the run is blocked in. */
export function runningAskWaits(live: Readonly<DurableLiveState> | undefined) {
  return (live?.tools ?? []).filter(
    (tool) => tool.name === ASK_USER_WAIT && tool.status !== "done",
  );
}

/**
 * The id an owner message that asks is known by: the id of the message it projects to, which is
 * the first message of its entry.
 */
export function askMessageId(entryId: number) {
  return `entry:${entryId}:0`;
}

/**
 * The ask an owner input answers and the owner's own words, read from the content of its user
 * message: the marker names the ask, and the rest is what the owner wrote.
 */
export function answeringOf(entry: DurableEntry): { ask: string; text: string } | undefined {
  if (entry.kind !== "pi.user" && entry.kind !== RELAYED_ANSWER_ENTRY) return undefined;
  for (const message of entry.model ?? []) {
    if (message.role !== "user") continue;
    const answer = parseAnswerContent(message.content);
    if (answer) return answer;
  }
  return undefined;
}

const writtenUserSchema = z.object({
  role: z.literal("user"),
  content: z.array(z.looseObject({ type: z.string(), text: z.string().optional() })),
});

/** The owner's answer to T3 Code's question that a queued write holds, if it is one. */
function writtenAnswer(
  entry: Extract<DurableInboxState["items"][number], { mode: "write" }>["entry"],
) {
  if (entry.kind !== RELAYED_ANSWER_ENTRY || !Array.isArray(entry.model)) return undefined;
  for (const message of entry.model) {
    const user = writtenUserSchema.safeParse(message);
    const answer = user.success ? parseAnswerContent(user.data.content) : undefined;
    if (answer) return answer;
  }
  return undefined;
}

/** An owner message that asks the owner and reads as a reply, rather than a delivered report. */
function askingOwner(entry: DurableEntry) {
  if (entry.kind !== "quiet.owner-message") return undefined;
  const owner = ownerAskSchema.safeParse(entry.data).data;
  return owner && owner.delivered === undefined ? owner : undefined;
}

/**
 * The id each `ask_user` call's ask is known by: the task of the call's tool result. A call whose
 * result is not in the entries yet has no id, so it is not answerable yet.
 */
function askTaskIds(entries: readonly DurableEntry[]) {
  const tasks = new Map<string, string>();
  for (const entry of entries) {
    if (entry.kind !== "pi.tool-result" || entry.byTaskId === undefined) continue;
    for (const message of entry.model ?? [])
      if (message.role === "toolResult" && message.toolName === ASK_USER)
        tasks.set(message.toolCallId, String(entry.byTaskId));
  }
  return tasks;
}

/**
 * What the asks of a conversation read from one entry: the `ask_user` and `ask_user_wait` calls
 * it made, their results, the owner messages that ask, and the owner's answers. Undefined when it
 * has none.
 */
export function askRecord(entry: DurableEntry): DurableEntry | undefined {
  if (entry.kind === ASK_CLOSED) return entry;
  if (entry.kind === "pi.user" || entry.kind === RELAYED_ANSWER_ENTRY)
    return answeringOf(entry) ? entry : undefined;
  if (entry.kind === "quiet.owner-message") return askingOwner(entry) ? entry : undefined;
  if (entry.kind === "pi.tool-result") {
    const model = (entry.model ?? []).filter(
      (message) => message.role === "toolResult" && message.toolName === ASK_USER,
    );
    return model.length ? { ...entry, model } : undefined;
  }
  if (entry.kind !== "pi.assistant") return undefined;
  const model = (entry.model ?? []).flatMap((message) => {
    if (message.role !== "assistant") return [];
    const content = message.content.filter(
      (part) => part.type === "toolCall" && ASK_TOOLS.has(part.name),
    );
    return content.length ? [{ ...message, content }] : [];
  });
  return model.length ? { ...entry, model } : undefined;
}

/**
 * The ids of the asks the entries hold: each owner message that asks, and each `ask_user` call
 * whose result is in the entries.
 */
export function askIdsOf(entries: readonly DurableEntry[]): string[] {
  const tasks = askTaskIds(entries);
  return entries.flatMap((entry) => {
    if (entry.kind === "quiet.owner-message")
      return askingOwner(entry) ? [askMessageId(entry.id)] : [];
    if (entry.kind !== "pi.assistant") return [];
    return (entry.model ?? []).flatMap((message) => {
      if (message.role !== "assistant") return [];
      return message.content.flatMap((part) => {
        const id =
          part.type === "toolCall" && part.name === ASK_USER ? tasks.get(part.id) : undefined;
        return id === undefined ? [] : [id];
      });
    });
  });
}

/**
 * The conversation's asks by id, from its entries and its live state. Each `ask_user` call whose
 * arguments are an ask and whose result is in the entries is one, and so is each owner message
 * that asks. An answer closes an ask that it names, in the entries or waiting in the inbox; an ask
 * is waited on while an `ask_user_wait` for it runs, or for any ask, or once the run has ended.
 */
export function askRecords(
  entries: readonly DurableEntry[],
  live: DurableLiveState | undefined,
  inbox?: Readonly<DurableInboxState>,
): Map<string, AskRecord> {
  const tasks = askTaskIds(entries);
  const asked: [
    string,
    { message: string; ask: QuietAsk & Pick<ChatAsk, "from">; callId?: string },
  ][] = [];
  const waits = new Map<string, unknown>();
  // Owner messages that ask: no ask_user_wait holds on them, so they are never waiting while a run works.
  const background = new Set<string>();
  const answered = new Set<string>();
  for (const item of inbox?.items ?? []) {
    // An answer to T3 Code's question waits as a write for the run's next boundary.
    const answer =
      item.mode === "write" ? writtenAnswer(item.entry) : parseAnswerContent(item.content);
    if (answer) answered.add(answer.ask);
  }
  for (const entry of entries) {
    const answer = answeringOf(entry);
    if (answer) {
      answered.add(answer.ask);
      continue;
    }
    if (entry.kind === ASK_CLOSED) {
      const closed = askClosedSchema.safeParse(entry.data);
      if (closed.success) answered.add(closed.data.ask);
      continue;
    }
    const owner = askingOwner(entry);
    if (owner) {
      const id = askMessageId(entry.id);
      background.add(id);
      const ask = owner.askedBy ? { ...owner.ask, from: owner.askedBy } : owner.ask;
      asked.push([id, { message: owner.content, ask }]);
      continue;
    }
    if (entry.kind !== "pi.assistant") continue;
    for (const message of entry.model ?? []) {
      if (message.role !== "assistant") continue;
      for (const call of message.content) {
        if (call.type !== "toolCall") continue;
        if (call.name === ASK_USER_WAIT) waits.set(call.id, call.arguments);
        if (call.name !== ASK_USER) continue;
        const input = quietAskInputSchema.safeParse(call.arguments);
        const id = tasks.get(call.id);
        if (!input.success || id === undefined) continue;
        const { message: text, ...ask } = input.data;
        asked.push([id, { message: text, ask, callId: call.id }]);
      }
    }
  }
  // A wait that names no ask, or one the entries do not hold yet, waits on every open ask.
  const waited = runningAskWaits(live).map(
    (tool) => waitSchema.safeParse(waits.get(tool.callId)).data?.ask,
  );
  const runActive = live?.run !== undefined;
  return new Map(
    asked.map(([id, { message, ask, callId }]): [string, AskRecord] => {
      const open = !answered.has(id);
      const waiting =
        open &&
        (!runActive ||
          (!background.has(id) && waited.some((named) => named === undefined || named === id)));
      const record: AskRecord = {
        message,
        ask: { ...ask, id, open, waiting: waiting ? true : undefined },
      };
      if (callId !== undefined) record.callId = callId;
      return [id, record];
    }),
  );
}
