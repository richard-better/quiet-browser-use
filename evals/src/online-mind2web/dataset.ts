/**
 * The Online-Mind2Web suite's tasks: the committed selection (`evals/online-mind2web/selection.json`:
 * task ids, levels, sites and how they were drawn) joined with the official task records, read
 * from a local copy of the dataset's `Online_Mind2Web.json`. The task text stays out of the
 * repository: the dataset is gated behind its authors' access conditions. The copy must be the
 * exact file the selection was drawn from (its git blob id is pinned), so every batch runs the
 * same tasks.
 */
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { z } from "zod";

export const SELECTION_PATH = new URL("../../online-mind2web/selection.json", import.meta.url)
  .pathname;
/** Where `mise run bench:fetch-online-mind2web` puts the dataset; `--dataset` reads another copy. */
export const DEFAULT_DATASET_PATH = new URL(
  "../../../.quiet/evaluations/datasets/Online_Mind2Web.json",
  import.meta.url,
).pathname;

const level = z.enum(["easy", "medium", "hard"]);
export const taskRecord = z.object({
  task_id: z.string().min(1),
  confirmed_task: z.string().min(1),
  website: z.url(),
  reference_length: z.number().int().nonnegative(),
  level,
});
export type TaskRecord = z.infer<typeof taskRecord>;

const preflightRecord = z.object({
  reachable: z.boolean(),
  status: z.number().optional(),
  title: z.string().optional(),
  challenge: z.string().optional(),
  error: z.string().optional(),
});

export const selectionSchema = z.object({
  source: z.object({
    dataset: z.string(),
    url: z.url(),
    revision: z.string(),
    file: z.string(),
    /** `git hash-object` of the file, which Hugging Face lists as its `oid`. */
    gitBlob: z.string().regex(/^[0-9a-f]{40}$/),
    licence: z.string(),
    citation: z.array(z.string()),
  }),
  drawn: z.string(),
  seed: z.number().int(),
  rule: z.string(),
  perLevel: z.record(level, z.number().int().nonnegative()),
  excluded: z.object({ from: z.string(), taskIds: z.number(), sites: z.array(z.string()) }),
  tasks: z.array(
    z.object({
      task_id: z.string(),
      level,
      site: z.string(),
      preflight: preflightRecord,
    }),
  ),
  /** Drawn tasks passed over, in draw order, and why. */
  passedOver: z.array(z.object({ task_id: z.string(), reason: z.string() })),
  /**
   * Selected tasks a batch leaves out unless `--tasks` names them: ones no arm has passed, which
   * add runs and no signal to a comparison. They stay selected, so the suite's draw is unchanged.
   */
  setAside: z
    .object({
      asOf: z.string(),
      rule: z.string(),
      tasks: z.array(z.object({ task_id: z.string(), reason: z.string() })),
    })
    .optional(),
});
export type Selection = z.infer<typeof selectionSchema>;

/** The tasks a batch runs by default: the selection's, in its order, less those set aside. */
export function defaultTaskIds(selection: Selection) {
  const setAside = new Set(selection.setAside?.tasks.map((task) => task.task_id));
  return selection.tasks.map((task) => task.task_id).filter((id) => !setAside.has(id));
}

/** `git hash-object`: the id Git and Hugging Face give a file's bytes. */
export function gitBlobId(bytes: Uint8Array) {
  return createHash("sha1").update(`blob ${bytes.byteLength}\0`).update(bytes).digest("hex");
}

export async function readSelection(path = SELECTION_PATH) {
  return selectionSchema.parse(JSON.parse(await readFile(path, "utf8")));
}

/** The selected tasks' records, in the selection's order, from a verified copy of the dataset. */
export async function selectedTasks(selection: Selection, datasetPath = DEFAULT_DATASET_PATH) {
  let bytes: Buffer;
  try {
    bytes = await readFile(datasetPath);
  } catch {
    throw new Error(
      `No Online-Mind2Web dataset at ${datasetPath}. Accept its conditions at ${selection.source.url} and run \`HF_TOKEN=... mise run bench:fetch-online-mind2web\`, or pass --dataset=<Online_Mind2Web.json>.`,
    );
  }
  const blob = gitBlobId(bytes);
  if (blob !== selection.source.gitBlob)
    throw new Error(
      `${datasetPath} is not the dataset the selection was drawn from (git blob ${blob}, expected ${selection.source.gitBlob} at revision ${selection.source.revision}).`,
    );
  const records = z.array(taskRecord).parse(JSON.parse(bytes.toString("utf8")));
  const byId = new Map(records.map((record) => [record.task_id, record]));
  return selection.tasks.map((selected) => {
    const record = byId.get(selected.task_id);
    if (!record) throw new Error(`Task ${selected.task_id} is not in ${datasetPath}.`);
    return record;
  });
}
