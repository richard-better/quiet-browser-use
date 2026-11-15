import { z } from "zod";

/*
 * Compiled memory: pages about the owner, compiled from their connected sources, with per-line
 * evidence and owner corrections (.plans/2026-11-05-compiled-memory). Times are epoch milliseconds.
 */

/** The fixed domains. Labels are code-owned: mail-derived text never becomes a domain label. */
export const QUIET_MEMORY_DOMAINS = [
  { id: "work", label: "Work" },
  { id: "home", label: "Home" },
  { id: "travel", label: "Travel" },
  { id: "people", label: "People" },
  { id: "health", label: "Health" },
  { id: "routine", label: "Routine" },
  { id: "interests", label: "Interests" },
  { id: "money", label: "Money" },
] as const;
export const quietMemoryDomainSchema = z.enum([
  "work",
  "home",
  "travel",
  "people",
  "health",
  "routine",
  "interests",
  "money",
]);
export type QuietMemoryDomain = z.infer<typeof quietMemoryDomainSchema>;

/** Highest first. Only `owner_stated` counts as the owner for approvals. */
export const QUIET_MEMORY_TIERS = [
  "owner_stated",
  "owner_authored",
  "observed",
  "inferred",
] as const;
export const quietMemoryTierSchema = z.enum(QUIET_MEMORY_TIERS);
export type QuietMemoryTier = z.infer<typeof quietMemoryTierSchema>;

/** Computed from the evidence, never reported by a model. */
export const quietMemoryConfidenceSchema = z.enum(["certain", "likely", "guess"]);
export type QuietMemoryConfidence = z.infer<typeof quietMemoryConfidenceSchema>;

export const quietMemoryPageKindSchema = z.enum(["topic", "person"]);
export type QuietMemoryPageKind = z.infer<typeof quietMemoryPageKindSchema>;
export const quietMemoryFacetTypeSchema = z.enum([
  "employment",
  "residence",
  "trip",
  "provider",
  "relationship",
]);
export type QuietMemoryFacetType = z.infer<typeof quietMemoryFacetTypeSchema>;
export const quietMemoryLineStatusSchema = z.enum(["current", "superseded", "conflict"]);
export type QuietMemoryLineStatus = z.infer<typeof quietMemoryLineStatusSchema>;
/**
 * What read-time resolution made of a line among those with the same identity: the `current`
 * value, an `earlier` value of a period that has passed, or `overridden` by a higher tier or later
 * evidence in the same period.
 */
export const quietMemoryLineResolutionSchema = z.enum(["current", "earlier", "overridden"]);
export type QuietMemoryLineResolution = z.infer<typeof quietMemoryLineResolutionSchema>;
export const quietMemoryAuthorshipSchema = z.enum(["owner", "external"]);
export type QuietMemoryAuthorship = z.infer<typeof quietMemoryAuthorshipSchema>;
export const quietMemoryDocumentKindSchema = z.enum([
  "contract",
  "offer_letter",
  "payslip",
  "lease",
  "tax_document",
  "booking",
  "boarding_pass",
  "receipt",
  "calendar_event",
  "activity",
  "note",
  "message",
  "other",
]);
export type QuietMemoryDocumentKind = z.infer<typeof quietMemoryDocumentKindSchema>;
export const quietMemoryFieldNameSchema = z.enum([
  "relationship",
  "closeness",
  "birthday",
  "nickname",
  "notes",
]);
export type QuietMemoryFieldName = z.infer<typeof quietMemoryFieldNameSchema>;
export const quietMemoryAliasKindSchema = z.enum(["email", "name", "handle"]);
/** Labelled `booked` unless something else shows attendance. */
export const quietMemorySeriesStatusSchema = z.enum(["booked", "attended"]);
export const quietMemorySeriesCoverageSchema = z.enum(["complete", "partial"]);
export const quietMemoryOccurrenceStateSchema = z.enum(["confirmed", "rescheduled", "cancelled"]);
export type QuietMemoryOccurrenceState = z.infer<typeof quietMemoryOccurrenceStateSchema>;
export const quietMemoryRunStateSchema = z.enum([
  "running",
  "paused",
  "stopped",
  "completed",
  "failed",
]);
export const quietMemoryInsightKindSchema = z.enum(["portrait", "pattern"]);

