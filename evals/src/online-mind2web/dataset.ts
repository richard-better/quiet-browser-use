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

// Review the actual task text before adding IDs. A custom selection cannot redefine an ID.
const REVIEWED_BLOB = "e8a5e5a99f2be9eae14f4e4259bd5af562f80da9";
const READ_ONLY_TASKS = new Set([
  "b6d10e9bd19b4009a02dea0e98f4e1ae", // foxsports.com
  "7abdceee212151f187ee1a1744c57606", // uscis.gov
  "b962927dfe03bf2274a54381127ed433", // bandcamp.com
  "6174e5ddd40cfbdc33ee1502f40bac39", // recreation.gov
  "62c8d970b3d13891f355911e5a8f4030", // steampowered.com
  "34ccd15a8ea8fd3895af83f5ccf62369", // megabus.com
  "8f80e64e44e1fada018997b2fe869683_110325", // 9gag.com
  "e24662008c3be5d56f986f232fcec447_070826", // google.com
  "4f903626f632586fe4728d6664947bab", // justice.gov
  "c698ff3fc0f6cbce39947c597ab5749b_121425", // eventbrite.com
  "c8c1ff115879b3afd14280beb1559b13", // 4shared.com
  "c00437fd76a7a83b57f3dc4e5dbc41f8", // amazon.jobs
  "59912927c1fddee6ded8a49986896bc2_070826", // samsung.com
  "d5c34bf39eb6096ae5d439325cde4d32", // virginia.gov
  "78f397336b6fd1cbba0127db7a8cd502", // redbull.com
  "f05e87c5b92d9869e08806103c1c15a1", // ycombinator.com
  "b922508886ded315c9835457a6eb43ea", // chronicle.com
  "2fc51dd3febd447f0fdcdabca8d944ce_110325", // publicstorage.com
  "a96fca87a17d792644e736d1d10d3cbe", // mega.io
  "0e5536aaad9d3462b06cf725e6ed535a", // cbp.gov
  "3621b099326c7aebd2e2dac6be3b52d1", // nvidia.com
]);

export function assertLiveTasks(
  blob: string,
  tasks: readonly Pick<TaskRecord, "task_id" | "website">[],
  fake: boolean,
) {
  for (const task of tasks) {
    const url = new URL(task.website);
    if (url.hostname === "imgur.com" || url.hostname.endsWith(".imgur.com"))
      throw new Error(
        "The live Imgur task can upload content. Use the local meme-editor fixture instead.",
      );
    if (fake && url.protocol === "http:" && url.hostname === "127.0.0.1") continue;
    if (blob !== REVIEWED_BLOB || !READ_ONLY_TASKS.has(task.task_id))
      throw new Error(
        `Task ${task.task_id} is outside the reviewed read-only dataset and task list.`,
      );
  }
}

/** Custom datasets still pass through assertLiveTasks, including local test fixtures. */
export function defaultTaskIds(selection: Selection) {
  const setAside = new Set(selection.setAside?.tasks.map((task) => task.task_id));
  return selection.tasks
    .map((task) => task.task_id)
    .filter(
      (id) =>
        !setAside.has(id) &&
        (selection.source.gitBlob !== REVIEWED_BLOB || READ_ONLY_TASKS.has(id)),
    );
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
