/**
 * WebJudge, Online-Mind2Web's published judge (`WebJudge_Online_Mind2Web_eval` in
 * `evals/online-mind2web/upstream/webjudge_online_mind2web.py`), ported step for step:
 *
 * 1. Key points: the model lists the task's explicit requirements.
 * 2. Key screenshots: the model scores each trajectory screenshot from 1 to 5 for how much it
 *    shows of the task's completion; those scoring at least the threshold (3, the published
 *    setting) are kept, at most 50, with the first paragraph of each one's reasoning.
 * 3. Outcome: the model reads the task, the key points, the action history and the kept
 *    screenshots with their reasons, and answers `Status: "success"` or `"failure"`.
 *
 * The prompts are read from the vendored upstream file, not retyped. The judge sees what the
 * published one sees and nothing else: no final answer (upstream's Online-Mind2Web mode takes
 * none, and its README says the action history must not carry it) and no page text.
 *
 * Where the port must differ, it says so: upstream sends Chat Completions with `temperature=0`
 * and `max_tokens=512`; the Codex backend takes neither, and a reasoning model at the published
 * recommendation (GPT-6 Luna, medium effort) needs more than 512 output tokens. Upstream labels
 * the outcome step's JPEG images `image/png`; the port labels them `image/jpeg`.
 */
import { readFileSync } from "node:fs";
import { z } from "zod";

const UPSTREAM_PATH = new URL(
  "../../online-mind2web/upstream/webjudge_online_mind2web.py",
  import.meta.url,
);
export const UPSTREAM_COMMIT = "1a8db93168d5d7870402b7f453160e1c557153c8";
const upstream = readFileSync(UPSTREAM_PATH, "utf8");

const literals = [...upstream.matchAll(/"""([\s\S]*?)"""/g)].map((match) => match[1]!);
if (literals.length !== 7)
  throw new Error(
    `Expected 7 prompt literals in ${UPSTREAM_PATH.pathname}, found ${literals.length}.`,
  );
/** The published prompts, in the order the upstream file defines them. */
export const PROMPTS = {
  keyPointsSystem: literals[0]!,
  keyPoints: literals[1]!,
  imageSystem: literals[2]!,
  image: literals[3]!,
  outcomeSystem: literals[4]!,
  outcome: literals[5]!,
  outcomeWithoutImages: literals[6]!,
};
export const MAX_IMAGE = Number(/^MAX_IMAGE\s*=\s*(\d+)/m.exec(upstream)?.[1]);
/** `--score_threshold 3` in upstream's `script/eval.sh`, and `run.py`'s default. */
export const SCORE_THRESHOLD = 3;

/** Python's `str.format` with named fields, as the upstream prompts use it. */
function format(template: string, values: Record<string, string>) {
  return template.replace(/\{\{|\}\}|\{(\w+)\}/g, (match, name: string | undefined) => {
    if (match === "{{") return "{";
    if (match === "}}") return "}";
    const value = values[name!];
    if (value === undefined) throw new Error(`No value for {${name}} in a WebJudge prompt.`);
    return value;
  });
}

/** Python's `str.splitlines()` boundaries. */
// oxlint-disable-next-line no-control-regex -- splitlines() breaks at \x1c to \x1e too.
const LINE_BREAK = /\r\n|[\n\r\v\f\x1c\x1d\x1e\x85\u2028\u2029]/;
const lstripLines = (text: string) =>
  text
    .split(LINE_BREAK)
    .map((line) => line.trimStart())
    .join("\n");

/** Python's `text.split(separator)[1]`: the part after the first separator, up to the next. */
function secondPart(text: string, separator: string) {
  const parts = text.split(separator);
  return parts.length > 1 ? parts[1]! : undefined;
}

/** Step 1's post-processing of the model's reply, as upstream does it. */
export function keyPointsOf(response: string) {
  const text = response.replaceAll("\n\n", "\n");
  const marked = secondPart(text, "**Key Points**:");
  if (marked !== undefined) return lstripLines(marked);
  return lstripLines(text.split("Key Points:").at(-1)!);
}

/** Step 2's reading of one screenshot's reply: its score (0 when unreadable) and its reasoning. */
export function imageVerdictOf(response: string) {
  const scoreText = secondPart(response, "Score");
  const thought = response
    .split("**Reasoning**:")
    .at(-1)!
    .trim()
    .replace(/^\n+/, "")
    .split("\n\n")[0]!
    .replaceAll("\n", " ");
  const score = scoreText === undefined ? undefined : /[1-5]/.exec(scoreText)?.[0];
  return score === undefined ? { score: 0, thought: "" } : { score: Number(score), thought };
}

/** `extract_predication` in upstream's `utils.py`, for this mode: 1 for success, else 0. */
export function predictionOf(response: string) {
  const status = secondPart(response.toLowerCase(), "status:");
  return status !== undefined && status.includes("success") ? 1 : 0;
}

