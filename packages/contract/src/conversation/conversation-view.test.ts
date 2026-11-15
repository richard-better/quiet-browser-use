import { expect, test } from "bun:test";
import {
  chatViewFieldNames,
  chatViewSchema,
  turnWorkLogSchema,
  viewUpdateSchema,
} from "./conversation-view";

test("a patch sets each chat field but the items, or clears it with null", () => {
  expect([...chatViewFieldNames, "items"].sort()).toEqual(
    [...chatViewSchema.keyof().options].sort(),
  );
  const patch = viewUpdateSchema.parse({
    type: "view.patch",
    subscriptionId: "device",
    seq: 3,
    set: { run: null, plan: [{ id: "a", content: "Pack", status: "pending" }] },
  });
  expect(patch).toMatchObject({ set: { run: null } });
  expect(
    viewUpdateSchema.safeParse({
      type: "view.patch",
      subscriptionId: "device",
      seq: 3,
      set: { run: 1 },
    }).success,
  ).toBe(false);
});

test("an item is one of the kinds the chat draws", () => {
  expect(
    chatViewSchema.safeParse({ items: [{ kind: "tool-call", key: "a", text: "rm -rf /" }] })
      .success,
  ).toBe(false);
});

test("a work step carries the evidence files a browser step saved, and only evidence types", () => {
  const file = {
    artifactId: "9a1e0c3b-7f2d-4e8a-8b6c-1d2e3f4a5b6c",
    name: "browser-recording-t1-1.mp4",
    size: 2048,
  };
  const step = {
    key: "s1",
    kind: "failed",
    title: "Browser act",
    more: ["Details"],
  };
  const log = {
    turn: "t1",
    title: "Checked the page",
    running: false,
    failed: true,
    steps: [
      {
        ...step,
        recording: { ...file, mediaType: "video/mp4" },
        networkLog: {
          ...file,
          artifactId: "0f1e2d3c-4b5a-4968-8778-6a5b4c3d2e1f",
          name: "n.har",
          mediaType: "application/json",
        },
      },
    ],
  };
  expect(turnWorkLogSchema.parse(log).steps[0]).toMatchObject({
    recording: { mediaType: "video/mp4" },
    networkLog: { mediaType: "application/json" },
  });
  expect(
    turnWorkLogSchema.safeParse({
      ...log,
      steps: [{ ...step, recording: { ...file, mediaType: "application/json" } }],
    }).success,
  ).toBe(false);
});
