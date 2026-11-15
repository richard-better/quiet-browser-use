import type {
  DurableEntry,
  DurableInboxState,
  DurableLiveState,
} from "@quietlabs/durable-conversation/contracts";
import { conversationAssignment, type ConversationFrame } from "../conversation/frame";
import { conversationReactions, helperThreadIds } from "../conversation/projection";
import { askRecords } from "../conversation/asks";
import { withBrief } from "./fields";
import { FIRST_TURN_CARRY, projectTurn, type ConversationTurn } from "./turns";

/**
 * Projects one conversation's turns in order. Each turn starts from what the turn before it
 * handed on, only the latest shows the live run, and a helper's chat opens with its brief rather
 * than the context its model was given.
 *
 * Call `project` or `keep` once per turn, oldest first. A caller that holds a turn it projected
 * before and knows it is unchanged passes it to `keep` instead of projecting it again.
 */
export function conversationTurns(input: {
  frame: ConversationFrame | undefined;
  threadId: string;
  /** The conversation's entries that asks read, from `askRecord`. */
  asking: readonly DurableEntry[];
}) {
  const { frame, threadId } = input;
  // SAFETY: built-in pi.live is the committed LiveDoc, carried without adaptation.
  const live = frame?.view.docs["pi.live"] as DurableLiveState | undefined;
  // SAFETY: built-in pi.inbox is the committed InboxDoc, carried without adaptation.
  const inbox = frame?.view.docs["pi.inbox"] as DurableInboxState | undefined;
  const references = frame?.attachments ?? {};
  const reactions = conversationReactions(frame);
  const helperIds = helperThreadIds(frame);
  const asks = askRecords(input.asking, live, inbox);
  const brief = frame ? conversationAssignment(frame)?.task : undefined;
  let carry = FIRST_TURN_CARRY;
  let opened = false;
  const keep = (turn: Pick<ConversationTurn, "carry" | "items">) => {
    carry = turn.carry;
    opened ||= turn.items.some((item) => item.kind === "owner");
  };
  return {
    live,
    references,
    reactions,
    asks,
    /** Projects the next turn from its entries. */
    project(
      entries: readonly DurableEntry[],
      options: {
        /** The turn is the conversation's latest. */
        last: boolean;
        /** The command that sent each of the owner's inputs, by entry. */
        requests?: ReadonlyMap<number, string>;
      },
    ): ConversationTurn {
      const turn = projectTurn(entries, {
        threadId,
        references,
        asks,
        reactions,
        helperIds,
        carry,
        live: options.last ? live : undefined,
        last: options.last,
        requests: options.requests,
      });
      if (!opened && brief !== undefined) turn.items = withBrief(turn.items, brief);
      keep(turn);
      return turn;
    },
    /** Moves past a turn projected before that has not changed. */
    keep,
  };
}
