import { expect, test } from "bun:test";
import { quietClientRuntimeHealthSchema, quietRuntimeHealthSchema } from "./health";

const report = {
  observedAt: 1,
  running: true,
  revision: null,
  disk: null,
  services: [
    { id: "assistant", status: "ok", latencyMs: null, detail: null },
    { id: "service-from-a-newer-runtime", status: "ok", latencyMs: null, detail: null },
  ],
  codex: { status: "not-connected" },
};

test("clients leave out a service they do not know instead of rejecting the report", () => {
  expect(quietRuntimeHealthSchema.safeParse(report).success).toBe(false);
  expect(quietClientRuntimeHealthSchema.parse(report).services).toEqual([
    { id: "assistant", status: "ok", latencyMs: null, detail: null },
  ]);
});
