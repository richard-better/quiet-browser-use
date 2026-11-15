import { z } from "zod";

/*
 * Which T3 Code builds Quiet runs tasks on. Quiet reads a build's version (`t3_environment_read`)
 * and its MCP tools with their input schemas, and needs both: the tools and options it calls, and
 * T3's fix for a stop racing a usage limit (e496db3a, 2026-10-30 21:27 UTC), which changes no
 * schema, so only the version shows it.
 */

/** A T3 Code build as Quiet last read it, and whether Quiet can run tasks on it. */
export const t3BuildSchema = z.object({
  /** The `serverVersion` T3 reports, such as `0.1.3-nightly.20261026.3717`. */
  version: z.string(),
  environmentId: z.string(),
  supported: z.boolean(),
  /** Why Quiet cannot run tasks on it, in the owner's words; empty when it can. */
  problems: z.array(z.string()),
});
export type T3Build = z.infer<typeof t3BuildSchema>;

/** One of the build's MCP tools, by the options its input schema names. */
export type T3Tool = { name: string; options: readonly string[] };

/** Every tool Quiet calls, with the options of it Quiet needs. */
const REQUIRED_TOOLS = {
  orchestrator_capabilities: [],
  t3_environment_read: [],
  t3_project_list: [],
  t3_project_clone: ["remoteUrl", "destinationPath"],
  t3_project_create: ["workspaceRoot"],
  t3_thread_launch: [],
  t3_thread_send: [],
  t3_thread_read: [],
  t3_thread_wait: ["untilDelegatedWorkSettled"],
  t3_thread_interrupt: ["stop"],
  t3_pending_request: [],
  t3_queue: [],
  list_thread_pull_requests: ["threadId"],
} satisfies { [name: string]: readonly string[] };

/*
 * The version floor, kept here alone. T3 tags a nightly `<base>-nightly.<yyyymmdd>.<run>` from
 * main, so every nightly dated 2026-10-31 or later has the fix. A stable release is promoted from
 * the latest nightly's commit; v0.1.6 is the first to contain e496db3a (`git tag --contains
 * e496db3a` in T3), so it and every later release have the fix.
 */
const FIRST_FIXED_NIGHTLY = 20261031;
/** The first stable release containing e496db3a, as `[major, minor, patch]`. */
const FIRST_FIXED_STABLE = [0, 1, 6] as const;

const VERSION = /^(\d+)\.(\d+)\.(\d+)(?:-(.+))?$/u;
const NIGHTLY = /^nightly\.(\d{8})\.\d+$/u;
const FIX = "T3's fix for a stop that races a usage limit";
const USE_FIXED = "use 0.1.6 or later, or a nightly from 2026-10-31 on";

/** Why the version cannot be trusted to have the fix, or null when it has it. */
function versionProblem(version: string): string | null {
  const parsed = VERSION.exec(version);
  if (!parsed)
    return `Quiet does not recognise the version ${version}, so it cannot tell whether it has ${FIX}; ${USE_FIXED}`;
  const [, major, minor, patch, suffix] = parsed;
  if (suffix !== undefined) {
    const nightly = NIGHTLY.exec(suffix);
    if (!nightly)
      return `Quiet does not recognise -${suffix.split(".")[0]} builds, so it cannot tell whether this one has ${FIX}; ${USE_FIXED}`;
    return Number(nightly[1]) >= FIRST_FIXED_NIGHTLY
      ? null
      : `it is older than the 2026-10-31 nightly, the first with ${FIX}`;
  }
  const release = [Number(major), Number(minor), Number(patch)];
  const index = release.findIndex((part, at) => part !== FIRST_FIXED_STABLE[at]);
  return index === -1 || release[index]! > FIRST_FIXED_STABLE[index]!
    ? null
    : `it is older than ${FIRST_FIXED_STABLE.join(".")}, the first stable release with ${FIX}`;
}

/** What Quiet makes of a build: supported only with every tool and option it uses and the fix. */
export function assessT3Build(input: {
  version: string;
  environmentId: string;
  tools: readonly T3Tool[];
}): T3Build {
  const problems: string[] = [];
  const tools = new Map(input.tools.map((tool) => [tool.name, new Set(tool.options)]));
  const missing = Object.keys(REQUIRED_TOOLS).filter((name) => !tools.has(name));
  if (missing.length) problems.push(`it lacks the tools ${missing.join(", ")}`);
  for (const [name, options] of Object.entries(REQUIRED_TOOLS)) {
    const offered = tools.get(name);
    const lacking = offered ? options.filter((option) => !offered.has(option)) : [];
    if (lacking.length) problems.push(`its ${name} has no ${lacking.join(" or ")}`);
  }
  const version = versionProblem(input.version);
  if (version) problems.push(version);
  return {
    version: input.version,
    environmentId: input.environmentId,
    supported: problems.length === 0,
    problems,
  };
}

/** What the owner is told about a build Quiet cannot run tasks on: its exact version and why. */
export function t3UpdateMessage(build: T3Build) {
  return `Quiet cannot run tasks on T3 Code ${build.version}: ${build.problems.join("; ")}. Update T3 Code.`;
}