export const quietMemorySourceAccountSchema = z.object({
  source: z.string().min(1).max(100),
  accountId: z.string().max(200),
});
export type QuietMemorySourceAccount = z.infer<typeof quietMemorySourceAccountSchema>;

/** A date to the precision something supports. A month or a day is never filled in. */
export const quietMemoryDateSchema = z.string().regex(/^\d{4}(?:-\d{2}(?:-\d{2})?)?$/u);

export const quietMemoryPageSummarySchema = z.object({
  id: z.string(),
  category: z.string(),
  /** The fixed domain this page counts under; `null` is counted as "other". */
  domain: quietMemoryDomainSchema.nullable(),
  slug: z.string(),
  kind: quietMemoryPageKindSchema,
  title: z.string(),
  description: z.string(),
  sensitive: z.boolean(),
  lineCount: z.number().int().nonnegative(),
  updatedAt: z.number(),
  /** Whether it reads as going on: its last evidence is recent, for how often it appears. */
  active: z.boolean(),
  lastSeenDate: quietMemoryDateSchema.nullable(),
});
export type QuietMemoryPageSummary = z.infer<typeof quietMemoryPageSummarySchema>;

export const quietMemoryCategorySchema = z.object({
  id: z.string(),
  /** Code-owned for a fixed domain. A category outside them keeps its own name, for owner surfaces. */
  label: z.string(),
  domain: quietMemoryDomainSchema.nullable(),
  pageCount: z.number().int().nonnegative(),
  lineCount: z.number().int().nonnegative(),
});
export type QuietMemoryCategory = z.infer<typeof quietMemoryCategorySchema>;

export const quietMemoryUnderstandingDomainSchema = z.object({
  domain: quietMemoryDomainSchema,
  label: z.string(),
  /** Lines Quiet is confident of; in `people`, people with at least one. */
  confidentCount: z.number().int().nonnegative(),
  required: z.number().int().positive(),
  met: z.boolean(),
});
/** A plain sum over the domain checklist: each domain is worth one share when it is met. */
export const quietMemoryUnderstandingSchema = z.object({
  percent: z.number().int().min(0).max(100),
  domains: z.array(quietMemoryUnderstandingDomainSchema),
  revealThresholdPercent: z.number().int(),
  /** At the threshold, or with nothing left to connect. */
  revealUnlocked: z.boolean(),
});
export type QuietMemoryUnderstanding = z.infer<typeof quietMemoryUnderstandingSchema>;

export const quietMemoryRunSchema = z.object({
  id: z.string(),
  /** `deepen` reads what a main run's budgets left, in the background, after results are visible. */
  kind: z.enum(["main", "deepen"]),
  state: quietMemoryRunStateSchema,
  /** Plain code-owned step name, such as `census`; null before the first step. */
  step: z.string().nullable(),
  completedSteps: z.array(z.string()),
  /** `usage`: the provider's plan limit is reached. The run resumes by itself at `pausedUntil`. */
  pausedReason: z.enum(["ceiling", "usage"]).nullable(),
  pausedUntil: z.number().nullable(),
  spentUsd: z.number().nonnegative(),
  ceilingUsd: z.number().nonnegative(),
  /** What one owner's resume allows beyond what is spent. */
  resumeAllowanceUsd: z.number(),
  tickedSources: z.array(quietMemorySourceAccountSchema),
  /** Sources connected during this run; they queue on it and start a further run when it ends. */
  queuedSources: z.array(quietMemorySourceAccountSchema),
  /** Counts of what the run skipped, cut or withheld, by a plain code-owned key. */
  coverage: z.record(z.string(), z.number()),
  startedAt: z.number(),
  updatedAt: z.number(),
});
export type QuietMemoryRun = z.infer<typeof quietMemoryRunSchema>;

