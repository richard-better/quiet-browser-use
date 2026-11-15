import { z } from "zod";
import { identifierSchema } from "../shared/fields";

/**
 * Quiet asking the owner. An ask is one of Quiet's chat messages that ends in a question: its
 * choices travel with the message, and the owner answers with an ordinary message of their own
 * that names the ask (`answering`). Quiet keeps working after it asks and waits for the answer
 * only when it cannot go further without it.
 */

const choiceSchema = z.string().trim().min(1).max(40);
const choicesSchema = z
  .array(choiceSchema)
  .min(2)
  .max(4)
  .refine((choices) => new Set(choices).size === choices.length, "Choices must be distinct.");

/** The rules on a question's choices: a default among them, and several picks only from them. */
function choiceRules<
  T extends z.ZodType<{ choices?: string[]; multiSelect?: true; default?: string }>,
>(schema: T) {
  return schema
    .refine(
      (asked) => asked.default === undefined || asked.choices?.includes(asked.default) === true,
      "The default must be one of the choices.",
    )
    .refine(
      (asked) => asked.multiSelect === undefined || asked.choices !== undefined,
      "multiSelect needs choices.",
    );
}

/** One question of a form: the sheet answers two or three of them together. */
export const quietAskFormQuestionSchema = choiceRules(
  z.object({
    question: z.string().trim().min(1).max(500),
    choices: choicesSchema.optional(),
    multiSelect: z.literal(true).optional(),
    default: choiceSchema.optional(),
  }),
);
export type QuietAskFormQuestion = z.infer<typeof quietAskFormQuestionSchema>;

/** What an ask carries beside its message. */
const askFields = {
  /** One-tap answers to the question the message ends with. */
  choices: choicesSchema.optional(),
  /** The owner may pick several; answered in the sheet. */
  multiSelect: z.literal(true).optional(),
  /**
   * One of the choices: what Quiet goes with if no answer has come when it must continue. Shown
   * selected, so the owner sees what happens if they do nothing.
   */
  default: choiceSchema.optional(),
  /** Two or three questions answered together in the sheet, instead of `choices`. */
  form: z.array(quietAskFormQuestionSchema).min(2).max(3).optional(),
};
function askRules<T extends z.ZodType<z.infer<z.ZodObject<typeof askFields>>>>(schema: T) {
  return choiceRules(schema).refine(
    (ask) =>
      ask.form === undefined ||
      (ask.choices === undefined && ask.multiSelect === undefined && ask.default === undefined),
    "A form carries its own choices; leave choices, multiSelect and default out.",
  );
}

/** The ask's shape on a message, without the message itself. */
export const quietAskSchema = askRules(z.object(askFields));
export type QuietAsk = z.infer<typeof quietAskSchema>;

/** `ask_user`'s input: Quiet's message, ending in the question, and what it asks with. */
export const quietAskInputSchema = askRules(
  z.object({ message: z.string().trim().min(1).max(4_000), ...askFields }),
);
export type QuietAskInput = z.infer<typeof quietAskInputSchema>;

/** The owner's answer to one question: the choices they picked and any words of their own. */
export const quietAskAnswerSchema = z.object({
  choices: z.array(choiceSchema).max(4),
  text: z.string().trim().min(1).max(10_000).optional(),
});
export type QuietAskAnswer = z.infer<typeof quietAskAnswerSchema>;

/**
 * On an owner message: the ask it answers. `answers` holds the structured picks when they came
 * from a tap or the sheet, one per question (one for an ask without a form); the message's own
 * words are what the owner's bubble shows.
 */
export const quietAnsweringSchema = z.object({
  ask: identifierSchema,
  answers: z.array(quietAskAnswerSchema).min(1).max(3).optional(),
});
export type QuietAnswering = z.infer<typeof quietAnsweringSchema>;

/** The questions an ask puts to the owner: its form, or the one question its message ends with. */
export function askQuestions(ask: QuietAsk & { message: string }): QuietAskFormQuestion[] {
  if (ask.form) return ask.form;
  const question: QuietAskFormQuestion = { question: ask.message };
  if (ask.choices) question.choices = ask.choices;
  if (ask.multiSelect) question.multiSelect = ask.multiSelect;
  if (ask.default) question.default = ask.default;
  return [question];
}

/** Whether an ask is answered in the sheet: a form, or several choices picked together. */
export function askInSheet(ask: Pick<QuietAsk, "form" | "multiSelect">) {
  return Boolean(ask.form || ask.multiSelect);
}

/** The owner's words for answers picked on the sheet: the answer alone, or each under its question. */
export function askAnswerText(
  questions: readonly { question: string }[],
  answers: readonly QuietAskAnswer[],
) {
  const words = (answer: QuietAskAnswer | undefined) =>
    answer ? [...answer.choices, ...(answer.text ? [answer.text] : [])].join(", ") : "";
  if (questions.length === 1) return words(answers[0]);
  return questions
    .map(({ question }, index) => `${question}\n${words(answers[index]) || "(no answer)"}`)
    .join("\n\n");
}

