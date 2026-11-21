import assert from "node:assert/strict";
import { test } from "node:test";
import type { AriaElement } from "@quietlabs/browser-contract";
import { keepsNothing } from "./page";
import { answerValues, modelPageChecks } from "./page-checks";

const page = { url: "https://shop.example/", title: "Shop", text: '- button "Buy" [ref=e1]' };
const signal = new AbortController().signal;

test("model page checks ask Jev's questions and read the JSON verdict", async () => {
  const prompts: { system: string; user: string }[] = [];
  const checks = modelPageChecks("provider/model", async (prompt) => {
    prompts.push(prompt);
    return prompts.length === 1
      ? 'Sure: {"keeps": true}'
      : '{"supported": true, "complete": false}';
  });
  assert.equal(
    await checks.commit({ goal: "Buy socks", action: 'click button "Buy"', page, signal }),
    1,
  );
  assert.deepEqual(
    await checks.finish({ goal: "Buy socks", answer: "Bought.", page, history: [], signal }),
    { supported: true, complete: false },
  );
  assert.match(prompts[0]!.system, /keeps or sends on the user's behalf/);
  assert.equal(JSON.parse(prompts[1]!.user).answer, "Bought.");
});

test("a public helper's step check asks whether the step reaches past its own session", async () => {
  const systems: string[] = [];
  const checks = modelPageChecks("provider/model", async (prompt) => {
    systems.push(prompt.system);
    return prompt.system.includes("reaches_past_session")
      ? '{"reaches_past_session": false}'
      : '{"keeps": true}';
  });
  const cart = {
    goal: "Add headphones to the cart",
    action: 'click button "Add to cart"',
    page,
    signal,
  };
  assert.equal(await checks.commit({ ...cart, access: "public" }), 0);
  assert.equal(await checks.commit({ ...cart, access: "owner" }), 1);
  assert.equal(await checks.commit(cart), 1);
  assert.match(systems[0]!, /reach past\nthis browsing session/);
  // Its answer is named for what it asks, not for what the site keeps.
  assert.match(systems[0]!, /\{"reaches_past_session": true\}/);
  assert.doesNotMatch(systems[0]!, /"keeps"/);
  assert.match(systems[0]!, /adding to or changing a cart/);
  // An owner's helper, and one that does not say, are asked the original question.
  for (const system of systems.slice(1))
    assert.match(system, /keeps or sends on the user's behalf/);
});

test("the finish check reads the whole page part and says what is missing", async () => {
  const prompts: { system: string; user: string }[] = [];
  const checks = modelPageChecks("provider/model", async (prompt) => {
    prompts.push(prompt);
    return '{"supported": false, "complete": true, "missing": "The list is not sorted by newest."}';
  });
  const rows = Array.from({ length: 400 }, (_, index) => `- row "Listing ${index}"`).join("\n");
  const verdict = await checks.finish({
    goal: "Find the newest listing",
    answer: "Listing 399 is the newest.",
    page: { ...page, text: '- row "Listing 0"', full: rows },
    matches: [{ query: "Listing 399", text: '- row "Listing 399"' }],
    history: [],
    signal,
  });
  assert.deepEqual(verdict, {
    supported: false,
    complete: true,
    missing: "The list is not sorted by newest.",
  });
  const sent = JSON.parse(prompts[0]!.user);
  // Past the step checks' 6,000-character excerpt.
  assert.match(sent.page.text, /Listing 399/);
  assert.deepEqual(sent.page_matches, [{ query: "Listing 399", text: '- row "Listing 399"' }]);
  assert.match(prompts[0]!.system, /"missing"/);
});

test("an answer's values are its names, figures and quoted phrases", () => {
  assert.deepEqual(
    answerValues(
      'The newest is **[Third at Bankside](https://x.example/1)**.\n- **Rent:** $3,781/month, 957–1,175 sq ft, "new 26 minutes ago", 2 beds',
    ),
    ["Third at Bankside", "new 26 minutes ago", "$3,781", "957–1,175", "26"],
  );
});

test("a model check reply without a verdict is an error, not an answer", async () => {
  const checks = modelPageChecks("provider/model", async () => "I think so.");
  await assert.rejects(
    checks.commit({ goal: "Buy socks", action: 'click button "Buy"', page, signal }),
    /no JSON answer/,
  );
});

test("filling fields, searching, following links and plain buttons keep nothing; commits might", () => {
  const element = (role: string, name: string): AriaElement => ({
    ref: "e1",
    role,
    name,
    states: [],
    options: [],
  });
  assert.equal(keepsNothing({ type: "type", ref: "e3", text: "socks", submit: false }), true);
  assert.equal(keepsNothing({ type: "type", ref: "e3", text: "socks", submit: true }), false);
  const submit = { type: "type", ref: "e3", text: "socks", submit: true } as const;
  assert.equal(keepsNothing(submit, element("searchbox", "")), true);
  assert.equal(keepsNothing(submit, element("textbox", "Keresés")), true);
  assert.equal(keepsNothing(submit, element("textbox", "Email")), false);
  assert.equal(keepsNothing({ type: "click", ref: "e1" }, element("link", "Next")), true);
  assert.equal(keepsNothing({ type: "click", ref: "e1" }, element("button", "Accept all")), true);
  assert.equal(keepsNothing({ type: "click", ref: "e1" }, element("button", "Show more")), true);
  assert.equal(keepsNothing({ type: "click", ref: "e1" }, element("button", "Book now")), false);
  assert.equal(keepsNothing({ type: "click", ref: "e1" }, element("button", "Kosárba")), false);
  assert.equal(keepsNothing({ type: "click", ref: "e1" }, element("button", "Sign in")), false);
  assert.equal(keepsNothing({ type: "click", ref: "e1" }, element("button", "")), false);
  // A point's element is judged as a click on it, except that a container's name, such as a
  // canvas's, does not say what is drawn at the point.
  const point = { type: "click_at", x: 10, y: 10 } as const;
  assert.equal(keepsNothing(point, element("link", "Next")), true);
  assert.equal(keepsNothing(point, element("button", "Show more")), true);
  assert.equal(keepsNothing(point, element("button", "Add to cart")), false);
  assert.equal(keepsNothing(point, element("generic", "Puzzle board")), false);
  assert.equal(keepsNothing(point), false);
  for (const [role, name] of [
    ["checkbox", "I'm not a robot"],
    ["checkbox", "Verify you are human"],
    ["button", "Reject all"],
    ["button", "Close"],
    ["button", "Save settings"],
    ["button", "Save preferences"],
    ["button", "Confirm my choices"],
    ["button", "Accept all cookies"],
  ] as const)
    assert.equal(keepsNothing({ type: "click", ref: "e1" }, element(role, name)), true, name);
  assert.equal(keepsNothing({ type: "click", ref: "e9" }), false);
  assert.equal(keepsNothing({ type: "press", key: "Enter" }), false);
});
