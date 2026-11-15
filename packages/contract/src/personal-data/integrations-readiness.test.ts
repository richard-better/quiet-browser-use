import { expect, test } from "bun:test";
import {
  catalogReadiness,
  DEFAULT_INTEGRATION_READINESS_FILTER,
  matchesReadinessFilter,
} from "./integrations";

test("catalogReadiness prefers connection type and plumbing over a missing field", () => {
  expect(catalogReadiness({ connectionType: "local-email", supported: true })).toBe("first-party");
  expect(catalogReadiness({ connectionType: "mcp", supported: false })).toBe("broken");
  expect(catalogReadiness({ connectionType: "mcp", supported: true })).toBe("untested");
  expect(catalogReadiness({ connectionType: "mcp", supported: true, readiness: "tested" })).toBe(
    "tested",
  );
});

test("demo-ready is the default filter and excludes untested and broken", () => {
  expect(DEFAULT_INTEGRATION_READINESS_FILTER).toBe("demo-ready");
  expect(matchesReadinessFilter("first-party", "demo-ready")).toBe(true);
  expect(matchesReadinessFilter("recommended", "demo-ready")).toBe(true);
  expect(matchesReadinessFilter("tested", "demo-ready")).toBe(true);
  expect(matchesReadinessFilter("broken", "demo-ready")).toBe(false);
  expect(matchesReadinessFilter("untested", "demo-ready")).toBe(false);
  expect(matchesReadinessFilter("untested", "all")).toBe(true);
  expect(matchesReadinessFilter("tested", "tested")).toBe(true);
  expect(matchesReadinessFilter("tested", "broken")).toBe(false);
});
