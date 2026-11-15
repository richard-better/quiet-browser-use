import assert from "node:assert/strict";
import { test } from "node:test";
import { jevFinishCheck } from "./jev-checks";

test("completion checks send the proposed answer and all verified quotes independently of the bounded page, and judge support and completion apart", async () => {
  const sent: {
    state: { answer?: string; evidence?: { url: string; quote: string }[]; page: { text: string } };
  }[] = [];
  const realFetch = globalThis.fetch;
  let supported = true;
  let complete = true;
  globalThis.fetch = async (_url, init) => {
    sent.push(JSON.parse(String(init?.body)));
    return Response.json({
      answers: {
        supported: {
          choice: supported ? "SUPPORTED" : "UNSUPPORTED",
          confidence: 1,
          probabilities: {},
        },
        complete: {
          choice: complete ? "COMPLETE" : "INCOMPLETE",
          confidence: 1,
          probabilities: {},
        },
      },
    });
  };
  try {
    const check = jevFinishCheck("key");
    const page = {
      url: "https://rates.example/",
      title: "Rates",
      text: "- text: header\n".repeat(1_000),
    };
    const evidence = [
      { url: "https://rates.example/previous", quote: "Medium box $24.35" },
      { url: page.url, quote: "Large box $32.90" },
    ];
    const input = {
      goal: "Compare shipping prices",
      answer: "Medium is $24.35; large is $32.90.",
      page,
      evidence,
      history: [],
    };
    assert.deepEqual(await check(input), { supported: true, complete: true });
    assert.equal(sent[0]?.state.answer, input.answer);
    supported = false;
    assert.deepEqual(await check({ ...input, answer: "Medium is $17.15." }), {
      supported: false,
      complete: true,
    });
    supported = true;
    complete = false;
    assert.deepEqual(await check({ ...input, answer: "Medium is $24.35; large not checked." }), {
      supported: true,
      complete: false,
    });
    assert.deepEqual(sent[0]?.state.evidence, evidence);
    assert.equal(sent[1]?.state.answer, "Medium is $17.15.");
    assert.ok(sent[0]!.state.page.text.length <= 6_000);
  } finally {
    globalThis.fetch = realFetch;
  }
});
