import { z } from "zod";

/** Argument names that address a person or channel. */
export const TOOL_RECIPIENT_KEYS = [
  "to",
  "recipient",
  "recipients",
  "cc",
  "bcc",
  "email",
  "channel",
  "chat_id",
];

export type QuietToolEffect =
  | "local-read"
  | "local-write"
  /** The owner's durable memory or one of their own skills (#100). */
  | "memory-write"
  | "execute"
  /** Sends something to a person or channel outside the runtime. */
  | "communicate"
  /** Changes state on a remote system without addressing a person. */
  | "mutate-remote"
  /** Reads from a remote system and brings external content into the run. */
  | "fetch"
  | "control-release"
  | "unknown";

const argumentRecord = z.record(z.string(), z.json());
type ArgumentRecord = z.infer<typeof argumentRecord>;
type ArgumentValue = ArgumentRecord[string];

/** Factual metadata shared by classification, recovery and owner-facing descriptions.
 * Missing provenance means external; missing replay means no keyed replay guarantee.
 * Dynamic remote-read and disclosure declarations remain runtime-owned.
 */
export type ToolEffectDescriptor = {
  readonly effect: QuietToolEffect;
  readonly resolveEffect?: (params: ArgumentRecord) => QuietToolEffect;
  readonly provenance?: "trusted-store";
  readonly replay?: "keyed";
  readonly description?:
    | { readonly kind: "phrase"; readonly text: string }
    | {
        readonly kind:
          | "email-send"
          | "integration"
          | "command"
          | "write"
          | "edit"
          | "calendar-add"
          | "calendar-change"
          | "calendar-delete";
      };
};

