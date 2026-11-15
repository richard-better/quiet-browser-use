import { z } from "zod";

/**
 * A status-like field as a client reads it off the wire. A client build can predate the runtime
 * it talks to (a TestFlight release, a browser tab that has not reloaded), so a value it does not
 * know becomes the literal "unknown", which it renders neutrally, instead of failing the record.
 * The runtime's own schemas stay strict so a real bug there is still caught.
 */
export function lenientEnum<const Values extends readonly string[]>(values: Values) {
  const known = new Set<string>(values);
  return z.string().transform((value): Values[number] | "unknown" => {
    if (!known.has(value)) return "unknown";
    // SAFETY: `known` was built from `values`, and the check above confirmed `value` is one of
    // its members, so this narrows `string` back to the literal union it came from.
    return value as Values[number];
  });
}