export const quietMemorySourceStateSchema = quietMemorySourceAccountSchema.extend({
  generation: z.number().int().positive(),
  connected: z.boolean(),
  /** What this source's evidence supports now, biggest domain first. */
  added: z.object({
    lines: z.number().int().nonnegative(),
    people: z.number().int().nonnegative(),
    domains: z.array(quietMemoryDomainSchema),
  }),
});
export type QuietMemorySourceState = z.infer<typeof quietMemorySourceStateSchema>;

/** `GET /v1/memory/compile`. `available` is false where this host cannot compile. */
export const quietMemoryCompileStateSchema = z.object({
  available: z.boolean(),
  run: quietMemoryRunSchema.nullable(),
  sources: z.array(quietMemorySourceStateSchema),
  /** What the runtime can read, by the ids a start must use. Null when it cannot say just now. */
  readableSources: z.array(quietMemorySourceAccountSchema).nullable(),
});
export type QuietMemoryCompileState = z.infer<typeof quietMemoryCompileStateSchema>;

/** `POST /v1/memory/compile`: start, or resume, with the sources the owner ticked. */
export const quietMemoryCompileStartSchema = z.strictObject({
  sources: z.array(quietMemorySourceAccountSchema).min(1).max(100),
});
export type QuietMemoryCompileStart = z.infer<typeof quietMemoryCompileStartSchema>;

/** Computed by code from stored facts on every read, never stored and never a model's word. */
export const quietMemoryQuestionStateSchema = z.enum(["answered", "partly", "unknown"]);
export type QuietMemoryQuestionState = z.infer<typeof quietMemoryQuestionStateSchema>;
/** `standard` is code's own list. `agent` was added by a run, through the memory write review. */
export const quietMemoryQuestionOriginSchema = z.enum(["standard", "owner", "agent"]);
export type QuietMemoryQuestionOrigin = z.infer<typeof quietMemoryQuestionOriginSchema>;

export const quietMemoryQuestionSchema = z.object({
  id: z.string(),
  origin: quietMemoryQuestionOriginSchema,
  wording: z.string(),
  /** How a hint names it: "where you've worked". An owner's question is its own wording. */
  label: z.string(),
  /** The fixed domain that answers it; an owner's question may have none. */
  domain: quietMemoryDomainSchema.nullable(),
  /** The search phrases of an owner's question. A standard question's stay in code. */
  terms: z.array(z.string()),
  /** The sources that could answer it. */
  sources: z.array(z.string()),
  state: quietMemoryQuestionStateSchema,
  /** The lines and series behind that state, so the owner can check it. */
  lineIds: z.array(z.string()),
  seriesIds: z.array(z.string()),
  /** Those, by what they say and the page each is on. */
  supports: z.array(z.object({ id: z.string(), pageId: z.string(), text: z.string() })),
});
export type QuietMemoryQuestion = z.infer<typeof quietMemoryQuestionSchema>;

/** `GET /v1/memory/questions`. */
export const quietMemoryQuestionsSchema = z.object({
  questions: z.array(quietMemoryQuestionSchema),
});

const questionWordingSchema = z.string().trim().min(1).max(200);
const questionTermsSchema = z.array(z.string().trim().min(1).max(60)).min(1).max(6);

/** `POST /v1/memory/questions`. Terms default to the wording's own significant words. */
export const quietMemoryQuestionInputSchema = z.strictObject({
  wording: questionWordingSchema,
  terms: questionTermsSchema.optional(),
  domain: quietMemoryDomainSchema.nullable().optional(),
});
export type QuietMemoryQuestionInput = z.infer<typeof quietMemoryQuestionInputSchema>;

/** `PATCH /v1/memory/questions/:id`. The id stays; the state is computed again. */
export const quietMemoryQuestionPatchSchema = z
  .strictObject({
    wording: questionWordingSchema.optional(),
    terms: questionTermsSchema.optional(),
    domain: quietMemoryDomainSchema.nullable().optional(),
  })
  .refine((patch) => Object.keys(patch).length > 0, "A question patch must change something.");
