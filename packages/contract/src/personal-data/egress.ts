import { z } from "zod";

const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u;
/** The longest a grant may last; "this thread" is capped here too. */
export const EGRESS_GRANT_MAX_MINUTES = 7 * 24 * 60;
export const EGRESS_THREAD_GRANT_MINUTES = 24 * 60;

/**
 * Package registries and code hosts the runtime reads over HTTPS without an owner grant: GET and
 * HEAD, plus the Git fetch on github.com, so installs and clones work while publishing and
 * pushing still need a full grant. Exact hosts only: a wildcard would admit user content hosts.
 */
export const RUNTIME_READ_ONLY_HOSTS = [
  "registry.npmjs.org",
  "registry.yarnpkg.com",
  "pypi.org",
  "files.pythonhosted.org",
  "crates.io",
  "static.crates.io",
  "index.crates.io",
  "github.com",
  "api.github.com",
  "codeload.github.com",
  "raw.githubusercontent.com",
  "objects.githubusercontent.com",
  "release-assets.githubusercontent.com",
] as const;

/**
 * Whether `pattern` is an exact host or one wildcard label over a host of at least two labels.
 * `*.example.com` is allowed; `*`, `*.com` and `*.*.example.com` are not. The pattern is
 * lower-cased by the callers that store it.
 */
export function isEgressHostPattern(pattern: string): boolean {
  if (pattern.length > 253) return false;
  const fixed = pattern.startsWith("*.") ? pattern.slice(2) : pattern;
  const labels = fixed.split(".");
  if (labels.length < 2 || labels.some((label) => !LABEL.test(label))) return false;
  return !fixed.includes("*");
}

/** Whether `host` (lower-cased, no port) is covered by `pattern`. */
export function egressHostMatches(pattern: string, host: string): boolean {
  if (!pattern.startsWith("*.")) return host === pattern;
  const suffix = pattern.slice(1);
  return (
    host.endsWith(suffix) &&
    host.length > suffix.length &&
    !host.slice(0, -suffix.length).includes(".")
  );
}

export const egressHostPatternSchema = z
  .string()
  .trim()
  .toLowerCase()
  .refine(isEgressHostPattern, "Use an exact host or one wildcard label such as *.example.com.");
/** `fetch` allows GET and HEAD through an intercepted connection; `full` is a blind tunnel. */
export const egressGrantModeSchema = z.enum(["fetch", "full"]);
export const egressGrantScopeSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("thread") }).strict(),
  z
    .object({
      kind: z.literal("duration"),
      minutes: z.number().int().min(1).max(EGRESS_GRANT_MAX_MINUTES),
    })
    .strict(),
]);
