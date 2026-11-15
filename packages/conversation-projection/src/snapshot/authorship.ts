import type { QuietClientSnapshot as QuietSnapshot } from "@quietlabs/contract";
import type { ChatMessageApprovalPolicy, MessageAuthorship } from "../messages/messages";

export function projectQuietMessageAuthorship(
  message: QuietSnapshot["messages"][number],
): MessageAuthorship | undefined {
  if (!message.origin) return undefined;
  return {
    actor: message.origin.actor,
    certainty: "declared",
    label: message.origin.label,
    trigger: authorshipTrigger(message.origin.trigger),
    trigger_id: message.origin.triggerId,
    trigger_label: message.origin.label,
  };
}

/**
 * The policy record behind a `kind: "approval"` message, found by the approval id the message's
 * origin already carries. Lets the transcript tell a "notify" denial (the reviewer denied and
 * told the owner afterwards) apart from an ordinary one without waiting on a review fetch.
 */
export function projectQuietMessageApprovalPolicy(
  snapshot: Pick<QuietSnapshot, "approvals">,
  message: QuietSnapshot["messages"][number],
): ChatMessageApprovalPolicy | undefined {
  if (message.kind !== "approval" || !message.origin?.triggerId) return undefined;
  const approval = snapshot.approvals.find(({ id }) => id === message.origin?.triggerId);
  if (!approval?.policy) return undefined;
  const { disposition, escalation, reason, reviewerDecision } = approval.policy;
  return { disposition, escalation, reason, reviewerDecision };
}

function authorshipTrigger(
  trigger: NonNullable<QuietSnapshot["messages"][number]["origin"]>["trigger"],
): MessageAuthorship["trigger"] {
  if (trigger === "schedule") return "cron";
  if (trigger === "composer") return "composer";
  return "internal_event";
}
