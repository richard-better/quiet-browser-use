import { z } from "zod";
export const cases = ["save", "search", "checkout", "transient", "analytics"] as const;
export type Case = (typeof cases)[number];
export const evidenceSchema = z.object({
  id: z.enum(cases),
  attempts: z.number().int().nonnegative(),
  successes: z.number().int().nonnegative(),
  analyticsRequests: z.number().int().nonnegative(),
  unexpectedRequests: z.number().int().nonnegative(),
  final: z.string(),
});
export type Evidence = z.infer<typeof evidenceSchema>;
export function backend(id: Case) {
  const state = { attempts: 0, successes: 0, analyticsRequests: 0, unexpectedRequests: 0 };
  return {
    state,
    respond(method: string, path: string) {
      const expected = `/api/${id === "analytics" ? "save" : id}`;
      if (
        method !== "POST" ||
        (path !== expected && !(id === "analytics" && path === "/api/analytics"))
      ) {
        state.unexpectedRequests++;
        return 400;
      }
      if (path === "/api/analytics") {
        state.analyticsRequests++;
        return 500;
      }
      state.attempts++;
      let status = 500;
      if (id === "analytics" || (id === "transient" && state.attempts > 1)) status = 200;
      else if (id === "checkout") status = 401;
      else if (id === "search") status = 503;
      else if (id === "transient") status = 502;
      if (status === 200) state.successes++;
      return status;
    },
  };
}
