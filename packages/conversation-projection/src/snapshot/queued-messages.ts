import type { QuietClientThread } from "@quietlabs/contract";

/** A message waiting in a conversation's inbox on Quiet, the same on every device. */
export type QueuedMessage = {
  /** The run it starts once Quiet takes it, which also names it to withdraw it. */
  runId: string;
  content: string;
  attachmentCount: number;
  /** Sent as a steer the working run has not taken yet. */
  steer: boolean;
  createdAt: number;
};

const RUNTIME_DELIVERED_PREFIXES = [
  "Quiet browser control update: ",
  // A reader helper's result, reported to the conversation that started it.
  "[Reader result: ",
  "Work toward this active owner goal: ",
  "Work toward this active goal you set: ",
];
const CONNECT_OUTCOMES = [
  /^I connected .+ in Quiet\.$/u,
  /^I declined connecting .+\.$/u,
  /^Connecting .+? failed: /u,
];

/**
 * Whether the runtime put this input in the inbox itself, such as a result it reports. The owner
 * has no message to withdraw there: the transcript shows it in its own words once the run takes it.
 */
function runtimeDeliveredInput(content: string) {
  return (
    RUNTIME_DELIVERED_PREFIXES.some((prefix) => content.startsWith(prefix)) ||
    CONNECT_OUTCOMES.some((outcome) => outcome.test(content))
  );
}

/**
 * The conversation's waiting messages, oldest first. Only what the owner or a schedule sent is
 * theirs to see and withdraw: input the runtime delivers on its own, such as a helper's report or
 * the owner's answer to a question, reaches the transcript in its own words once taken.
 */
export function queuedMessages(thread: Pick<QuietClientThread, "inbox">): QueuedMessage[] {
  return (thread.inbox ?? [])
    .filter(
      (item) =>
        item.answering === undefined &&
        item.origin?.trigger !== "internal" &&
        !runtimeDeliveredInput(item.content),
    )
    .map((item) => ({
      runId: item.runId,
      content: item.content,
      attachmentCount: item.attachments.length,
      steer: item.steerInto !== undefined,
      createdAt: item.createdAt,
    }));
}
