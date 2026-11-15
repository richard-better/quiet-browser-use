import { afterEach, beforeEach, expect, test } from "./settled-test";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { changedFiles, changedPaths, pendingFiles, writeFormat } from "./source-checks";

let repo: string;

function git(...args: string[]) {
  const result = Bun.spawnSync(["git", "-c", "commit.gpgsign=false", ...args], {
    cwd: repo,
    env: { PATH: process.env.PATH, HOME: repo, GIT_CONFIG_NOSYSTEM: "1" },
    stderr: "pipe",
  });
  if (result.exitCode !== 0) throw new Error(result.stderr.toString());
}

beforeEach(async () => {
  repo = await realpath(await mkdtemp(join(tmpdir(), "check-files-")));
  git("init", "--quiet", "--initial-branch=main");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.com");
  for (const name of ["landed", "committed", "staged", "unstaged", "deleted"])
    await writeFile(join(repo, name), "old\n");
  await writeFile(join(repo, ".gitignore"), "ignored\n");
  git("add", ".");
  git("commit", "--quiet", "-m", "start");
  git("switch", "--quiet", "-c", "topic");
});

afterEach(async () => {
  await rm(repo, { recursive: true, force: true });
});

test("changed files are the branch's commits, staged, unstaged and untracked files that exist", async () => {
  git("switch", "--quiet", "main");
  await writeFile(join(repo, "landed"), "new on main\n");
  git("commit", "--quiet", "-am", "on main after the branch left");
  git("switch", "--quiet", "topic");
  await writeFile(join(repo, "committed"), "new\n");
  git("commit", "--quiet", "-am", "on the branch");
  await writeFile(join(repo, "staged"), "new\n");
  git("add", "staged");
  await writeFile(join(repo, "unstaged"), "new\n");
  git("rm", "--quiet", "deleted");
  await mkdir(join(repo, "new"));
  await writeFile(join(repo, "new/untracked"), "new\n");
  await writeFile(join(repo, "ignored"), "new\n");

  expect(changedFiles(repo)).toEqual(["committed", "new/untracked", "staged", "unstaged"]);
  expect(changedPaths(repo)).toEqual([
    "committed",
    "deleted",
    "new/untracked",
    "staged",
    "unstaged",
  ]);
});

test("Git paths preserve whitespace and quotes for changed and scoped commit files", async () => {
  const names = ["new\nline.ts", 'quote"file.ts', " white space.ts"];
  for (const name of names) await writeFile(join(repo, name), "export {};\n");
  expect(changedPaths(repo)).toEqual([...names].sort());
  expect(pendingFiles(repo, repo, ["."])).toEqual([...names].sort());
  git("add", ".");
  expect(pendingFiles(repo, repo, ["."])).toEqual([...names].sort());
});

test("deletion-only formatting is a no-op and commit file gates skip missing paths", async () => {
  git("rm", "--quiet", "deleted");
  expect(changedPaths(repo)).toEqual(["deleted"]);
  expect(pendingFiles(repo, repo, ["deleted"])).toEqual([]);
  expect(await writeFormat(repo, changedFiles(repo))).toEqual({ ok: true, output: "" });
});
