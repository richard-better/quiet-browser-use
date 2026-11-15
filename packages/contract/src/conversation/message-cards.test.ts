import { expect, test } from "bun:test";
import { quietClientMessageSchema } from "../protocol/snapshot";
import { quietMessageSchema } from "./threads";
import { quietOutreachInputSchema } from "./agent-tools";

const ACCOUNT = "4f0c2a9e-7b1d-4c3e-9a55-0f1e2d3c4b5a";
const message = {
  id: "run-1:outreach:1:call-1",
  threadId: "session-1",
  role: "assistant",
  content: "The Claude app wants new permissions.",
  attachments: [],
  createdAt: 1,
};
const email = { kind: "email", accountId: ACCOUNT, messageId: "abc@github.com", subject: "Hi" };
const event = {
  kind: "calendar-event",
  calendarId: "google:primary",
  uid: "review-1",
  start: "2026-10-03T13:00:00Z",
  end: "2026-10-03T14:00:00Z",
  allDay: false,
  title: "Design review",
  provider: "google",
  calendarName: "Work",
};

test("a client keeps the cards it knows and drops kinds from a newer runtime", () => {
  const parsed = quietClientMessageSchema.parse({
    ...message,
    cards: [email, event, { kind: "strava-activity", activityId: "a1" }],
  });
  expect(parsed.cards).toEqual([email, event]);
});

test("the runtime stores only cards it can describe", () => {
  expect(
    quietMessageSchema.safeParse({ ...message, cards: [{ ...email, body: "forged" }] }).success,
  ).toBe(false);
});

test("an event card links only to the provider's site over https", () => {
  for (const url of ["javascript:alert(1)", "http://calendar.google.com/event"])
    expect(quietMessageSchema.safeParse({ ...message, cards: [{ ...event, url }] }).success).toBe(
      false,
    );
});

test("a message names at most one primary card", () => {
  const reference = { kind: "email", accountId: ACCOUNT, primary: true } as const;
  const cards = [
    { ...reference, messageId: "a@example.com" },
    { ...reference, messageId: "b@example.com" },
  ];
  expect(quietOutreachInputSchema.safeParse({ content: "Two", cards }).success).toBe(false);
  expect(
    quietOutreachInputSchema.safeParse({ content: "One", cards: cards.slice(0, 1) }).success,
  ).toBe(true);
});

test("a message may ask the owner, with choices that must include its default", () => {
  const ask = { choices: ["Reserve it", "Not now"], default: "Not now" };
  expect(quietOutreachInputSchema.parse({ content: "Reserve it?", ask }).ask).toEqual(ask);
  expect(quietOutreachInputSchema.parse({ content: "Done." }).ask).toBeUndefined();
  expect(
    quietOutreachInputSchema.safeParse({
      content: "Reserve it?",
      ask: { ...ask, default: "Later" },
    }).success,
  ).toBe(false);
});
