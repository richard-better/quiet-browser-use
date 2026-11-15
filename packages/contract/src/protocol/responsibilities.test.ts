import { expect, test } from "bun:test";
import { quietResponsibilityReportInputSchema } from "./responsibilities";

test("a verified report needs evidence; other results may have none", () => {
  expect(
    quietResponsibilityReportInputSchema.safeParse({ result: "verified", summary: "Done" }).success,
  ).toBe(false);
  expect(
    quietResponsibilityReportInputSchema.safeParse({
      result: "verified",
      summary: "Done",
      evidence: [],
    }).success,
  ).toBe(false);
  expect(
    quietResponsibilityReportInputSchema.safeParse({
      result: "verified",
      summary: "Done",
      evidence: [{ label: "Bank transfer" }],
    }).success,
  ).toBe(true);
  expect(
    quietResponsibilityReportInputSchema.safeParse({ result: "unverified", summary: "Unclear" })
      .success,
  ).toBe(true);
});