const TOOL_EFFECT_DESCRIPTORS = new Map<string, ToolEffectDescriptor>(
  Object.entries({
    agent_payment_fill: {
      effect: "mutate-remote",
      description: { kind: "phrase", text: "working on a payment" },
    },
    agent_payment_request: {
      effect: "mutate-remote",
      replay: "keyed",
      description: { kind: "phrase", text: "working on a payment" },
    },
    agent_payment_request_approval: {
      effect: "mutate-remote",
      description: { kind: "phrase", text: "working on a payment" },
    },
    agent_payment_status: {
      effect: "mutate-remote",
      description: { kind: "phrase", text: "working on a payment" },
    },
    ask_user: { effect: "unknown", provenance: "trusted-store", replay: "keyed" },
    ask_user_wait: { effect: "unknown", provenance: "trusted-store", replay: "keyed" },
    background_task_start: { effect: "unknown", replay: "keyed" },
    bash: { effect: "execute", description: { kind: "command" } },
    browser_accounts: { effect: "local-read", provenance: "trusted-store" },
    browser_act: {
      effect: "mutate-remote",
      description: { kind: "phrase", text: "working in the browser" },
    },
    browser_authenticate: {
      effect: "mutate-remote",
      description: { kind: "phrase", text: "signing in to a site" },
    },
    browser_handoff: { effect: "control-release" },
    browser_observe: { effect: "local-read" },
    browser_open: { effect: "fetch" },
    browser_procedure: {
      effect: "unknown",
      resolveEffect: procedureEffect,
      provenance: "trusted-store",
    },
    browser_reclaim: { effect: "local-read" },
    browser_release: { effect: "mutate-remote" },
    browser_run: {
      effect: "mutate-remote",
      description: { kind: "phrase", text: "working in the browser" },
    },
    browser_tabs: { effect: "local-read", provenance: "trusted-store" },
    coding_agent: { effect: "local-write", resolveEffect: codingAgentEffect },
    conversation_forget: {
      effect: "local-write",
      provenance: "trusted-store",
      description: { kind: "phrase", text: "forgetting a conversation" },
    },
    recall_open: { effect: "local-read", provenance: "trusted-store" },
    recall: { effect: "local-read", provenance: "trusted-store" },
    document_read: { effect: "local-read", provenance: "trusted-store" },
    edit: { effect: "local-write", description: { kind: "edit" } },
    find: { effect: "local-read" },
    goal_complete: { effect: "unknown", replay: "keyed" },
    goal_set: { effect: "unknown", replay: "keyed" },
    goal_update: { effect: "unknown", replay: "keyed" },
    grep: { effect: "local-read" },
    image_generate: { effect: "local-write" },
    integration_call: {
      effect: "mutate-remote",
      resolveEffect: integrationEffect,
      description: { kind: "integration" },
    },
    integration_connect: { effect: "unknown", replay: "keyed" },
    integration_result_read: { effect: "local-read" },
    integration_tools: { effect: "local-read" },
    ls: { effect: "local-read" },
    mail_investigation: { effect: "local-write", resolveEffect: mailInvestigationEffect },
    // Compiled from the owner's sources, so what it returns stays external evidence.
    memory_page_read: { effect: "local-read" },
    memory_page_search: { effect: "local-read" },
    memory_questions: { effect: "local-read" },
    memory_read: { effect: "local-read", provenance: "trusted-store" },
    memory_remove: {
      effect: "memory-write",
      resolveEffect: memoryRemovalEffect,
      provenance: "trusted-store",
      description: { kind: "phrase", text: "updating its memory" },
    },
    investigation_question: {
      effect: "memory-write",
      provenance: "trusted-store",
    },
    memory_question_asked: {
      effect: "memory-write",
      provenance: "trusted-store",
      description: { kind: "phrase", text: "updating its memory" },
    },
    memory_update: {
      effect: "memory-write",
      provenance: "trusted-store",
      description: { kind: "phrase", text: "updating its memory" },
    },
    message_user: { effect: "unknown", replay: "keyed" },
    now_organize: { effect: "local-write", replay: "keyed" },
    now_publish: { effect: "local-write", replay: "keyed" },
    now_read: { effect: "local-read" },
    plan: { effect: "unknown", replay: "keyed" },
    process_kill: {
      effect: "local-write",
      description: { kind: "phrase", text: "stopping a background command" },
    },
    process_output: { effect: "local-read" },
    process_poll: { effect: "local-read" },
    quiet_finding_record: { effect: "local-write", replay: "keyed" },
    quiet_findings_list: { effect: "local-read" },
    quiet_responsibility: {
      effect: "local-write",
      resolveEffect: responsibilityEffect,
      provenance: "trusted-store",
      replay: "keyed",
      description: { kind: "phrase", text: "changing a responsibility" },
    },
    quiet_schedule: {
      effect: "unknown",
      resolveEffect: scheduleEffect,
      provenance: "trusted-store",
      replay: "keyed",
      description: { kind: "phrase", text: "changing a scheduled task" },
    },
    react_to_message: { effect: "unknown", replay: "keyed" },
    read: { effect: "local-read" },
    request_network_access: { effect: "fetch" },
    responsibility_report: { effect: "local-write", replay: "keyed" },
    scratch_append: { effect: "local-write", replay: "keyed" },
    scratch_list: { effect: "local-read" },
    scratch_read: { effect: "local-read" },
    scratch_write: { effect: "local-write", replay: "keyed" },
    send_to_thread: { effect: "unknown", replay: "keyed" },
    skill_manage: {
      effect: "memory-write",
      provenance: "trusted-store",
      description: { kind: "phrase", text: "changing a skill" },
    },
    skill_propose: { effect: "local-write", replay: "keyed" },
    skill_view: { effect: "local-read", provenance: "trusted-store" },
    skills_list: { effect: "local-read", provenance: "trusted-store" },
    steering_acknowledge: { effect: "unknown", replay: "keyed" },
    thread_handoff: { effect: "local-write", replay: "keyed" },
    thread_message: { effect: "local-write", replay: "keyed" },
    thread_report: { effect: "unknown", replay: "keyed" },
    thread_scratch_read: { effect: "local-read" },
    thread_start: {
      effect: "local-write",
      replay: "keyed",
      description: { kind: "phrase", text: "starting a helper" },
    },
    thread_wait: { effect: "unknown", replay: "keyed" },
    todo_update: { effect: "unknown", replay: "keyed" },
    tool_search: { effect: "local-read", provenance: "trusted-store" },
    user_calendar_calendars: { effect: "local-read" },
    user_calendar_create_event: {
      effect: "mutate-remote",
      replay: "keyed",
      description: { kind: "calendar-add" },
    },
    user_calendar_delete_event: {
      effect: "mutate-remote",
      description: { kind: "calendar-delete" },
    },
    user_calendar_query: { effect: "local-read" },
    user_calendar_refresh: { effect: "fetch" },
    user_calendar_update_event: {
      effect: "mutate-remote",
      description: { kind: "calendar-change" },
    },
    user_email_accounts: { effect: "local-read", provenance: "trusted-store" },
    user_email_archive: {
      effect: "mutate-remote",
      replay: "keyed",
      description: { kind: "phrase", text: "archiving email" },
    },
    user_email_attachment: { effect: "fetch" },
    user_email_draft: {
      effect: "mutate-remote",
      replay: "keyed",
      description: { kind: "phrase", text: "saving an email draft" },
    },
    user_email_label: {
      effect: "mutate-remote",
      replay: "keyed",
      description: { kind: "phrase", text: "labelling email" },
    },
    user_email_read: { effect: "local-read" },
    user_email_reply_context: { effect: "local-read" },
    user_email_search: { effect: "local-read" },
    investigation_mail_search: { effect: "local-read" },
    investigation_mail_read: { effect: "local-read" },
    investigation_calendar_search: { effect: "local-read" },
    investigation_calendar_read: { effect: "local-read" },
    investigation_notion_search: { effect: "local-read" },
    investigation_notion_read: { effect: "local-read" },
    investigation_activity_search: { effect: "local-read" },
    investigation_activity_read: { effect: "local-read" },
    investigation_count: { effect: "local-read" },
    user_email_send: {
      effect: "communicate",
      replay: "keyed",
      description: { kind: "email-send" },
    },
    user_email_thread: { effect: "local-read" },
    user_email_trash: {
      effect: "mutate-remote",
      replay: "keyed",
      description: { kind: "phrase", text: "moving email to Trash" },
    },
    user_email_unsubscribe: {
      effect: "communicate",
      replay: "keyed",
      description: { kind: "phrase", text: "unsubscribing from a mailing list" },
    },
    web_extract: { effect: "fetch" },
    web_search: { effect: "fetch" },
    write: { effect: "local-write", description: { kind: "write" } },
  }),
);

