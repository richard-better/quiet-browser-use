import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultTaskIds, gitBlobId, readSelection, selectedTasks, type Selection } from "./dataset";

const records = [
  {
    task_id: "aaa",
    confirmed_task: "Find a red bicycle under $300.",
    website: "https://shop.example.com/",
    reference_length: 4,
    level: "easy",
  },
  {
    task_id: "bbb_070826",
    confirmed_task: "Show the cheapest flight.",
    website: "https://fly.example.org/",
    reference_length: 9,
    level: "medium",
  },
];

async function withDataset(run: (path: string, bytes: Buffer) => Promise<void>) {
  const directory = await mkdtemp(join(tmpdir(), "om2w-dataset-"));
  try {
    const path = join(directory, "Online_Mind2Web.json");
    const bytes = Buffer.from(JSON.stringify(records));
    await writeFile(path, bytes);
    await run(path, bytes);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

const selection = (gitBlob: string): Selection => ({
  source: {
    dataset: "osunlp/Online-Mind2Web",
    url: "https://huggingface.co/datasets/osunlp/Online-Mind2Web",
    revision: "test",
    file: "Online_Mind2Web.json",
    gitBlob,
    licence: "CC BY 4.0",
    citation: [],
  },
  drawn: "2026-11-15",
  seed: 1,
  rule: "test",
  perLevel: { easy: 0, medium: 1, hard: 0 },
  excluded: { from: "none", taskIds: 0, sites: [] },
  tasks: [
    { task_id: "bbb_070826", level: "medium", site: "example.org", preflight: { reachable: true } },
  ],
  passedOver: [],
});

test("gitBlobId is git's own id for the bytes, the oid Hugging Face lists", async () => {
  await withDataset(async (path, bytes) => {
    const git = execFileSync("git", ["hash-object", path], { encoding: "utf8" }).trim();
    expect(gitBlobId(bytes)).toBe(git);
  });
});

test("the selected records come from the pinned dataset file, in the selection's order", async () => {
  await withDataset(async (path, bytes) => {
    expect(await selectedTasks(selection(gitBlobId(bytes)), path)).toEqual([records[1]!] as never);
  });
});

test("a different dataset file is refused", async () => {
  await withDataset(async (path) => {
    await expect(selectedTasks(selection("0".repeat(40)), path)).rejects.toThrow(
      "is not the dataset the selection was drawn from",
    );
  });
});

test("the committed selection has 30 tasks, one per site, in the dataset's level proportions", async () => {
  const committed = await readSelection();
  expect(committed.tasks).toHaveLength(30);
  expect(new Set(committed.tasks.map((task) => task.site)).size).toBe(30);
  const levels = Object.groupBy(committed.tasks, (task) => task.level);
  expect([levels.easy?.length, levels.medium?.length, levels.hard?.length]).toEqual([8, 14, 8]);
  for (const task of committed.tasks) expect(committed.excluded.sites).not.toContain(task.site);
});

test("a batch leaves out the tasks set aside, which stay in the selection", async () => {
  const committed = await readSelection();
  const ids = committed.tasks.map((task) => task.task_id);
  const setAside = committed.setAside!.tasks.map((task) => task.task_id);
  expect(setAside).toHaveLength(11);
  for (const id of setAside) expect(ids).toContain(id);
  expect(defaultTaskIds(committed)).toEqual(ids.filter((id) => !setAside.includes(id)));
  expect(defaultTaskIds({ ...committed, setAside: undefined })).toEqual(ids);
});
