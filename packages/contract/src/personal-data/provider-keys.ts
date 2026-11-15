import { z } from "zod";

/** API-key providers the owner can connect; the key never leaves the credential gateway. */
export const providerKeyIdSchema = z.enum([
  "openai",
  "gemini",
  "anthropic",
  "claude-code",
  "opencode",
  "opencode-go",
  "zai",
  "zai-coding-cn",
  "typesafe-ai",
  "brave-search",
  "tavily",
  "serper",
  "exa",
  "firecrawl",
  "stripe-link",
]);
export type ProviderKeyId = z.infer<typeof providerKeyIdSchema>;

/**
 * Web search APIs, in the order the runtime tries them. Each key buys search results rather
 * than a model, and a stored one takes effect on the next search without a restart.
 */
export const searchProviderKeyIds = [
  "brave-search",
  "tavily",
  "serper",
  "exa",
  "firecrawl",
] as const satisfies readonly ProviderKeyId[];
export type SearchProviderKeyId = (typeof searchProviderKeyIds)[number];

/**
 * The ids of the keys the owner has stored, as the runtime last saw them. The keys live in the
 * credential service rather than in replicated state, so this is the signal that tells every
 * device to reload its key lists when a key is added or removed elsewhere. It never carries a key.
 */
export const QUIET_PROVIDER_KEYS_CAPABILITY_ID = "runtime:provider-keys" as const;
export const quietProviderKeysReportSchema = z.object({ stored: z.array(providerKeyIdSchema) });

/** The owner's order for trying search keys, saved apart from the keys themselves. */
export const QUIET_SEARCH_ORDER_SETTINGS_ID = "settings:search-order" as const;
export const quietSearchOrderSettingsSchema = z.object({ order: z.array(z.string()).max(32) });

/**
 * Every search key id in the order searches try them: the owner's saved order first, then any
 * id it leaves out in the default order. Unknown and repeated ids in the saved order are dropped.
 */
export function searchProviderKeyOrder(saved?: readonly string[]): SearchProviderKeyId[] {
  const order: SearchProviderKeyId[] = [];
  for (const id of [...(saved ?? []), ...searchProviderKeyIds]) {
    const known = searchProviderKeyIds.find((candidate) => candidate === id);
    if (known && !order.includes(known)) order.push(known);
  }
  return order;
}

export const providerKeyStateSchema = z.object({
  id: providerKeyIdSchema,
  /** The Pi provider ids this key unlocks. */
  providers: z.array(z.string().min(1)),
  label: z.string().min(1),
  /** Where the owner gets a key. */
  consoleUrl: z.string().url(),
  configured: z.boolean(),
  updatedAt: z.number().int().nonnegative().nullable(),
  /** The owner's name for the stored key, such as "Work account". */
  keyLabel: z.string().min(1).nullable().default(null),
  /** The last four characters of the stored key, so the owner can tell keys apart. */
  keyHint: z.string().min(1).max(4).nullable().default(null),
});
/**
 * The owner's keys. An entry for a provider this build does not know is dropped rather than
 * failing the list, so an app older than its runtime keeps showing the keys it understands.
 */
export const providerKeysSchema = z.object({
  keys: z.array(z.object({ id: z.string() }).loose()).transform((entries) =>
    entries.flatMap((entry) => {
      const parsed = providerKeyStateSchema.safeParse(entry);
      return parsed.success ? [parsed.data] : [];
    }),
  ),
});
export const providerKeyInputSchema = z
  .object({
    apiKey: z.string().trim().min(8).max(4_096),
    label: z.string().trim().max(80).optional(),
  })
  .strict();
export type ProviderKeyState = z.infer<typeof providerKeyStateSchema>;
export type ProviderKeys = z.infer<typeof providerKeysSchema>;

/**
 * The provider ids one stored key applies to. OpenCode Zen and OpenCode Go each take their own
 * key, so the owner can tell their usage apart even when one account holds both. The TypeSafe key unlocks none: it buys an
 * evaluation model that answers typed questions and writes no text, which is a reviewer rather
 * than a model the owner can hold a conversation with. Search keys unlock none either, and nor
 * does the Claude Code token: it signs in only Claude Code in the code sandbox, never Quiet's own
 * model calls.
 */
export function providerKeyProviders(id: ProviderKeyId): readonly string[] {
  if (id === "gemini") return ["google"];
  if (
    id === "typesafe-ai" ||
    id === "stripe-link" ||
    id === "claude-code" ||
    isSearchProviderKey(id)
  )
    return [];
  return [id];
}

export function isSearchProviderKey(id: ProviderKeyId): id is SearchProviderKeyId {
  return searchProviderKeyIds.some((searchId) => searchId === id);
}

/** The stored key a provider id uses, or undefined when the provider takes no owner key. */
export function providerKeyIdFor(provider: string): ProviderKeyId | undefined {
  return providerKeyIdSchema.options.find((id) => providerKeyProviders(id).includes(provider));
}
