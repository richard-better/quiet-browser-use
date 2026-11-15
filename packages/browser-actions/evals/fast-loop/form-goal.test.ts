import assert from "node:assert/strict";
import { test } from "node:test";
import { createFormGoalResolver } from "./form-goal";

const input = {
  goal: "Use the first available pickup slot",
  page: {
    url: "https://pickup.example/form",
    text: [
      '- combobox "Pickup slot" [ref=e1]:',
      '  - option "Unavailable" [disabled]',
      '  - option "Morning"',
      '  - option "Evening" [selected]',
    ].join("\n"),
  },
};

test("form requirements retain observed choices across ref/value changes and refresh when options change", async () => {
  let calls = 0;
  const resolve = createFormGoalResolver(async ({ goal, controls }) => {
    calls++;
    assert.equal(goal, input.goal);
    assert.deepEqual(
      controls[0]?.options,
      calls === 1 ? ["Morning", "Evening"] : ["Afternoon", "Evening"],
    );
    return {
      choices: [{ ref: calls === 1 ? "e1" : "e9", option: calls === 1 ? "Morning" : "Afternoon" }],
    };
  });
  const first = await resolve(input);
  assert.ok(first.startsWith(input.goal));
  assert.ok(first.includes('{"field":"Pickup slot","option":"Morning"}'));
  assert.ok(!first.includes('"ref"'));
  const changedRefs = {
    ...input,
    page: {
      ...input.page,
      text: input.page.text
        .replace("e1", "e9")
        .replace('"Morning"', '"Morning" [selected]')
        .replace('"Evening" [selected]', '"Evening"'),
    },
  };
  assert.equal(await resolve(changedRefs), first);
  assert.equal(calls, 1);
  const changedOptions = {
    ...changedRefs,
    page: { ...changedRefs.page, text: changedRefs.page.text.replace("Morning", "Afternoon") },
  };
  assert.ok(
    (await resolve(changedOptions)).includes('{"field":"Pickup slot","option":"Afternoon"}'),
  );
  assert.equal(calls, 2);
});

test("unobserved, disabled and duplicate choices are rejected without poisoning the form cache", async () => {
  for (const choices of [
    [{ ref: "e99", option: "Morning" }],
    [{ ref: "e1", option: "Unavailable" }],
    [{ ref: "e1", option: "Noon" }],
    [
      { ref: "e1", option: "Morning" },
      { ref: "e1", option: "Evening" },
    ],
  ]) {
    let calls = 0;
    const resolve = createFormGoalResolver(async () => ({
      choices: ++calls === 1 ? choices : [{ ref: "e1", option: "Morning" }],
    }));
    await assert.rejects(resolve(input), /unobserved or duplicate/);
    assert.ok((await resolve(input)).includes('"option":"Morning"'));
    assert.equal(calls, 2);
  }
});