/** One model call: a system prompt, a user text, and JPEG images as base64. */
export type JudgeCall = { system: string; text: string; images: string[] };
export type JudgeModel = (call: JudgeCall) => Promise<string>;

export type JudgeVerdict = {
  keyPoints: string;
  images: { score: number; response: string }[];
  /** The outcome step's user text, as upstream records it in `input_text`. */
  input: string;
  response: string;
  success: boolean;
};

/** Runs `fn` over `items`, at most `limit` at a time, keeping their order. */
async function mapLimited<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>) {
  const results: R[] = Array.from({ length: items.length });
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const index = next++;
        results[index] = await fn(items[index]!);
      }
    }),
  );
  return results;
}

export async function webJudge(options: {
  task: string;
  actions: readonly string[];
  /** The trajectory's screenshots, JPEG as base64, in order. */
  screenshots: readonly string[];
  model: JudgeModel;
  threshold?: number;
  /** Screenshot calls in flight at once; upstream sends them all together. */
  concurrency?: number;
}): Promise<JudgeVerdict> {
  const threshold = options.threshold ?? SCORE_THRESHOLD;
  const keyPoints = keyPointsOf(
    await options.model({
      system: PROMPTS.keyPointsSystem,
      text: format(PROMPTS.keyPoints, { task: options.task }),
      images: [],
    }),
  );
  const imageText = format(PROMPTS.image, { task: options.task, key_points: keyPoints });
  const responses = await mapLimited(options.screenshots, options.concurrency ?? 8, (image) =>
    options.model({ system: PROMPTS.imageSystem, text: imageText, images: [image] }),
  );
  const kept: string[] = [];
  const thoughts: string[] = [];
  const images = responses.map((response, index) => {
    const verdict = imageVerdictOf(response);
    if (verdict.score >= threshold) {
      kept.push(options.screenshots[index]!);
      if (verdict.thought !== "") thoughts.push(verdict.thought);
    }
    return { score: verdict.score, response };
  });
  const keptImages = kept.slice(0, MAX_IMAGE);
  const numbered = (lines: readonly string[]) =>
    lines.map((line, index) => `${index + 1}. ${line}`).join("\n");
  const input = format(keptImages.length ? PROMPTS.outcome : PROMPTS.outcomeWithoutImages, {
    task: options.task,
    last_actions: numbered(options.actions),
    key_points: keyPoints,
    thoughts: numbered(thoughts.slice(0, MAX_IMAGE)),
  });
  const response = await options.model({
    system: PROMPTS.outcomeSystem,
    text: input,
    images: keptImages,
  });
  return { keyPoints, images, input, response, success: predictionOf(response) === 1 };
}

const completed = z.object({
  output: z.array(
    z
      .object({
        type: z.string(),
        content: z
          .array(z.object({ type: z.string(), text: z.string().optional() }).loose())
          .optional(),
      })
      .loose(),
  ),
});

/**
 * A judge model reached through the benchmark proxy's Responses route, as upstream's
 * `OpenaiEngine` reaches its model: the system prompt, then one user message with the text and
 * the images at `detail: "high"`. Like upstream's `backoff`, a failed call is tried three times;
 * a refusal for the spend cap is not retried.
 */
export function proxiedJudgeModel(options: {
  responsesUrl: string;
  token: string;
  model: string;
  effort: string;
  /** Aborts the judge's calls, as when the batch is told to stop. */
  signal?: AbortSignal;
}): JudgeModel {
  return async (call) => {
    const body = {
      model: options.model,
      input: [
        { role: "system", content: call.system },
        {
          role: "user",
          content: [
            { type: "input_text", text: call.text },
            ...call.images.map((image) => ({
              type: "input_image",
              image_url: `data:image/jpeg;base64,${image}`,
              detail: "high",
            })),
          ],
        },
      ],
      reasoning: { effort: options.effort },
      store: false,
      stream: false,
    };
    let failure = "";
    for (let attempt = 1; attempt <= 3; attempt++) {
      const response = await fetch(`${options.responsesUrl}/responses`, {
        method: "POST",
        headers: { authorization: `Bearer ${options.token}`, "content-type": "application/json" },
        body: JSON.stringify(body),
        ...(options.signal ? { signal: options.signal } : {}),
      });
      if (response.ok) {
        const reply = completed.parse(await response.json());
        return reply.output
          .filter((item) => item.type === "message")
          .flatMap((item) => item.content ?? [])
          .map((part) => part.text ?? "")
          .join("");
      }
      failure = `${response.status}: ${(await response.text()).slice(0, 500)}`;
      if (response.status === 402) break;
      await new Promise((resolve) => setTimeout(resolve, 1_000 * 2 ** attempt));
    }
    throw new Error(`The judge model failed: ${failure}`);
  };
}
