import { expect, test } from "bun:test";
import { ROOT_CONVERSATION_ID as piDurableRoot } from "@earendil-works/pi-durable";

import { ROOT_CONVERSATION_ID } from "./contracts";

test("the root conversation id is the one Pi Durable reserves", () => {
  expect(ROOT_CONVERSATION_ID).toBe(piDurableRoot);
});
