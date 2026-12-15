import { z } from "zod";

/** A name a fill's text refers to as `%name%`. */
export const BROWSER_VARIABLE_NAME = /^[A-Za-z][A-Za-z0-9_]{0,63}$/u;

/** A `%name%` in a fill's text. */
export const BROWSER_VARIABLE_REFERENCE = /%([A-Za-z][A-Za-z0-9_]{0,63})%/u;

/** An origin as `URL.origin` writes it, such as `https://example.com`. */
const origin = z.url().refine((value) => {
  try {
    return new URL(value).origin === value;
  } catch {
    return false;
  }
}, "Give an origin such as https://example.com, without a path.");

/**
 * Trusted internal handoff of the owner's values, such as a phone number, that a fill types for
 * `%name%`; never part of model-facing browser inputs or results. `origins`, when given, are the
 * only sites the value may be typed into. A value is at least 4 characters: a shorter one is easy
 * to guess from what is left around a redaction, and redacting it everywhere would garble pages.
 */
export const browserVariablesSchema = z
  .record(
    z.string().regex(BROWSER_VARIABLE_NAME),
    z
      .object({
        value: z.string().min(4, "A variable's value needs at least 4 characters.").max(10_000),
        origins: z.array(origin).min(1).max(20).optional(),
      })
      .strict(),
  )
  .refine((variables) => Object.keys(variables).length <= 50, "At most 50 variables.");
export type BrowserVariables = z.infer<typeof browserVariablesSchema>;
