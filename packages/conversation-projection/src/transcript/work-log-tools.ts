import { z } from "zod";
import type { JsonValue } from "../messages/messages";
import type { NormalizedToolCall } from "./types";

/**
 * The parts of tool arguments and results the work log reads. Every field is optional and a
 * field of the wrong shape reads as missing, so one odd value never hides a whole step.
 */
const text = z.string().optional().catch(undefined);
const flag = z.boolean().optional().catch(undefined);
const texts = z.array(z.string()).optional().catch(undefined);

export const browserDetailsSchema = z.object({
  status: text,
  /** A helper's page steps report success as `ok`. */
  ok: flag,
  url: text,
  tab: text,
  message: text,
  signedInAs: text,
  observation: z
    .object({
      title: text,
      url: text,
      textUnchangedFrom: text,
      changes: z
        .object({
          added: z.array(z.json()).optional().catch(undefined),
          removed: z.array(z.json()).optional().catch(undefined),
        })
        .optional()
        .catch(undefined),
    })
    .optional()
    .catch(undefined),
  tabs: z
    .array(z.object({ id: text, title: text, url: text, active: flag }))
    .optional()
    .catch(undefined),
  code: z.object({ error: text }).optional().catch(undefined),
  handoff: z.object({ reason: text }).optional().catch(undefined),
});
export type BrowserDetails = z.infer<typeof browserDetailsSchema>;

export const threadStartResultSchema = z.object({ thread: text });

const helperSummarySchema = z.object({
  thread: text,
  title: text,
  report: z.object({ status: text, answer: text }).optional().catch(undefined),
});

export const threadWaitResultSchema = z.object({
  reported: z.array(helperSummarySchema).catch([]),
  running: z.array(z.string()).catch([]),
});

const toolArgsSchema = z.object({
  code: text,
  intent: text,
  operation: text,
  url: text,
  reason: text,
  title: text,
  task: text,
  thread: text,
  threads: texts,
  timeoutSeconds: z.number().optional().catch(undefined),
  status: text,
  answer: text,
  name: text,
  action: text,
  search: text,
  screenshot: flag,
  tab: text,
  text,
  key: text,
  direction: text,
  checked: flag,
  values: texts,
  operations: z
    .array(z.object({ action: text, name: text }))
    .optional()
    .catch(undefined),
  actions: z
    .array(z.object({ type: text, text, key: text }))
    .optional()
    .catch(undefined),
});
export type ToolArgs = z.infer<typeof toolArgsSchema>;

/** A call's arguments, read through the fields the work log knows. */
export function toolArgs(call: NormalizedToolCall): ToolArgs {
  return toolArgsSchema.safeParse(call.args ?? {}).data ?? {};
}

function parseJson(value: string): JsonValue | undefined {
  try {
    return z.json().safeParse(JSON.parse(value)).data;
  } catch {
    return undefined;
  }
}

const envelopeSchema = z.object({ details: z.json() });

/** The body of a call's result: its `details` when the runtime wrapped it, else the whole of it. */
export function toolResultBody(call: NormalizedToolCall): JsonValue | undefined {
  if (!call.preview) return undefined;
  const json = parseJson(call.preview);
  const envelope = envelopeSchema.safeParse(json);
  return envelope.success ? envelope.data.details : json;
}

/** A call's result read through `schema`, or undefined when it has none of that shape. */
export function toolResult<Output>(
  call: NormalizedToolCall,
  schema: z.ZodType<Output>,
): Output | undefined {
  const body = toolResultBody(call);
  return body === undefined ? undefined : schema.safeParse(body).data;
}

const errorSchema = z.object({ message: z.string() });

/** The message inside an error a script threw as JSON, such as `{"name":…,"message":…}`. */
export function thrownMessage(value: string) {
  const json = parseJson(value);
  const one = errorSchema.safeParse(json);
  if (one.success) return one.data.message;
  return z.array(errorSchema).safeParse(json).data?.[0]?.message;
}