export type QuietMemoryQuestionPatch = z.infer<typeof quietMemoryQuestionPatchSchema>;

/** What kind of sender a mail domain is. Labels are code-owned, and only these reach a prompt. */
export const QUIET_MEMORY_MAIL_CATEGORIES = [
  { id: "work", label: "Work" },
  { id: "education", label: "Education" },
  { id: "finance", label: "Finance" },
  { id: "subscriptions", label: "Subscriptions" },
  { id: "travel", label: "Travel" },
  { id: "home", label: "Home" },
  { id: "health", label: "Health" },
  { id: "services", label: "Services" },
  { id: "people", label: "People" },
  { id: "newsletters", label: "Newsletters" },
  { id: "social", label: "Social" },
  { id: "shopping", label: "Shopping" },
  { id: "other", label: "Other" },
] as const;
export const quietMemoryMailCategorySchema = z.enum([
  "work",
  "education",
  "finance",
  "subscriptions",
  "travel",
  "home",
  "health",
  "services",
  "people",
  "newsletters",
  "social",
  "shopping",
  "other",
]);
export type QuietMemoryMailCategory = z.infer<typeof quietMemoryMailCategorySchema>;

/** What the owner told Quiet to do with a domain's mail on the next run. */
export const quietMemoryDomainActionSchema = z.enum(["ignore", "always_read"]);
export type QuietMemoryDomainAction = z.infer<typeof quietMemoryDomainActionSchema>;

/**
 * One row of the directory: a registrable domain, an address on a public mailbox provider, or one
 * subject template of a platform that carries many businesses. All of its text comes from senders.
 */
export const quietMemoryDomainEntrySchema = z.object({
  key: z.string(),
  domain: z.string(),
  address: z.string().nullable(),
  template: z.string().nullable(),
  messageCount: z.number().int().nonnegative(),
  sentToCount: z.number().int().nonnegative(),
  firstAt: z.number().nullable(),
  lastAt: z.number().nullable(),
  category: quietMemoryMailCategorySchema,
  action: quietMemoryDomainActionSchema.nullable(),
  categorySetByOwner: z.boolean(),
  /** False for an override whose account is gone: it stays, with no mail behind it. */
  connected: z.boolean(),
});
export type QuietMemoryDomainEntry = z.infer<typeof quietMemoryDomainEntrySchema>;

/** `GET /v1/memory/domains`, with `query`, `category`, `limit` and `offset`. */
export const quietMemoryDomainsSchema = z.object({
  entries: z.array(quietMemoryDomainEntrySchema),
  /** How many match, past this page. */
  total: z.number().int().nonnegative(),
  /** Each category with how many match the search. */
  categories: z.array(
    z.object({
      id: quietMemoryMailCategorySchema,
      label: z.string(),
      count: z.number().int().positive(),
    }),
  ),
});
export type QuietMemoryDomains = z.infer<typeof quietMemoryDomainsSchema>;

/** `PATCH /v1/memory/domains/:key`. Null clears; with both clear the override is gone. */
export const quietMemoryDomainPatchSchema = z
  .strictObject({
    action: quietMemoryDomainActionSchema.nullable().optional(),
    category: quietMemoryMailCategorySchema.nullable().optional(),
  })
  .refine((patch) => Object.keys(patch).length > 0, "A domain patch must change something.");
export type QuietMemoryDomainPatch = z.infer<typeof quietMemoryDomainPatchSchema>;

/** `GET /v1/memory/pages`. */
export const quietMemoryPagesSchema = z.object({
  /** The owner's own name, where this host knows it. */
  ownerName: z.string().nullable(),
  categories: z.array(quietMemoryCategorySchema),
  pages: z.array(quietMemoryPageSummarySchema),
  understanding: quietMemoryUnderstandingSchema,
  questions: z.array(quietMemoryQuestionSchema),
  compile: quietMemoryCompileStateSchema,
});
export type QuietMemoryPages = z.infer<typeof quietMemoryPagesSchema>;

