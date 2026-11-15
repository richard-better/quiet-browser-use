import {
  conversationEntries,
  durableThreadId,
  type ProjectionInput,
} from "../../conversation/projection";
import { conversationTurns } from "../conversation-turns";
import { conversationFields } from "../fields";
import { askRecord } from "../../conversation/asks";
import { splitTurns } from "../turns";

/**
 * Projects a conversation's chat through the production `conversationTurns`, as Runtime's view
 * projector does, without its caching, digests or generated UI, and indexes the turns' work logs
 * and step details the way the projector serves them.
 */
export function projectTurns(input: ProjectionInput) {
  const entries = conversationEntries(input);
  const projection = conversationTurns({
    frame: input.frame,
    threadId: durableThreadId(input.summary),
    asking: entries.flatMap((entry) => askRecord(entry) ?? []),
  });
  const groups = splitTurns(entries);
  const turns = groups.map((group, index) =>
    projection.project(group, { last: index === groups.length - 1 }),
  );
  const logs = new Map(turns.flatMap((turn) => turn.logs.map((log) => [log.turn, log] as const)));
  const details = new Map(
    turns.flatMap((turn) =>
      turn.details.map((detail) => [`${detail.turn}\u0000${detail.step}`, detail] as const),
    ),
  );
  return {
    items: turns.flatMap((turn) => turn.items),
    fields: conversationFields(input, turns),
    worklog: (turn: string) => logs.get(turn),
    step: (turn: string, step: string) => details.get(`${turn}\u0000${step}`),
  };
}
