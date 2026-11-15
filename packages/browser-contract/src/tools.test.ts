import { expect, test } from "bun:test";
import { z } from "zod";
import { browserModelTools, browserModelToolsFor } from "./tools";

const identityOptions = (tools: ReturnType<typeof browserModelToolsFor>) =>
  z
    .object({ properties: z.object({ identity: z.object({ enum: z.array(z.string()) }) }) })
    .parse(z.toJSONSchema(tools.browser_manage.schema)).properties.identity.enum;

test("a run admitted only as temporary offers the model temporary and nothing else", () => {
  const tools = browserModelToolsFor(["temporary"]);
  expect(identityOptions(tools)).toEqual(["temporary"]);
  expect(tools.browser_manage.description).toContain("Open as temporary;");
  expect(tools.browser_manage.description).not.toMatch(/\bagent\b/iu);
  expect(
    tools.browser_manage.schema.safeParse({
      operation: "open",
      url: "https://example.com/",
      identity: "agent",
    }).success,
  ).toBe(false);
});

test("the service's own runs are offered temporary and agent, never the unadmitted owner", () => {
  expect(identityOptions(browserModelTools)).toEqual(["temporary", "agent"]);
  expect(browserModelTools.browser_manage.description).toContain("Agent profiles persist");
});

test("a run without temporary is told to name its identity, since the default would be refused", () => {
  expect(browserModelToolsFor(["agent"]).browser_manage.description).toContain(
    "always naming the identity",
  );
});
