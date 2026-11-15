import { describe, expect, test } from "bun:test";
import { pageManifestSchema } from "./pages";

describe("page manifest", () => {
  test("keeps what the agent and Quiet write, including fields it does not know", () => {
    const manifest = {
      title: "Coffee Week map",
      description: "14 spots across Budapest",
      display: "card",
      thread: "t_8f3",
      created: "2026-10-28T16:10:00Z",
      updated: "2026-10-28T17:42:00Z",
      schedule: "sch_21",
      accent: "teal",
    };
    expect(pageManifestSchema.parse(manifest)).toEqual(manifest);
  });

  test("refuses a display a client cannot show", () => {
    expect(pageManifestSchema.safeParse({ display: "popup" }).success).toBe(false);
  });
});
