import { skillCatalogueSchema, type SkillCatalogue } from "./skill-catalogue";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { z } from "zod";

export const AttemptSchema = z.object({
  caseId: z.string().regex(/^[a-z0-9][a-z0-9._-]*$/u),
  repetition: z.number().int().positive(),
  status: z.enum(["planned", "collected", "graded", "crashed", "infra"]),
  failure: z.string().optional(),
  /** Host load (1-minute average, CPU count) when the attempt started and ended. */
  load: z
    .object({
      start: z.number(),
      end: z.number().optional(),
      cpus: z.number().int().positive(),
    })
    .optional(),
  /** Browser calls that failed with connection or timeout messages, for an `infra` attempt. */
  infra: z.object({ calls: z.number().int(), failed: z.number().int() }).optional(),
});
const ArtifactSchema = z.json();
const LabelledValuesSchema = z.record(
  z.string(),
  z.union([
    z.string(),
    z.number(),
    z.boolean(),
    z.null(),
    z.array(z.string()),
    z.array(z.number()),
    z.array(z.boolean()),
  ]),
);
const runManifestBaseSchema = z.object({
  skillCatalogue: skillCatalogueSchema.optional(),
  suite: z.string().min(1),
  runId: z.string().min(1),
  source: z.object({ path: z.string(), sha: z.string(), dirtyDiffHash: z.string() }),
  models: z.object({
    agent: z.string(),
    judge: z.string().optional(),
    helper: z.string().optional(),
    simulator: z.string().optional(),
  }),
  reasoning: z.string().optional(),
  approvalMode: z.string().optional(),
  plannedCases: z.array(z.string().regex(/^[a-z0-9][a-z0-9._-]*$/u)),
  attempts: z.array(AttemptSchema).optional(),
  startedAt: z.string().datetime({ offset: true }),
  finishedAt: z.string().datetime({ offset: true }).optional(),
  metadata: LabelledValuesSchema.optional(),
});
export const RunManifestSchema = runManifestBaseSchema.superRefine((manifest, context) => {
  if (!manifest.attempts) return;
  const seen = new Set<string>();
  for (const [index, attempt] of manifest.attempts.entries()) {
    const identity = `${attempt.caseId}#${attempt.repetition}`;
    if (seen.has(identity))
      context.addIssue({
        code: "custom",
        path: ["attempts", index],
        message: `Duplicate attempt ${identity}.`,
      });
    seen.add(identity);
    if (!manifest.plannedCases.includes(attempt.caseId))
      context.addIssue({
        code: "custom",
        path: ["attempts", index, "caseId"],
        message: `Unexpected attempt case ${attempt.caseId}.`,
      });
  }
  for (const caseId of manifest.plannedCases)
    if (!manifest.attempts.some((attempt) => attempt.caseId === caseId))
      context.addIssue({
        code: "custom",
        path: ["attempts"],
        message: `Planned case ${caseId} has no planned attempts.`,
      });
});
export const NewRunManifestSchema = RunManifestSchema.refine(
  (manifest) => manifest.attempts !== undefined,
  "New runs must list every planned attempt.",
);
export const CollectionPassSchema = z.object({
  schemaVersion: z.literal(1),
  attempt: AttemptSchema,
  collectedAt: z.string().datetime({ offset: true }),
  inputHashes: z.record(z.string(), z.string()),
  artifacts: z.record(z.string(), ArtifactSchema),
  provenance: LabelledValuesSchema.optional(),
  skillCatalogue: skillCatalogueSchema.optional(),
});
export const GradePassSchema = z.object({
  schemaVersion: z.literal(1),
  passId: z.string().min(1),
  gradedAt: z.string().datetime({ offset: true }),
  grader: z.object({ sourceSha: z.string(), rubricHash: z.string(), config: LabelledValuesSchema }),
  inputHashes: z.record(z.string(), z.string()),
  results: z.array(ArtifactSchema),
  summary: z.record(z.string(), ArtifactSchema).optional(),
  judgeUsage: z.record(z.string(), ArtifactSchema).optional(),
});

