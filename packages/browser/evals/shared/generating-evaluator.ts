/**
 * The control for the Jev loop: a generating model answering the same enumerated questions, from
 * the same state, through the same executor. `jev.ts` measures an evaluation model against a
 * generating one that writes its own calls, which confounds two changes at once - the model and
 * the action space. This arm changes only the model, so what is left is the action space.
 *
 * The questions come from `jevQuestions`, so the option wording is identical to Jev's; only the
 * rendering differs, because a chat model needs them as prose and a JSON reply rather than as
 * typed heads. The reply carries a confidence, which the loop's DONE gate reads exactly as it
 * reads Jev's probability for the chosen option.
 */
import { generateText, type LanguageModel } from "ai";
import { z } from "zod";
import {
  jevQuestions,
  jevState,
  type JevAnswers,
  type JevEvaluator,
  type JevQuestions,
} from "../browser-loop/index";

/**
 * One answer per question the loop asked, keyed by question name: an option for a choice, a word
 * or a probability for a yes-or-no judgment. Keys follow the questions rather than a fixed list,
 * because the loop asks one value question per field and one option question per dropdown.
 */
const replySchema = z
  .object({ operation: z.string(), confidence: z.number().min(0).max(1).optional() })
  .catchall(z.union([z.string(), z.number(), z.boolean()]));

/**
 * Takes the option a reply meant. A chat model asked to answer with an option name frequently
 * answers with the whole line it was shown - "1: textbox: Reference" for option "1" - and
 * refusing that would measure its formatting rather than its choice, which is not what this arm
 * is for. Anything that still does not name an offered option is left alone for the executor to
 * refuse, because a target that was never offered is not a formatting problem.
 */
function namedOption(answer: string, options: readonly string[]): string {
  if (options.includes(answer)) return answer;
  const head = answer.split(":")[0]?.trim() ?? "";
  if (options.includes(head)) return head;
  const matched = options.filter((option) => answer.trim().startsWith(`${option} `));
  return matched.length === 1 ? matched[0]! : answer;
}

/** Turns one reply into the answer shape the executor already reads, targets included. */
export function generatedAnswers(
  reply: z.infer<typeof replySchema>,
  questions: Partial<JevQuestions> = {},
): JevAnswers {
  const optionsFor = (question: string) => {
    const criteria = z.record(z.string(), z.unknown()).safeParse(questions[question]?.criteria);
    return criteria.success ? Object.keys(criteria.data) : [];
  };
  const operation = namedOption(reply.operation, optionsFor("operation"));
  const answers: JevAnswers = {
    operation: {
      type: "choice",
      choice: operation,
      probabilities: { [operation]: reply.confidence ?? 1 },
    },
  };
  for (const [question, answer] of Object.entries(reply)) {
    if (question === "operation" || question === "confidence") continue;
    const offered = optionsFor(question);
    if (offered.length) {
      answers[question] = { type: "choice", choice: namedOption(String(answer), offered) };
      continue;
    }
    const probability = z.number().safeParse(answer);
    let yes = answer === true ? 1 : 0;
    if (probability.success) yes = probability.data;
    answers[question] = { type: "boolean", probability: yes };
  }
  return answers;
}

/** Renders the typed questions as the prose and reply shape a chat model can answer. */
export function generatingPrompt(questions: JevQuestions, state: ReturnType<typeof jevState>) {
  const asked = z.object({
    type: z.enum(["choice", "score", "noul"]),
    instructions: z.string(),
    criteria: z.record(z.string(), z.string().nullable()).optional(),
  });
  const sections = Object.entries(questions).map(([name, question]) => {
    const parsed = asked.parse(question);
    const head = `${name}\n${parsed.instructions}`;
    if (!parsed.criteria) return `${head}\n  Answer a probability from 0 to 1.`;
    const options = Object.entries(parsed.criteria)
      .map(([option, description]) => `  ${option}: ${description ?? ""}`)
      .join("\n");
    return `${head}\n${options}`;
  });
  const keys = Object.entries(questions)
    .map(([name, question]) =>
      question.type === "noul" ? `"${name}": <0 to 1>` : `"${name}": "<option>"`,
    )
    .join(", ");
  return [
    "Answer every question below about the state that follows.",
    ...sections,
    `State:\n${JSON.stringify(state, null, 2)}`,
    `Reply with exactly one JSON object: {${keys}, "confidence": <0 to 1 for the chosen ` +
      "operation>}. Answer every question, including the target questions, even when the chosen " +
      "operation does not use them. Use option names exactly as written.",
  ].join("\n\n");
}

/** `model` is injected, so a caller chooses the provider as well as the model. */
export function generatingEvaluator(options: {
  model: LanguageModel;
  /** Named by the caller: a model instance's own id is not the id the report should carry. */
  modelId: string;
}): JevEvaluator {
  const ask = async (prompt: string, signal: AbortSignal) => {
    const started = Date.now();
    const result = await generateText({
      model: options.model,
      prompt,
      maxOutputTokens: 2048,
      abortSignal: signal,
    });
    return {
      text: result.text,
      milliseconds: Date.now() - started,
      usage: {
        input: result.usage.inputTokens ?? 0,
        output: result.usage.outputTokens ?? 0,
        total: result.usage.totalTokens ?? 0,
      },
    };
  };
  return {
    async decide(view, signal) {
      const questions = jevQuestions(view);
      const asked = await ask(generatingPrompt(questions, jevState(view)), signal);
      const reply = replySchema.parse(JSON.parse(extractObject(asked.text)));
      return {
        answers: generatedAnswers(reply, questions),
        modelId: options.modelId,
        milliseconds: asked.milliseconds,
        usage: asked.usage,
      };
    },
    async judge(input, signal) {
      const asked = await ask(
        [
          input.instructions,
          `State:\n${JSON.stringify(input.state, null, 2)}`,
          'Reply with exactly one JSON object: {"probability": <0 to 1 that the answer is yes>}.',
        ].join("\n\n"),
        signal,
      );
      const reply = z
        .object({ probability: z.number().min(0).max(1) })
        .parse(JSON.parse(extractObject(asked.text)));
      return {
        probability: reply.probability,
        milliseconds: asked.milliseconds,
        usage: asked.usage,
      };
    },
    async choose(input, signal) {
      const options_ = Object.entries(input.options)
        .map(([option, description]) => `  ${option}: ${description}`)
        .join("\n");
      const asked = await ask(
        [
          input.instructions,
          `State:\n${JSON.stringify(input.state, null, 2)}`,
          `Options:\n${options_}`,
          'Reply with exactly one JSON object: {"pick": "<option name>", "confidence": <0 to 1>}. ' +
            "Use the option name exactly as written, never its description.",
        ].join("\n\n"),
        signal,
      );
      const reply = z
        .object({ pick: z.string(), confidence: z.number().min(0).max(1).optional() })
        .parse(JSON.parse(extractObject(asked.text)));
      return {
        choice: reply.pick,
        confidence: reply.confidence ?? 1,
        milliseconds: asked.milliseconds,
        usage: asked.usage,
      };
    },
  };
}

export function extractObject(raw: string): string {
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start < 0 || end <= start) throw new Error(`The model returned no JSON object: ${raw}`);
  return raw.slice(start, end + 1);
}