export const quietMemoryFacetSchema = z.object({
  type: quietMemoryFacetTypeSchema,
  subject: z.string(),
  attr: z.string(),
  value: z.string(),
  place: z.string().nullable(),
});
export type QuietMemoryFacet = z.infer<typeof quietMemoryFacetSchema>;

export const quietMemoryEvidenceSchema = z.object({
  source: z.string(),
  accountId: z.string(),
  ref: z.string(),
  occurredAt: z.number().nullable(),
  quote: z.string(),
  authorship: quietMemoryAuthorshipSchema,
  documentKind: quietMemoryDocumentKindSchema,
  sender: z.string().nullable(),
});
export type QuietMemoryEvidence = z.infer<typeof quietMemoryEvidenceSchema>;

export const quietMemoryLineSchema = z.object({
  id: z.string(),
  pageId: z.string(),
  text: z.string(),
  tier: quietMemoryTierSchema,
  status: quietMemoryLineStatusSchema,
  resolution: quietMemoryLineResolutionSchema,
  confidence: quietMemoryConfidenceSchema,
  /** Only to order and compare: the first or last moment of what the date covers. Never shown. */
  validFrom: z.number().nullable(),
  validTo: z.number().nullable(),
  /** As far as a source said it, and no further: `2021`, `2021-03` or `2021-03-14`. */
  validFromDate: quietMemoryDateSchema.nullable(),
  validToDate: quietMemoryDateSchema.nullable(),
  /** "Now" takes recent evidence: no end date alone does not make something current. */
  current: z.boolean(),
  /** When a source last spoke of it, for what no longer reads as now. */
  lastSeenAt: z.number().nullable(),
  lastSeenDate: quietMemoryDateSchema.nullable(),
  /** Other names this is read as one with: each can be taken apart for good. */
  mergedFrom: z.array(z.object({ aliasId: z.string(), subject: z.string() })),
  /** Worked out when read, from these lines, with nothing stored of its own. */
  derivedFrom: z.array(z.string()).optional(),
  /** The owner set these dates; later evidence does not move them. */
  ownerDates: z.boolean(),
  facet: quietMemoryFacetSchema.nullable(),
  episodeId: z.string().nullable(),
  recordedAt: z.number(),
  sources: z.array(z.string()),
  evidence: z.array(quietMemoryEvidenceSchema),
  /** Undoes the owner's edit of this line, when it has one. */
  correctionId: z.string().nullable(),
});
export type QuietMemoryLine = z.infer<typeof quietMemoryLineSchema>;

export const quietMemoryOccurrenceSchema = z.object({
  occurrenceKey: z.string(),
  at: z.number(),
  state: quietMemoryOccurrenceStateSchema,
  sources: z.array(z.string()),
  refs: z.array(z.string()),
});

/** Counts derive from the occurrence ledger; a frequency is never a model's estimate. */
export const quietMemorySeriesSchema = z.object({
  id: z.string(),
  pageId: z.string(),
  label: z.string(),
  status: quietMemorySeriesStatusSchema,
  coverage: quietMemorySeriesCoverageSchema,
  /** Items that could not be applied to an occurrence: why coverage is partial. */
  unresolvedItems: z.number().int().nonnegative(),
  /** Occurrences not cancelled. */
  count: z.number().int().nonnegative(),
  /** Of those, the ones a source shows happened: an activity, an invoice. */
  attendedCount: z.number().int().nonnegative(),
  cancelledCount: z.number().int().nonnegative(),
  firstAt: z.number().nullable(),
  lastAt: z.number().nullable(),
  medianIntervalDays: z.number().nullable(),
  occurrences: z.array(quietMemoryOccurrenceSchema),
});
export type QuietMemorySeries = z.infer<typeof quietMemorySeriesSchema>;

export const quietMemoryTimelineEntrySchema = z.object({
  lineId: z.string(),
  pageId: z.string(),
  episodeId: z.string().nullable(),
  label: z.string(),
  place: z.string().nullable(),
  from: z.number().nullable(),
  to: z.number().nullable(),
  fromDate: quietMemoryDateSchema.nullable(),
  toDate: quietMemoryDateSchema.nullable(),
  current: z.boolean(),
  lastSeenDate: quietMemoryDateSchema.nullable(),
  confidence: quietMemoryConfidenceSchema,
});
export type QuietMemoryTimelineEntry = z.infer<typeof quietMemoryTimelineEntrySchema>;

