/** The stock model for runs, approval reviews, onboarding and welcome conversations. */
export const DEFAULT_MODEL_ID = "gemini-3.8-flash";

/** The stock model reached directly with the owner's Google key. */
export const DEFAULT_GOOGLE_MODEL = `google/${DEFAULT_MODEL_ID}` as const;

/** An unconfigured installation has no model until the owner connects a provider. */
export function defaultModel(options: { google: boolean }): string | undefined {
  return options.google ? DEFAULT_GOOGLE_MODEL : undefined;
}
