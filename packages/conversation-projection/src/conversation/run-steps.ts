import type { JsonValue } from "../messages/messages";
import type { DurableEntry, DurableLiveState } from "@quietlabs/durable-conversation/contracts";
import type { QuietLiveActivityWords } from "@quietlabs/contract/push";
import { z } from "zod";
import { runningStepTitle } from "../transcript/work-log";

/** One tool call a run made: what it was and the arguments the model gave. */
export type RunStep = { id: string; name: string; args: Record<string, JsonValue> };

/** Bookkeeping tools that are not steps the owner would count. */
const NOT_STEPS = new Set([
  "policy_approved",
  "memory_updated",
  "skill_saved",
  "steering_acknowledge",
  "message_user",
]);
const callArguments = z.record(z.string(), z.json());

/** The tool calls in these entries, oldest first. */
export function runSteps(entries: readonly DurableEntry[]): RunStep[] {
  const steps: RunStep[] = [];
  for (const entry of entries)
    for (const message of entry.model ?? [])
      if (message.role === "assistant")
        for (const part of message.content)
          if (part.type === "toolCall" && !NOT_STEPS.has(part.name))
            steps.push({ id: part.id, name: part.name, args: callArguments.parse(part.arguments) });
  return steps;
}

/** What the tool that is running now is doing, in the words of the work log, when one is. */
export function runningStepText(steps: readonly RunStep[], live: DurableLiveState | undefined) {
  const slot = live?.tools?.findLast((tool) => tool.status === "running");
  if (!slot || NOT_STEPS.has(slot.name)) return undefined;
  const step = steps.findLast((candidate) => candidate.id === slot.callId);
  return `${runningStepTitle(slot.name, step?.args)}…`;
}

const TITLE_LIMIT = 60;
const TEXT_LIMIT = 110;

function clip(text: string, limit: number) {
  const flat = [...text.replace(/\s+/gu, " ").trim()];
  return flat.length <= limit ? flat.join("") : `${flat.slice(0, limit - 1).join("")}…`;
}

/** What a Live Activity row says in words, trimmed to what its content state can carry. */
export function activityWords(input: {
  title?: string;
  text?: string;
}): QuietLiveActivityWords | undefined {
  const words: QuietLiveActivityWords = {};
  if (input.title?.trim()) words.title = clip(input.title, TITLE_LIMIT);
  if (input.text?.trim()) words.text = clip(input.text, TEXT_LIMIT);
  return Object.keys(words).length ? words : undefined;
}