export type RunManifest = {
  skillCatalogue?: SkillCatalogue;
  suite: string;
  runId: string;
  source: { path: string; sha: string; dirtyDiffHash: string };
  models: { agent: string; judge?: string; helper?: string; simulator?: string };
  reasoning?: string;
  approvalMode?: string;
  plannedCases: string[];
  attempts?: z.infer<typeof AttemptSchema>[];
  startedAt: string;
  finishedAt?: string;
  metadata?: z.infer<typeof LabelledValuesSchema>;
};

export async function readRunManifest(path: string) {
  return RunManifestSchema.parse(JSON.parse(await readFile(path, "utf8")));
}
export async function readCollectionPass(path: string) {
  return CollectionPassSchema.parse(JSON.parse(await readFile(path, "utf8")));
}
export async function readGradePass(path: string) {
  return GradePassSchema.parse(JSON.parse(await readFile(path, "utf8")));
}

export function runDirectory(suite: string, runId: string, root = process.cwd()) {
  return join(root, ".quiet", "evals", suite, runId);
}

export async function createRun(
  manifest: RunManifest,
  root = process.cwd(),
  outputDirectory?: string,
) {
  NewRunManifestSchema.parse(manifest);
  const directory = outputDirectory
    ? resolve(outputDirectory)
    : runDirectory(manifest.suite, manifest.runId, root);
  await mkdir(join(directory, "cases"), { recursive: true, mode: 0o700 });
  await writeFile(join(directory, "manifest.json"), JSON.stringify(manifest, null, 2), {
    mode: 0o600,
    flag: "wx",
  });
  return { directory, manifest };
}

export async function saveCaseText(
  directory: string,
  caseId: string,
  repetition: number,
  name: string,
  data: string,
) {
  const safe = `${caseId}-r${repetition}`;
  const caseDirectory = join(directory, "cases", safe);
  await mkdir(caseDirectory, { recursive: true, mode: 0o700 });
  const path = join(caseDirectory, name);
  await writeFile(path, data, { mode: 0o600, flag: "wx" });
  return path;
}

export async function saveCaseJson(
  directory: string,
  caseId: string,
  repetition: number,
  name: string,
  data: string,
) {
  const safe = `${caseId}-r${repetition}`;
  const caseDirectory = join(directory, "cases", safe);
  await mkdir(caseDirectory, { recursive: true, mode: 0o700 });
  const path = join(caseDirectory, name);
  ArtifactSchema.parse(JSON.parse(data));
  await writeFile(path, data, { mode: 0o600, flag: "wx" });
  return path;
}

export async function writeGradePass(
  directory: string,
  passId: string,
  grade: z.input<typeof GradePassSchema>,
) {
  const parsed = GradePassSchema.parse(grade);
  const grades = join(directory, "grades");
  await mkdir(grades, { recursive: true, mode: 0o700 });
  const path = join(grades, `${passId}.json`);
  await writeFile(path, JSON.stringify(parsed, null, 2), { mode: 0o600, flag: "wx" });
  return path;
}

export async function finishRun(
  directory: string,
  manifest: RunManifest,
  patch: Partial<RunManifest> = {},
) {
  const next = { ...manifest, ...patch, finishedAt: patch.finishedAt ?? new Date().toISOString() };
  NewRunManifestSchema.parse(next);
  await writeFile(join(directory, "manifest.json"), JSON.stringify(next, null, 2), { mode: 0o600 });
  return next;
}

export async function listRuns(root = process.cwd()) {
  const base = resolve(root, ".quiet", "evals");
  const runs: (RunManifest & { directory: string })[] = [];
  for (const suite of await readdir(base, { withFileTypes: true }).catch(() => [])) {
    if (!suite.isDirectory()) continue;
    for (const run of await readdir(join(base, suite.name), { withFileTypes: true }).catch(
      () => [],
    )) {
      if (!run.isDirectory()) continue;
      try {
        const manifest = await readRunManifest(join(base, suite.name, run.name, "manifest.json"));
        runs.push({ ...manifest, directory: join(base, suite.name, run.name) });
      } catch (error) {
        if (!z.object({ code: z.literal("ENOENT") }).safeParse(error).success) throw error;
      }
    }
  }
  return runs.sort((a, b) => b.startedAt.localeCompare(a.startedAt));
}
