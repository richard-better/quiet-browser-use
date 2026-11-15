/**
 * What the environment showed the model, read from the requests the proxy carried. The Track-A
 * grader asks whether the expected value was observed; each arm observes through its own tools,
 * so the one measure all three share is the text that reached the model as input it did not
 * write: tool results, and user, developer or system messages. The model's own messages, tool
 * calls and reasoning are left out, so a guessed answer never counts as its own evidence.
 * Images carry no text here: a value read only from a screenshot is not counted as observed.
 */
import { z } from "zod";
import type { JourneyTrace } from "../../packages/browser/evals/shared/gemini";

const json = z.json();
const textPart = z.object({ type: z.string().optional(), text: z.string() }).catchall(json);
const content = z.union([z.string(), z.array(z.union([textPart, json]))]);
const item = z
  .object({
    type: z.string().optional(),
    role: z.string().optional(),
    content: json.optional(),
    output: json.optional(),
  })
  .catchall(json);

function texts(value: unknown): string[] {
  const parsed = content.safeParse(value);
  if (!parsed.success) return [];
  if (typeof parsed.data === "string") return [parsed.data];
  return parsed.data.flatMap((part) => {
    const text = textPart.safeParse(part);
    return text.success ? [text.data.text] : [];
  });
}

/** The environment's text in one Responses request body's `input`. */
export function environmentText(body: unknown): string[] {
  const request = z
    .object({ input: z.union([z.string(), z.array(json)]).optional() })
    .safeParse(body);
  if (!request.success) return [];
  const found: string[] = [];
  const input = request.data.input;
  if (typeof input === "string") return [input];
  for (const entry of input ?? []) {
    const parsed = item.safeParse(entry);
    if (!parsed.success) continue;
    const { type, role } = parsed.data;
    if (type === "function_call_output" || type === "custom_tool_call_output")
      found.push(...texts(parsed.data.output));
    else if ((type === undefined || type === "message") && role !== "assistant")
      found.push(...texts(parsed.data.content));
  }
  return found;
}

/** The grader's trace for a run: one observation holding everything the model was shown. */
export function evidenceTrace(text: Iterable<string>): JourneyTrace[] {
  return [
    {
      tool: "model-input",
      input: {},
      result: {
        status: "succeeded",
        observation: {
          id: "model-input",
          url: "",
          title: "",
          text: [...text].join("\n"),
          elements: [],
        },
      },
    },
  ];
}
