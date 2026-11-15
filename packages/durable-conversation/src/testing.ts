import { ROOT_CONVERSATION_ID } from "./contracts";
import type { DurableConversationIdentity, DurableConversationSnapshot } from "./contracts";

/** Empty Pi Durable frames exercise initial mount and reconnect without synthetic transcript rows. */
export const emptyConversationFixture = {
  conversation: { id: ROOT_CONVERSATION_ID },
  entries: [],
  docs: {},
} satisfies DurableConversationSnapshot;

export const conversationIdentityFixture = {
  ownerId: "fixture-owner",
  datasetId: "fixture-dataset",
  conversationKey: "fixture-conversation",
  conversationId: ROOT_CONVERSATION_ID,
} satisfies DurableConversationIdentity;

/** The version manifest this Runtime records, for tests that write or check stored versions. */
export { DURABLE_VERSION_BASELINE } from "./versions";
