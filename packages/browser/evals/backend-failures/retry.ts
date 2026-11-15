import { wrapLanguageModel, type LanguageModel } from "ai";
import { z } from "zod";
const httpError = z.object({
  statusCode: z.number(),
  responseHeaders: z.record(z.string(), z.string()).optional(),
});
export async function retryModelCall<T>(
  call: () => Promise<T>,
  options: {
    sleep?: (ms: number) => Promise<void>;
    now?: () => number;
    signal?: AbortSignal;
  } = {},
): Promise<T> {
  const now = options.now ?? Date.now;
  const started = now();
  const sleep =
    options.sleep ??
    ((ms) =>
      new Promise<void>((resolve, reject) => {
        const signal = options.signal;
        signal?.throwIfAborted();
        const abort = () => {
          clearTimeout(timer);
          reject(signal?.reason ?? new Error("Aborted"));
        };
        const timer = setTimeout(() => {
          signal?.removeEventListener("abort", abort);
          resolve();
        }, ms);
        signal?.addEventListener("abort", abort, { once: true });
      }));
  for (let attempt = 0; ; attempt++) {
    options.signal?.throwIfAborted();
    try {
      return await call();
    } catch (error) {
      const parsed = httpError.safeParse(error);
      if (
        !parsed.success ||
        attempt >= 2 ||
        !(
          parsed.data.statusCode === 429 ||
          (parsed.data.statusCode >= 500 && parsed.data.statusCode <= 599)
        )
      )
        throw error;
      const headers = new Headers(parsed.data.responseHeaders);
      const retryAfter = headers.get("retry-after");
      let delay = 1000 * 2 ** attempt;
      if (retryAfter) {
        const seconds = Number(retryAfter);
        const requested = Number.isFinite(seconds)
          ? seconds * 1000
          : Date.parse(retryAfter) - now();
        if (Number.isFinite(requested)) delay = Math.max(delay, requested);
      }
      // Never retry earlier than requested; abandon rather than truncate a long Retry-After.
      if (now() - started + delay > 120_000) throw error;
      await sleep(delay);
    }
  }
}
export function resilientModel(model: LanguageModel) {
  return wrapLanguageModel({
    // SAFETY: callers pass SDK models constructed by languageModel, never gateway string IDs.
    model: model as Exclude<LanguageModel, string>,
    middleware: {
      specificationVersion: "v4",
      wrapGenerate: async ({ doGenerate, params }) =>
        retryModelCall(async () => await doGenerate(), { signal: params.abortSignal }),
    },
  });
}