const UNKNOWN_TOOL_EFFECT: ToolEffectDescriptor = { effect: "unknown" };

/** Unknown names, including object prototype properties, keep the conservative fallback. */
export function toolEffectDescriptor(toolName: string): ToolEffectDescriptor {
  return TOOL_EFFECT_DESCRIPTORS.get(toolName) ?? UNKNOWN_TOOL_EFFECT;
}

/** The effect class of one tool call, from its name and, for a few tools, its arguments. */
export function toolEffect(toolName: string, params: ArgumentValue): QuietToolEffect {
  const descriptor = toolEffectDescriptor(toolName);
  if (!descriptor.resolveEffect) return descriptor.effect;
  const record = argumentRecord.safeParse(params);
  return descriptor.resolveEffect(record.success ? record.data : {});
}

function mailInvestigationEffect(params: ArgumentRecord): QuietToolEffect {
  return params.action === "status" ? "local-read" : "local-write";
}

function codingAgentEffect(params: ArgumentRecord): QuietToolEffect {
  if (params.action === "status") return "local-read";
  // Publishing reaches GitHub; a T3 run delegates execution to the owner's own machine.
  return params.action === "publish" || (params.action === "run" && params.agent === "t3")
    ? "mutate-remote"
    : "local-write";
}

function responsibilityEffect(params: ArgumentRecord): QuietToolEffect {
  return params.action === "list" ? "local-read" : "local-write";
}

function scheduleEffect(params: ArgumentRecord): QuietToolEffect {
  return params.action === "list" ? "local-read" : "unknown";
}

function procedureEffect(params: ArgumentRecord): QuietToolEffect {
  if (params.operation === "lookup") return "local-read";
  return params.operation === "record" ? "local-write" : "unknown";
}

function memoryRemovalEffect(params: ArgumentRecord): QuietToolEffect {
  // Deleting conversations reaches beyond memory documents and keeps ordinary write approval.
  return Array.isArray(params.conversationIDs) && params.conversationIDs.length > 0
    ? "local-write"
    : "memory-write";
}

function integrationEffect(params: ArgumentRecord): QuietToolEffect {
  return recipientsIn(params).length ? "communicate" : "mutate-remote";
}

function recipientsIn(record: ArgumentRecord) {
  return toolArgumentEntries(record).flatMap(([key, value]) =>
    TOOL_RECIPIENT_KEYS.includes(key.toLowerCase()) ? argumentStrings(value) : [],
  );
}

/** Nested argument objects flattened to their leaf keys, one level of arrays included. */
export function toolArgumentEntries(record: ArgumentRecord, depth = 0): [string, ArgumentValue][] {
  const entries: [string, ArgumentValue][] = [];
  for (const [key, value] of Object.entries(record)) {
    entries.push([key, value]);
    const nested = argumentRecord.safeParse(value);
    if (nested.success && depth < 3) entries.push(...toolArgumentEntries(nested.data, depth + 1));
  }
  return entries;
}

const stringList = z.union([z.string(), z.array(z.string().or(z.unknown()))]);

/** A string or list of strings in an argument, trimmed; anything else reads as none. */
export function argumentStrings(value: ArgumentValue): string[] {
  const parsed = stringList.safeParse(value);
  if (!parsed.success) return [];
  const items = Array.isArray(parsed.data) ? parsed.data : [parsed.data];
  return items.flatMap((item) => {
    const text = z.string().safeParse(item);
    return text.success ? [text.data.trim()] : [];
  });
}