export const quietMemoryCountrySchema = z.object({
  country: z.string(),
  visits: z.number().int().positive(),
  firstAt: z.number().nullable(),
  lastAt: z.number().nullable(),
  firstDate: quietMemoryDateSchema.nullable(),
  lastDate: quietMemoryDateSchema.nullable(),
  confidence: quietMemoryConfidenceSchema,
  lineIds: z.array(z.string()),
});
export type QuietMemoryCountry = z.infer<typeof quietMemoryCountrySchema>;

export const quietMemoryTimelinesSchema = z.object({
  career: z.array(quietMemoryTimelineEntrySchema),
  homes: z.array(quietMemoryTimelineEntrySchema),
  /** Stretches between homes, spent in one place after another. */
  phases: z.array(quietMemoryTimelineEntrySchema),
  trips: z.array(quietMemoryTimelineEntrySchema),
  /** Where the owner has really been: lived, or stayed. Nothing here is a guess. */
  countries: z.array(quietMemoryCountrySchema),
  /** Countries only flown through, kept apart and counted as no visit. */
  transits: z.array(quietMemoryCountrySchema),
});
export type QuietMemoryTimelines = z.infer<typeof quietMemoryTimelinesSchema>;

export const quietMemoryFieldSchema = z.object({
  name: quietMemoryFieldNameSchema,
  value: z.string(),
  tier: quietMemoryTierSchema,
  source: z.string(),
});

export const quietMemoryAliasSchema = z.object({
  kind: quietMemoryAliasKindSchema,
  value: z.string(),
  source: z.string(),
});

/** `GET /v1/memory/pages/:id`. A merged page opens as the page it was merged into. */
export const quietMemoryPageDetailSchema = z.object({
  page: quietMemoryPageSummarySchema,
  fields: z.array(quietMemoryFieldSchema),
  aliases: z.array(quietMemoryAliasSchema),
  /** The pages recorded as merged into this one, which `unmerge` can split off again. */
  merged: z.array(z.object({ pageId: z.string(), title: z.string() })),
  lines: z.array(quietMemoryLineSchema),
  series: z.array(quietMemorySeriesSchema),
  timeline: quietMemoryTimelinesSchema,
});
export type QuietMemoryPageDetail = z.infer<typeof quietMemoryPageDetailSchema>;

/**
 * `PATCH /v1/memory/lines/:id`. `text` or `value` edits what the line says: an `owner_stated`
 * line replaces it and the old value is rejected. Dates alone are an overlay on the same line, so
 * the value stays valid; `clearDates` takes the overlay away. A date of `null` means unknown,
 * which on `validTo` means still true.
 */
export const quietMemoryLinePatchSchema = z
  .strictObject({
    text: z.string().trim().min(1).max(2_000).optional(),
    value: z.string().trim().min(1).max(500).optional(),
    validFrom: z.number().int().nullable().optional(),
    validTo: z.number().int().nullable().optional(),
    /** What the owner typed, as far as they typed it. */
    validFromDate: quietMemoryDateSchema.nullable().optional(),
    validToDate: quietMemoryDateSchema.nullable().optional(),
    clearDates: z.literal(true).optional(),
  })
  .refine((patch) => Object.keys(patch).length > 0, "A line patch must change something.");
export type QuietMemoryLinePatch = z.infer<typeof quietMemoryLinePatchSchema>;

/** A line that has just changed, with the correction that undoes the change, if it has one. */
export const quietMemoryLinePatchResultSchema = z.object({
  line: quietMemoryLineSchema,
  correctionId: z.string().nullable(),
});
export type QuietMemoryLinePatchResult = z.infer<typeof quietMemoryLinePatchResultSchema>;

