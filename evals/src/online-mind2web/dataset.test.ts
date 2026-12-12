import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assertLiveTasks,
  defaultTaskIds,
  gitBlobId,
  readSelection,
  selectedTasks,
  type Selection,
} from "./dataset";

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

test("only reviewed tasks run, including explicit requests and imported reruns", async () => {
  const selection = await readSelection();
  const blob = selection.source.gitBlob;
  const defaults = defaultTaskIds(selection);
  const reviewed = defaultTaskIds({ ...selection, setAside: undefined });
  expect(defaults).toHaveLength(15);
  expect(reviewed).toHaveLength(21);
  const excluded = new Set([
    "imgur.com",
    "amazon.com",
    "speedo.com",
    "healthline.com",
    "youtube.com",
    "chess.com",
    "babycenter.com",
    "smartasset.com",
    "webmd.com",
  ]);
  for (const { task_id, site } of selection.tasks) {
    const task = { task_id, website: `https://www.${site}/` };
    const check = () => assertLiveTasks(blob, [task], false);
    if (excluded.has(site)) {
      expect(reviewed).not.toContain(task_id);
      expect(check).toThrow(site === "imgur.com" ? "meme-editor" : "read-only");
    } else {
      expect(check).not.toThrow();
      expect(reviewed).toContain(task_id);
    }
  }
  for (const task of selection.setAside!.tasks) expect(defaults).not.toContain(task.task_id);
  const safe = { task_id: defaults[0]!, website: "https://example.com" };
  expect(() => assertLiveTasks(blob, [safe, { ...safe, task_id: "unknown" }], true)).toThrow(
    "read-only",
  );
  expect(() => assertLiveTasks("other", [safe], false)).toThrow("read-only");
  const fixture = { ...safe, website: "http://127.0.0.1:8181/" };
  expect(() => assertLiveTasks("other", [fixture], true)).not.toThrow();
  expect(() => assertLiveTasks("other", [fixture], false)).toThrow("read-only");
});
