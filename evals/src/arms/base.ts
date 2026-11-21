/**
 * `quiet-agent-base`: Quiet's agent as another revision ships it, run beside this checkout's
 * `quiet-agent` in the same batch, so a change is measured against its base on the same tasks,
 * at the same time, through the same proxy and judge. Comparing against a stored batch instead
 * mixes the change with the sites' and the model's drift between the two days.
 *
 * The base is a git worktree of the revision at `.quiet/worktrees/<commit>`, made and installed
 * once (`bun install --frozen-lockfile`) and kept for later batches. Its `quiet-agent` arm is
 * imported from there into this process, so it runs on that revision's packages; the revision
 * must have `evals/src/arms/quiet-agent.ts` with the endpoint as `apiUrl` (4f09873 or later).
 */
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { Arm } from "./arm";

/** Where a revision's worktree is kept, under the checkout's ignored `.quiet/`. */
export const worktreeOf = (root: string, commit: string) =>
  join(root, ".quiet", "worktrees", commit);

/** The commit a ref names in the checkout at `root`. */
export function commitOf(root: string, ref: string) {
  return execFileSync("git", ["-C", root, "rev-parse", "--verify", `${ref}^{commit}`], {
    encoding: "utf8",
  }).trim();
}

/** The worktree of `commit`, made and installed if it is not there yet. */
export function prepareWorktree(root: string, commit: string) {
  const path = worktreeOf(root, commit);
  if (!existsSync(join(path, ".git")))
    execFileSync("git", ["-C", root, "worktree", "add", "--detach", path, commit], {
      stdio: "ignore",
    });
  if (!existsSync(join(path, "node_modules")))
    execFileSync("bun", ["install", "--frozen-lockfile"], { cwd: path, stdio: "ignore" });
  return path;
}

export function baseAgentArm(root: string, ref: string): Arm {
  let prepared: { commit: string; path: string } | undefined;
  const prepare = () => {
    if (!prepared) {
      const commit = commitOf(root, ref);
      prepared = { commit, path: prepareWorktree(root, commit) };
    }
    return prepared;
  };
  const load = async () => {
    const module = (await import(join(prepare().path, "evals/src/arms/quiet-agent.ts"))) as {
      quietAgentArm?: Arm;
    };
    if (!module.quietAgentArm) throw new Error(`${ref} has no quiet-agent arm to compare against.`);
    return module.quietAgentArm;
  };
  return {
    name: "quiet-agent-base",
    async version() {
      const { commit } = prepare();
      return `${await (await load()).version()}, from the worktree of ${commit} (--base=${ref})`;
    },
    async check() {
      await load();
    },
    async run(run) {
      return (await load()).run(run);
    },
  };
}