/** `DELETE /v1/memory/lines/:id`. The text is gone; undo lets a later pass find the fact again. */
export const quietMemoryLineDeleteResultSchema = z.object({
  correctionId: z.string(),
  deletedInsights: z.number().int().nonnegative(),
});
export type QuietMemoryLineDeleteResult = z.infer<typeof quietMemoryLineDeleteResultSchema>;

/** `PATCH /v1/memory/pages/:id`. A null field clears the value and keeps a pass from returning it. */
export const quietMemoryPagePatchSchema = z
  .strictObject({
    title: z.string().trim().min(1).max(300).optional(),
    fields: z
      .partialRecord(quietMemoryFieldNameSchema, z.string().trim().min(1).max(2_000).nullable())
      .optional(),
  })
  .refine((patch) => Object.keys(patch).length > 0, "A page patch must change something.");
export type QuietMemoryPagePatch = z.infer<typeof quietMemoryPagePatchSchema>;

/** `DELETE /v1/memory/pages/:id`: counts per table and what the forget does not reach. */
export const quietMemoryForgetReceiptSchema = z.object({
  pageId: z.string(),
  removed: z.record(z.string(), z.number().int().nonnegative()),
  tombstones: z.number().int().nonnegative(),
  notReached: z.array(z.string()),
  /** Whether the write-ahead log was truncated; a busy reader can keep it from completing. */
  walTruncated: z.boolean(),
});
export type QuietMemoryForgetReceipt = z.infer<typeof quietMemoryForgetReceiptSchema>;

export const quietMemoryUnmergeSchema = z.strictObject({
  /** Which merged page to split off; the latest merge when absent. */
  pageId: z.string().min(1).optional(),
});
export type QuietMemoryUnmerge = z.infer<typeof quietMemoryUnmergeSchema>;

export const quietMemoryUnmergeResultSchema = z.object({
  pageId: z.string(),
  restoredPageId: z.string(),
});
export type QuietMemoryUnmergeResult = z.infer<typeof quietMemoryUnmergeResultSchema>;

export const quietMemoryInsightSchema = z.object({
  id: z.string(),
  kind: quietMemoryInsightKindSchema,
  text: z.string(),
  citedLineIds: z.array(z.string()),
  /** All cited lines come from one source, so this is not a pattern across sources. */
  singleSource: z.boolean(),
  /** A cited line was corrected after this was written. */
  stale: z.boolean(),
  /** Output is always labelled as Quiet's read. */
  label: z.literal("quiet_read"),
});
export type QuietMemoryInsight = z.infer<typeof quietMemoryInsightSchema>;

/** `GET /v1/memory/reveal`. Locked until `understanding.revealUnlocked`, with nothing to read. */
export const quietMemoryRevealSchema = z.object({
  unlocked: z.boolean(),
  understanding: quietMemoryUnderstandingSchema,
  portrait: z.array(quietMemoryInsightSchema),
  patterns: z.array(quietMemoryInsightSchema),
  facts: z.array(quietMemoryLineSchema),
  people: z.array(quietMemoryPageSummarySchema),
  timelines: quietMemoryTimelinesSchema,
});
export type QuietMemoryReveal = z.infer<typeof quietMemoryRevealSchema>;

/** One file of `GET /v1/memory/export`, a zip of Markdown pages. */
export const quietMemoryExportFileSchema = z.object({ path: z.string(), content: z.string() });
export type QuietMemoryExportFile = z.infer<typeof quietMemoryExportFileSchema>;
export const QUIET_MEMORY_EXPORT_CONTENT_TYPE = "application/zip";

/**
 * Compiled memory is off on every installation until its owner turns it on here, on that
 * installation. Off, nothing compiles, no memory tool is offered and its routes refuse.
 */
export const QUIET_COMPILED_MEMORY_SETTINGS_ID = "settings:compiled-memory" as const;
export const quietCompiledMemorySettingsSchema = z
  .object({ enabled: z.boolean().default(false) })
  .strict();
/** What the memory routes answer while it is off. */
export const QUIET_COMPILED_MEMORY_OFF = "compiled-memory-off" as const;
