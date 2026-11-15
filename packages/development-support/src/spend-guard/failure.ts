import { z } from "zod";

/** Normalize a rejected transport or authority operation at its exception boundary. */
export function paidRunFailure(cause: unknown): Error {
  const error = z.instanceof(Error).safeParse(cause);
  return error.success ? error.data : new Error(String(cause));
}
