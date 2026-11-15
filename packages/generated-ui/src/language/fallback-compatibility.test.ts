import { expect, test } from "bun:test";
import { uiTextFallback } from "./fallback";
import { validateUiProgram } from "./program";
import fixtures from "./fallback-compatibility.json";

// Expected strings were captured from main before the visible-text refactor:
// "docs(replication): record review corrections and evidence" (79bf990e6).
test.each(fixtures)(
  "notification fallback remains unchanged for $component",
  ({ source, expected }) => {
    const program = validateUiProgram(source, { allowedMutationTools: [] });
    expect(program.status).toBe("ready");
    expect(program.diagnostics.filter((diagnostic) => diagnostic.severity === "error")).toEqual([]);
    expect(uiTextFallback(program, {}, { entityLabels: { "mail:1": "Carrier update" } })).toBe(
      expected,
    );
  },
);
