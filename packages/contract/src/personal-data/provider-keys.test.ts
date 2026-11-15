import { expect, test } from "bun:test";
import {
  providerKeyIdFor,
  providerKeyProviders,
  providerKeysSchema,
  searchProviderKeyOrder,
} from "./provider-keys";

const state = (id: string) => ({
  id,
  providers: [id],
  label: id,
  consoleUrl: "https://example.com/keys",
  configured: false,
  updatedAt: null,
});

test("a key for a provider this build does not know is dropped, not fatal to the list", () => {
  const parsed = providerKeysSchema.parse({
    keys: [state("zai"), state("provider-from-a-newer-runtime"), { id: "zai-coding-cn" }],
  });
  expect(parsed.keys.map((key) => key.id)).toEqual(["zai"]);
});

test("the Gemini owner key unlocks the existing google Pi provider", () => {
  expect(providerKeyProviders("gemini")).toEqual(["google"]);
  expect(providerKeyIdFor("google")).toBe("gemini");
  expect(providerKeyIdFor("gemini")).toBeUndefined();
});

test("a key state from an older service reads as unlabelled without a hint", () => {
  expect(providerKeysSchema.parse({ keys: [state("zai")] }).keys[0]).toMatchObject({
    keyLabel: null,
    keyHint: null,
  });
});

test("the saved search order comes first and the rest follow in the default order", () => {
  expect(searchProviderKeyOrder(["exa", "unknown", "brave-search", "exa"])).toEqual([
    "exa",
    "brave-search",
    "tavily",
    "serper",
    "firecrawl",
  ]);
  expect(searchProviderKeyOrder()).toEqual([
    "brave-search",
    "tavily",
    "serper",
    "exa",
    "firecrawl",
  ]);
});
