import { describe, expect, test } from "bun:test";
import { egressHostMatches, egressHostPatternSchema, isEgressHostPattern } from "./egress";

describe("egress host patterns", () => {
  test("accept exact hosts and one wildcard label over at least two labels", () => {
    for (const pattern of [
      "example.com",
      "cdn.photos.example.org",
      "*.example.com",
      "93.184.216.34",
    ])
      expect(isEgressHostPattern(pattern)).toBe(true);
    for (const pattern of [
      "*",
      "*.com",
      "*.*.example.com",
      "example",
      "-bad.example.com",
      "a b.com",
    ])
      expect(isEgressHostPattern(pattern)).toBe(false);
    expect(egressHostPatternSchema.parse("  CDN.Example.COM ")).toBe("cdn.example.com");
  });

  test("match a wildcard label exactly one level deep", () => {
    expect(egressHostMatches("*.example.com", "cdn.example.com")).toBe(true);
    expect(egressHostMatches("*.example.com", "example.com")).toBe(false);
    expect(egressHostMatches("*.example.com", "a.b.example.com")).toBe(false);
    expect(egressHostMatches("*.example.com", "notexample.com")).toBe(false);
    expect(egressHostMatches("example.com", "example.com")).toBe(true);
    expect(egressHostMatches("example.com", "www.example.com")).toBe(false);
  });
});
