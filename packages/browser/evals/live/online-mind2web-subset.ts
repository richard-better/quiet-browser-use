/**
 * Builds a `run-live.ts` dataset from a local copy of Online-Mind2Web and a committed list of
 * task ids. The task text stays out of the repository, as the dataset's access terms require;
 * only ids and levels are committed. Accepts the official `Online_Mind2Web.json` or an export of
 * a mirror with the same fields.
 *
 *   online-mind2web-subset.ts <Online_Mind2Web.json> <ids.json> <output.json>
 */
import { readFile, writeFile } from "node:fs/promises";
import { z } from "zod";

const [source, idsFile, output] = process.argv.slice(2);
if (!source || !idsFile || !output)
  throw new Error(
    "Usage: online-mind2web-subset.ts <Online_Mind2Web.json> <ids.json> <output.json>",
  );

const upstream = z.array(
  z.object({
    task_id: z.string(),
    confirmed_task: z.string(),
    website: z.url(),
    reference_length: z.number().int().nonnegative(),
    level: z.enum(["easy", "medium", "hard"]),
  }),
);
const ids = z.object({
  tasks: z.array(z.object({ task_id: z.string(), level: z.enum(["easy", "medium", "hard"]) })),
});

const byId = new Map(
  upstream.parse(JSON.parse(await readFile(source, "utf8"))).map((task) => [task.task_id, task]),
);
const tasks = ids.parse(JSON.parse(await readFile(idsFile, "utf8"))).tasks.map(({ task_id }) => {
  const task = byId.get(task_id);
  if (!task) throw new Error(`Task ${task_id} is not in ${source}.`);
  return {
    task_id,
    website: task.website,
    task_description: task.confirmed_task,
    reference_length: task.reference_length,
    level: task.level,
  };
});
await writeFile(output, JSON.stringify(tasks, null, 2) + "\n", { mode: 0o600 });
console.log(`Wrote ${tasks.length} tasks to ${output}`);
