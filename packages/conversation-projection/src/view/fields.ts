import type { QuietClientApproval, QuietClientThread } from "@quietlabs/contract";
import type {
  ChatHelper,
  ChatItem,
  ChatView,
  PendingApproval,
} from "@quietlabs/contract/conversation-view";
import { provenanceRuleText } from "../messages/provenance-rules";
import { queuedMessages } from "../snapshot/queued-messages";
import {
  runWaiting,
  durableThreadId,
  projectConversation,
  type ProjectionInput,
} from "../conversation/projection";
import { conversationAssignment, conversationChildren } from "../conversation/frame";
import type { ConversationTurn } from "./turns";

/**
 * The chat's fields beside its items, from the conversation's frame and its turns: what waits on
 * the owner, its run, helpers and settings.
 */
export function conversationFields(
  input: ProjectionInput,
  turns: readonly Pick<ConversationTurn, "run" | "plan" | "offers">[],
) {
  const { frame } = input;
  const projection = projectConversation({
    summary: input.summary,
    frame: frame && { ...frame, view: { ...frame.view, entries: [] } },
  });
  const { thread } = projection;
  const stopping = stoppable(input);
  const working = turns.at(-1)?.run;
  const fields: Omit<ChatView, "items"> = {
    resourceStopping: frame?.resourceStopping ? true : undefined,
    run: working && {
      id: working.id,
      status: frame ? runWaiting(frame) : "running",
      startedAt: working.startedAt,
    },
    approvals: some(
      projection.approvals.flatMap((approval) => {
        const target = projection.approvalTargets.get(approval.id);
        return approval.status === "pending" && target?.actionDigest
          ? [pendingApproval(approval, target.taskId, target.actionDigest)]
          : [];
      }),
    ),
    offers: some(
      projection.connectOffers.map((offer) => ({
        id: offer.id,
        integration: offer.integration,
        name: offer.name,
        description: offer.description,
        reason: offer.reason,
        after: turns.findLast((turn) => turn.offers[offer.toolCallId])?.offers[offer.toolCallId],
      })),
    ),
    queued: some(
      queuedMessages(thread).map((message) => ({
        id: message.runId,
        text: message.content,
        attachments: message.attachmentCount,
        steer: message.steer ? (true as const) : undefined,
      })),
    ),
    plan: some(turns.findLast((turn) => turn.plan !== undefined)?.plan ?? []),
    helpers: some(
      projection.children.flatMap((child) => chatHelper(child, stopping.get(child.id))),
    ),
    agent: frame
      ? { model: thread.model, reasoning: thread.reasoning, workspace: thread.workspace }
      : undefined,
  };
  const own = chatHelper(thread)[0];
  const assignment = frame ? conversationAssignment(frame) : undefined;
  if (own && thread.sourceId)
    fields.helper = {
      ...own,
      parent: thread.sourceId,
      answers: some(assignment?.reports.map((report) => report.value.answer) ?? []),
    };
  return fields;
}

/** A pending approval as its card shows it, with what answering it names. */
function pendingApproval(approval: QuietClientApproval, wait: number, digest: string) {
  const policy = approval.policy;
  const pending: PendingApproval = {
    id: approval.id,
    title: approval.title,
    detail: approval.detail,
    wait,
    digest,
    reason: policy?.reason || undefined,
    rule: policy?.rule,
    // A rung this build predates is left off rather than named wrongly.
    ownerRule:
      policy?.ownerRule && policy.ownerRule.rung !== "unknown"
        ? { rung: policy.ownerRule.rung, text: policy.ownerRule.text }
        : undefined,
    tier: policy?.tier,
    signals: some(
      policy?.signalReasons?.map(({ reason }) => reason) ??
        policy?.signals?.map((signal) => provenanceRuleText(signal)) ??
        [],
    ),
    confirm: policy?.disposition === "confirm" ? true : undefined,
    expiresAt: approval.expiresAt,
    intent: approval.intent,
    action: approval.action,
    grant: approval.grant,
  };
  return pending;
}

function chatHelper(thread: QuietClientThread, stop?: number): ChatHelper[] {
  const helper = thread.helper;
  if (!helper) return [];
  const report = helper.report;
  return [
    {
      id: thread.id,
      title: thread.title,
      state: helper.state,
      report: report && {
        status: report.status,
        answer: report.answer,
        tab: report.tab,
        url: report.url,
      },
      tabs: helper.tabs ?? [],
      role: helper.role,
      access: helper.access ?? "owner",
      depth: helper.depth === 2 ? 2 : 1,
      stop,
    },
  ];
}

/**
 * A helper's chat opens with its brief as the conversation that started it wrote it. The input
 * the helper's model got also carries its working context, such as the page it starts on, which
 * is the model's to read and not the owner's.
 */
export function withBrief(items: ChatItem[], brief: string) {
  const first = items.findIndex((item) => item.kind === "owner");
  return first < 0
    ? items
    : items.map((item, index) =>
        index === first && item.kind === "owner" ? { ...item, text: brief } : item,
      );
}

/** A list the wire leaves out when it is empty. */
function some<Value>(values: Value[]) {
  return values.length ? values : undefined;
}

/** The task running each helper the owner can still stop, by the helper's thread id. */
function stoppable(input: ProjectionInput) {
  const frame = input.frame;
  if (!frame) return new Map<string, number>();
  return new Map(
    conversationChildren(frame).flatMap((child) =>
      child.canStop
        ? [
            [
              durableThreadId({
                conversationKey: frame.identity.conversationKey,
                conversationId: child.childConversationId,
              }),
              child.coordinatorTaskId,
            ] as const,
          ]
        : [],
    ),
  );
}
