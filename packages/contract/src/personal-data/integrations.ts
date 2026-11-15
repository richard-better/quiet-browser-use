import { z } from "zod";

export const integrationConnectionSchema = z.object({
  id: z.string(),
  status: z.enum([
    "disconnected",
    "saved",
    "connecting",
    "authorizing",
    "connected",
    "reconnect-required",
    "error",
  ]),
  toolCount: z.number().int().nonnegative().default(0),
  error: z.string().optional(),
});
export const integrationConnectionsSchema = z.object({
  connections: z.array(integrationConnectionSchema),
});
/** How far Quiet will stand behind an integration. First-party lives in personal-data. */
export const integrationReadinessSchema = z.enum([
  "first-party",
  "recommended",
  "tested",
  "broken",
  "untested",
]);
export type IntegrationReadiness = z.infer<typeof integrationReadinessSchema>;
/** Catalog list filter, including the demo-ready preset and an unfiltered view. */
export const integrationReadinessFilterSchema = z.enum([
  "demo-ready",
  "first-party",
  "recommended",
  "tested",
  "broken",
  "untested",
  "all",
]);
export type IntegrationReadinessFilter = z.infer<typeof integrationReadinessFilterSchema>;
export const DEMO_READY_READINESS: readonly IntegrationReadiness[] = [
  "first-party",
  "recommended",
  "tested",
];
export const INTEGRATION_READINESS_FILTERS: ReadonlyArray<{
  value: IntegrationReadinessFilter;
  label: string;
}> = [
  { value: "demo-ready", label: "Demo-ready" },
  { value: "first-party", label: "First party" },
  { value: "recommended", label: "Recommended" },
  { value: "tested", label: "Tested" },
  { value: "broken", label: "Broken" },
  { value: "untested", label: "Untested" },
  { value: "all", label: "All" },
];
export const DEFAULT_INTEGRATION_READINESS_FILTER: IntegrationReadinessFilter = "demo-ready";

/**
 * How Quiet reaches a catalog entry: an MCP server, its own email or calendar sync, or a coding
 * agent on the owner's machines, each of which has its own page.
 */
export const integrationConnectionTypeSchema = z.enum([
  "mcp",
  "local-email",
  "local-calendar",
  "coding-agent",
]);
export type IntegrationConnectionType = z.infer<typeof integrationConnectionTypeSchema>;

/** Readiness when the catalog omitted it: first-party from connection type, else plumbing, else untested. */
export function catalogReadiness(entry: {
  readiness?: IntegrationReadiness;
  connectionType?: IntegrationConnectionType;
  supported: boolean;
}): IntegrationReadiness {
  if (entry.connectionType && entry.connectionType !== "mcp") return "first-party";
  if (!entry.supported) return "broken";
  return entry.readiness ?? "untested";
}

export function matchesReadinessFilter(
  readiness: IntegrationReadiness,
  filter: IntegrationReadinessFilter,
) {
  if (filter === "all") return true;
  if (filter === "demo-ready") return DEMO_READY_READINESS.includes(readiness);
  return readiness === filter;
}

export const integrationCatalogSchema = z.object({
  integrations: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      description: z.string(),
      category: z.string(),
      /** Root-relative path of the entry's public icon file; clients resolve it against the gateway. */
      iconPath: z
        .string()
        .regex(/^\/integration-icons\//u)
        .optional(),
      authType: z.string(),
      connectionType: integrationConnectionTypeSchema.default("mcp"),
      supported: z.boolean(),
      unsupportedReason: z.string().optional(),
      readiness: integrationReadinessSchema.optional(),
      /** Present when the owner connects by entering a key the provider issues in its console. */
      apiKey: z
        .object({
          prompt: z.string(),
          help: z.string().optional(),
          /** Where the owner gets the key. */
          url: z.string().url().optional(),
        })
        .optional(),
    }),
  ),
});
/** The owner's key for a catalog entry; it is stored in the vault and never returned. */
export const integrationApiKeyInputSchema = z
  .object({ apiKey: z.string().trim().min(8).max(4_096) })
  .strict();
export const integrationToolSchema = z.object({
  name: z.string(),
  description: z.string(),
});
export const integrationConnectResultSchema = integrationConnectionSchema.extend({
  authorizationUrl: z.string().optional(),
  tools: z.array(integrationToolSchema).optional(),
});
export type IntegrationConnection = z.infer<typeof integrationConnectionSchema>;
export type IntegrationCatalog = z.infer<typeof integrationCatalogSchema>;
export type IntegrationConnectResult = z.infer<typeof integrationConnectResultSchema>;
