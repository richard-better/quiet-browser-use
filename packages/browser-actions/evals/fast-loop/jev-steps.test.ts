import assert from "node:assert/strict";
import { test } from "node:test";
import { z } from "zod";
import { askJev, elementTable } from "./jev-steps";
import capture from "./test-fixtures/jev-open-help.json" with { type: "json" };

// Scripted branch variations keep the captured Jev choice envelope.
const choiceAnswer = (choice: string, confidence = 1) => ({
  ...capture.response.answers.operation,
  choice,
  confidence,
  probabilities: { [choice]: confidence },
});
const scriptedReply = (answers: Record<string, ReturnType<typeof choiceAnswer> | undefined>) =>
  Response.json({ ...capture.response, answers });

test("the recorded public Jev exchange produces a grounded Help proposal offline", async () => {
  const realFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async (url, init) => {
    calls++;
    assert.equal(String(url), capture.capture.endpoint);
    assert.equal(init?.method, capture.capture.method);
    assert.deepEqual(JSON.parse(String(init?.body)), capture.request);
    return Response.json(capture.response, { status: capture.capture.status });
  };
  try {
    const pick = await askJev({
      apiKey: "offline",
      goal: "Open Help",
      page: {
        url: "https://example.com/",
        title: "Public protocol fixture",
        text: '- button "Help" [ref=e1]',
      },
      history: [],
    });
    assert.equal(pick.operation, "CLICK");
    assert.equal(pick.ref, "e1");
    assert.equal(pick.label, "Help");
    assert.equal(pick.operationConfidence, 1);
    assert.equal(pick.targetConfidence, 1);
    assert.deepEqual(pick.usage, { input: 1004, output: 93 });
    assert.equal(calls, 1);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("grounded instructions do not change the original goal's observed candidate budget", async () => {
  const realFetch = globalThis.fetch;
  const input = {
    apiKey: "key",
    candidateGoal: "Open a choice",
    goal: "Open a choice. Additional grounded field requirement: Priority",
    page: {
      url: "https://form.example",
      title: "Form",
      text: [
        ...Array.from({ length: 250 }, (_, at) => `- button "Choice ${at}" [ref=e${at + 1}]`),
        '- button "Priority" [ref=e251]',
      ].join("\n"),
    },
    history: [],
  };
  globalThis.fetch = async (_url, init) => {
    const sent = JSON.parse(String(init?.body));
    const elements = z.array(z.object({ label: z.string() })).parse(sent.state.elements);
    assert.equal(elements.length, 250);
    assert.ok(!elements.some((element) => element.label === "Priority"));
    assert.equal(sent.questions.operation.instructions.goal, input.goal);
    return scriptedReply({ operation: choiceAnswer("CLICK"), click_target: choiceAnswer("1") });
  };
  try {
    assert.equal((await askJev(input)).ref, "e1");
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("nested field text is sent as the observed value without treating placeholders or suggestions as values", async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (_url, init) => {
    const sent = JSON.parse(String(init?.body));
    const elements = z
      .array(z.object({ label: z.string(), value: z.string().optional() }))
      .parse(sent.state.elements);
    assert.equal(elements.find((element) => element.label === "Mailing ZIP")?.value, "77449");
    assert.equal(elements.find((element) => element.label === "Mailing date")?.value, "9/27/2026");
    assert.equal(elements.find((element) => element.label === "Destination ZIP")?.value, undefined);
    assert.equal(elements.find((element) => element.label === "Breed")?.value, undefined);
    const fields = z
      .record(z.string(), z.object({ element: z.string(), current_value: z.string().optional() }))
      .parse(sent.questions.type_text_target.criteria);
    assert.equal(
      Object.values(fields).find((field) => field.element.includes("Mailing ZIP"))?.current_value,
      "77449",
    );
    return scriptedReply({ operation: choiceAnswer("WAIT") });
  };
  try {
    await askJev({
      apiKey: "key",
      goal: "Get the shipping rate",
      history: [],
      page: {
        url: "https://rates.example",
        title: "Rates",
        text: [
          '- textbox "Mailing ZIP" [ref=f6e42]:',
          "  - /placeholder: 5-Digit ZIP Code",
          '  - text: "77449"',
          '- textbox "Mailing date" [ref=f6e51]:',
          "  - /placeholder: Shipping Date",
          "  - text: 9/27/2026",
          '- textbox "Destination ZIP" [ref=f6e46]:',
          "  - /placeholder: 5-Digit ZIP Code",
          '- textbox "Breed" [ref=e90]:',
          "  - list [ref=e91]:",
          "    - listitem:",
          "      - text: Afghan Hound",
        ].join("\n"),
      },
    });
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("dense dropdowns retain later fields and goal-relevant options within the choice budget", async () => {
  const snapshot = [
    '- combobox "Destination country" [ref=e1]:',
    ...Array.from({ length: 260 }, (_, at) => `  - option "Country ${at}" [ref=e${at + 2}]`),
    '- textbox "Destination ZIP" [ref=e262]',
    '- combobox "Mailing time" [ref=e263]:',
    '  - option "Morning"',
    '  - option "Evening"',
    '- button "Calculate" [ref=e264]',
    '- option "Standalone suggestion" [ref=e265]',
    "- paragraph: Verified shipping quote: $24.35",
  ].join("\n");
  const realFetch = globalThis.fetch;
  let selected = false;
  globalThis.fetch = async (_url, init) => {
    const sent = JSON.parse(String(init?.body));
    assert.ok(sent.state.page.text.includes("Verified shipping quote: $24.35"));
    assert.ok(sent.state.page.text.includes("Standalone suggestion"));
    assert.ok(
      sent.state.elements.some((element: { label: string }) => element.label === "Destination ZIP"),
    );
    assert.ok(
      sent.state.elements.some((element: { label: string }) => element.label === "Calculate"),
    );
    const choices = Object.entries(
      z
        .record(
          z.string(),
          z.object({ option: z.string(), option_position: z.number().optional() }),
        )
        .parse(sent.questions.select_target.criteria),
    );
    assert.ok(choices.length <= 250);
    assert.ok(choices.some(([, value]) => value.option === "Evening"));
    const country = choices.find(([, value]) => value.option === "Country 259");
    assert.ok(country, "a requested option beyond the initial dropdown entries remains selectable");
    assert.equal(
      choices[0]?.[1].option,
      "Country 0",
      "relevance must not reorder the source choices",
    );
    assert.equal(country[1].option_position, 260);
    assert.deepEqual(
      choices
        .filter(([, value]) => ["Morning", "Evening"].includes(value.option))
        .map(([, value]) => value.option),
      ["Morning", "Evening"],
    );
    const target = selected ? country[0] : Object.keys(sent.questions.type_text_target.criteria)[0];
    return scriptedReply({
      operation: choiceAnswer(selected ? "SELECT" : "TYPE_TEXT", 0.9),
      [selected ? "select_target" : "type_text_target"]: choiceAnswer(target!, 0.9),
    });
  };
  try {
    const input = {
      apiKey: "key",
      goal: "Mail to Country 259, ZIP 12345, in the Evening",
      page: { url: "https://rates.example", title: "Rates", text: snapshot },
      history: [],
    };
    assert.equal((await askJev(input)).ref, "e262");
    selected = true;
    assert.equal((await askJev(input)).option, "Country 259");
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("policy can wait, return up the page and hover an observed expandable control", async () => {
  const realFetch = globalThis.fetch;
  let operation = "WAIT";
  globalThis.fetch = async (_url, init) => {
    const sent = JSON.parse(String(init?.body));
    assert.ok(operation in sent.questions.operation.criteria);
    assert.equal(
      sent.state.elements.length,
      2,
      "disabled dropdown children are not clickable targets",
    );
    assert.ok(
      sent.state.elements.some(
        (element: { label: string; operations: string[] }) =>
          element.label === "Search suggestion" && element.operations.includes("CLICK"),
      ),
    );
    const choice = Object.keys(sent.questions.hover_target.criteria)[0];
    return scriptedReply({
      operation: choiceAnswer(operation, 0.8),
      hover_target: choiceAnswer(choice!, 0.8),
    });
  };
  try {
    const input = {
      apiKey: "key",
      goal: "Find shipping rates",
      page: {
        url: "https://rates.example",
        title: "Rates",
        text: [
          '- button "Products" [expanded=false] [ref=e1]',
          '- combobox "Unavailable" [disabled] [ref=e2]:',
          '  - option "Disabled child" [ref=e3]',
          '- option "Search suggestion" [ref=e4]',
        ].join("\n"),
      },
      history: [],
    };
    assert.equal((await askJev(input)).operation, "WAIT");
    operation = "SCROLL_UP";
    assert.equal((await askJev(input)).operation, "SCROLL_UP");
    operation = "HOVER";
    assert.equal((await askJev(input)).ref, "e1");
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("invalid policy responses cannot produce an executable pick", async () => {
  const realFetch = globalThis.fetch;
  const answer = choiceAnswer("1", 0.9);
  const operation = choiceAnswer("CLICK", 0.9);
  const cases = [
    { operation: { ...operation, confidence: 2 }, click_target: answer },
    { operation: { ...operation, probabilities: { CLICK: -0.1 } }, click_target: answer },
    { operation: { ...operation, probabilities: { TELEPORT: 0.4 } }, click_target: answer },
    { operation, click_target: { ...answer, choice: "unobserved" } },
    { operation, click_target: { ...answer, probabilities: { unobserved: 0.2 } } },
    { operation },
  ];
  try {
    for (const answers of cases) {
      globalThis.fetch = async () => scriptedReply(answers);
      await assert.rejects(
        askJev({
          apiKey: "key",
          goal: "Open details",
          page: {
            url: "https://example.test",
            title: "Example",
            text: '- button "Details" [ref=e1]',
          },
          history: [],
        }),
      );
    }
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("the element table lists what can be acted on, with labels, values and options", () => {
  const snapshot = [
    "- generic [active] [ref=e1]:",
    "  - 'link \"Current language: English\" [ref=e7] [cursor=pointer]':",
    '    - /url: "#"',
    "  - menuitem [ref=e45] [cursor=pointer]:",
    "    - paragraph [ref=e46]: Calculate a Price",
    '  - textbox "What ZIP Code are you mailing from?" [ref=f7e42]: "77449"',
    '  - combobox "What\'s the Time you plan to mail the item?" [ref=f7e55]:',
    '    - option "before 6:00 a.m."',
    '    - option "between 8:00 a.m. - 8:30 a.m." [selected]',
    '  - button "Submit" [disabled] [ref=e60]',
    '  - heading "Calculate a Price" [level=1] [ref=e61]',
  ].join("\n");

  assert.deepEqual(
    elementTable(snapshot).map(({ ref, role, label, value, operations, options }) => ({
      ref,
      role,
      label,
      value,
      operations,
      options,
    })),
    [
      {
        ref: "e7",
        role: "link",
        label: "Current language: English",
        value: undefined,
        operations: ["CLICK"],
        options: [],
      },
      {
        ref: "e45",
        role: "menuitem",
        label: "Calculate a Price",
        value: undefined,
        operations: ["CLICK"],
        options: [],
      },
      {
        ref: "f7e42",
        role: "textbox",
        label: "What ZIP Code are you mailing from?",
        value: "77449",
        operations: ["TYPE_TEXT"],
        options: [],
      },
      {
        ref: "f7e55",
        role: "combobox",
        label: "What's the Time you plan to mail the item?",
        value: "between 8:00 a.m. - 8:30 a.m.",
        operations: ["SELECT"],
        options: ["before 6:00 a.m.", "between 8:00 a.m. - 8:30 a.m."],
      },
    ],
  );
});
