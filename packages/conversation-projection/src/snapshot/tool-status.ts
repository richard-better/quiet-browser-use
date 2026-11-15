import type { QuietClientSnapshot as QuietSnapshot } from "@quietlabs/contract";

type QuietMessage = QuietSnapshot["messages"][number];

export function createQuietToolStatusResolver(
  snapshot: Pick<QuietSnapshot, "runs" | "messages">,
  threadId: string,
) {
  const terminalRuns = new Set(
    snapshot.runs
      .filter(
        (run) =>
          run.threadId === threadId && ["cancelled", "failed", "completed"].includes(run.status),
      )
      .map((run) => run.id),
  );
  return toolStatusResolver(
    snapshot.messages.filter((message) => message.threadId === threadId),
    (runId) => terminalRuns.has(runId),
  );
}

/** A tool call's status from its result; without one, it failed if its run has ended. */
export function toolStatusResolver(
  messages: readonly QuietMessage[],
  runEnded: (runId: string) => boolean,
) {
  const results = new Map<string | undefined, Map<string, "failed" | "completed">>();
  for (const message of messages) {
    if (message.kind !== "tool-end" || !message.toolCallId) continue;
    let runResults = results.get(message.runId);
    if (!runResults) {
      runResults = new Map();
      results.set(message.runId, runResults);
    }
    if (!runResults.has(message.toolCallId)) {
      runResults.set(message.toolCallId, message.isError ? "failed" : "completed");
    }
  }
  return (message: QuietMessage): "running" | "completed" | "failed" => {
    const result = message.toolCallId
      ? results.get(message.runId)?.get(message.toolCallId)
      : undefined;
    if (result) return result;
    return message.runId && runEnded(message.runId) ? "failed" : "running";
  };
}