const ANSWER_MARKER = /^\[Answer to your question \(ask ([^)\s]+)\): ([\s\S]*)\]$/;
const RELAYED_MARKER =
  /^\[Answer to T3 Code's question \(ask ([^)\s]+)\), which Quiet sends to T3 Code itself\. It answers T3 Code, not you\.\]$/;

/**
 * The content of an owner message that answers an ask: a first block naming the ask and its
 * question, which Quiet reads, then the owner's own words, which their bubble shows. A frontloaded
 * answer can arrive in the middle of unrelated work, so it names the question it answers.
 */
export function answerContent(ask: string, question: string, text: string) {
  return [
    { type: "text" as const, text: `[Answer to your question (ask ${ask}): ${question}]` },
    { type: "text" as const, text },
  ];
}

/**
 * The content of an owner message that answers T3 Code's question, which Quiet relayed to them as
 * an ask: a first block naming the ask, which says the answer is T3 Code's, then the owner's own
 * words. It names no question: T3 Code wrote it, so it never sits among the owner's words, and the
 * answer never reads as one to a question of Quiet's.
 */
export function relayedAnswerContent(ask: string, text: string) {
  return [
    {
      type: "text" as const,
      text: `[Answer to T3 Code's question (ask ${ask}), which Quiet sends to T3 Code itself. It answers T3 Code, not you.]`,
    },
    { type: "text" as const, text },
  ];
}

/**
 * The entry kind of the owner's answer to T3 Code's question. It asks Quiet nothing, so it starts
 * no run: Quiet's agent reads it with its next input, and the chat shows it as the owner's message.
 */
export const RELAYED_ANSWER_ENTRY = "quiet.relayed-answer";

const contentBlocksSchema = z.array(
  z.looseObject({ type: z.string(), text: z.string().optional() }),
);
type MessageContent = string | readonly { type: string; text?: string | undefined }[];

/** A message's words: its text, or its text blocks joined, without attachments. */
export function messageText(content: MessageContent) {
  const words = z.string().safeParse(content);
  if (words.success) return words.data;
  return contentBlocksSchema
    .parse(content)
    .flatMap((part) => (part.type === "text" && part.text ? [part.text] : []))
    .join("\n");
}

/** An owner message's answer: to Quiet's question, which it names, or to T3 Code's (`relayed`). */
export type ParsedAnswer =
  | { ask: string; question: string; text: string; relayed?: undefined }
  | { ask: string; question?: undefined; text: string; relayed: "t3" };

/**
 * The ask an owner message answers, the question of Quiet's it names or that it answers T3 Code,
 * and the owner's own words, read back from its content.
 */
export function parseAnswerContent(content: MessageContent): ParsedAnswer | undefined {
  const blocks = contentBlocksSchema.safeParse(content);
  if (!blocks.success) return undefined;
  const [marker, ...rest] = blocks.data;
  const head = marker?.type === "text" ? (marker.text ?? "") : "";
  const named = ANSWER_MARKER.exec(head);
  if (named) return { ask: named[1]!, question: named[2]!, text: messageText(rest) };
  const relayed = RELAYED_MARKER.exec(head);
  if (relayed) return { ask: relayed[1]!, text: messageText(rest), relayed: "t3" };
  return undefined;
}

/** What `ask_user` returns: the ask is posted and Quiet keeps working. */
export function askPostedText(askId: string, timeoutMs: number) {
  return `Asked (ask ${askId}). Keep doing the work that does not depend on the answer; it reaches you as the owner's message. Call ask_user_wait when you cannot go further without it. After ${Math.round(timeoutMs / 60_000)} minutes without an answer, the wait ends and you continue on your best judgment or the defaults.`;
}

/** What `ask_user_wait` returns once an owner message arrives; the message itself follows. */
export const ASK_WAIT_RELEASED =
  "The owner wrote to you; their message follows. Read it and continue.";

const QUESTION_TIMED_OUT =
  "No answer yet. Continue on your best judgment and state what you assumed in your final reply. If the owner answers later, their answer reaches you as a message.";

/**
 * What `ask_user_wait` returns when time is up on asks that offered defaults: the owner saw them
 * selected, so Quiet goes with them.
 */
const QUESTION_DEFAULTED_PREFIX =
  "No answer in time. Go with the defaults the owner saw selected, and state what you assumed in your final reply. If the owner answers later, their answer reaches you as a message.\n";

/** What Quiet reads when time is up: the plain timeout, or the defaults the asks offered. */
export function questionTimedOutText(
  questions: readonly { question: string; default?: string | undefined }[],
) {
  const defaults = questions.flatMap((asked) =>
    asked.default === undefined ? [] : [`- ${asked.question}: ${asked.default}`],
  );
  return defaults.length
    ? `${QUESTION_DEFAULTED_PREFIX}${defaults.join("\n")}`
    : QUESTION_TIMED_OUT;
}
