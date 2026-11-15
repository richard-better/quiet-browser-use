import { expect, test } from "bun:test";
import {
  answerContent,
  askAnswerText,
  askQuestions,
  parseAnswerContent,
  quietAskInputSchema,
  relayedAnswerContent,
  questionTimedOutText,
} from "./asks";

test("an ask's default must be one of its choices", () => {
  const ask = {
    message: "Tokyo only, or Tokyo and Kyoto?",
    choices: ["Tokyo only", "Both"],
  };
  expect(quietAskInputSchema.safeParse({ ...ask, default: "Both" }).success).toBe(true);
  expect(quietAskInputSchema.safeParse({ ...ask, default: "Osaka" }).success).toBe(false);
});

test("a form carries its own choices", () => {
  const form = [
    { question: "How long?" },
    { question: "Which cities?", choices: ["Tokyo", "Kyoto"] },
  ];
  expect(quietAskInputSchema.safeParse({ message: "Two things:", form }).success).toBe(true);
  expect(
    quietAskInputSchema.safeParse({
      message: "Two things:",
      form,
      choices: ["a", "b"],
    }).success,
  ).toBe(false);
});

test("sheet answers read as the owner's words, each under its question when there are several", () => {
  expect(
    askAnswerText([{ question: "Where?" }], [{ choices: ["Vienna"], text: "via train" }]),
  ).toBe("Vienna, via train");
  expect(
    askAnswerText(
      [{ question: "How long?" }, { question: "Which cities?" }],
      [{ choices: [], text: "a week" }, { choices: [] }],
    ),
  ).toBe("How long?\na week\n\nWhich cities?\n(no answer)");
});

test("time running out names the defaults the owner saw selected", () => {
  const text = questionTimedOutText([{ question: "Which cities?", default: "Tokyo" }]);
  expect(text).toContain("- Which cities?: Tokyo");
  expect(questionTimedOutText([{ question: "Which cities?" }])).not.toContain("Which cities?");
});

test("an answer's content names its ask for Quiet and reads back as the owner's words", () => {
  const content = answerContent("12", "Tokyo only, or Tokyo and Kyoto?", "Both, please");
  expect(content[0]!.text).toBe(
    "[Answer to your question (ask 12): Tokyo only, or Tokyo and Kyoto?]",
  );
  expect(parseAnswerContent(content)).toEqual({
    ask: "12",
    question: "Tokyo only, or Tokyo and Kyoto?",
    text: "Both, please",
  });
  expect(parseAnswerContent("Both, please")).toBeUndefined();
  expect(parseAnswerContent([{ type: "text", text: "Both, please" }])).toBeUndefined();
});

test("an answer to T3 Code's question names its ask but no question, and says whom it answers", () => {
  const content = relayedAnswerContent("entry:9:0", "Use main");
  expect(content[0]!.text).toBe(
    "[Answer to T3 Code's question (ask entry:9:0), which Quiet sends to T3 Code itself. It answers T3 Code, not you.]",
  );
  expect(parseAnswerContent(content)).toEqual({
    ask: "entry:9:0",
    text: "Use main",
    relayed: "t3",
  });
  // The owner's own words cannot pass for an answer to T3 Code's question.
  expect(parseAnswerContent([{ type: "text", text: "Use main" }, ...content])).toBeUndefined();
});

test("a single question keeps the choices it offers", () => {
  expect(
    askQuestions({
      message: "Reserve it?",
      choices: ["Reserve it", "Not now"],
      default: "Not now",
    }),
  ).toEqual([{ question: "Reserve it?", choices: ["Reserve it", "Not now"], default: "Not now" }]);
});
