import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

/** The checkout this module belongs to. Its node_modules holds the pinned oxfmt, oxlint and ESLint. */
export const repositoryRoot = join(import.meta.dir, "../../..");
export const oxfmt = join(repositoryRoot, "node_modules/.bin/oxfmt");
export const oxlint = join(repositoryRoot, "node_modules/.bin/oxlint");
/**
 * The pinned ESLint under Node 24, whose native TypeScript loader loads our plugins.
 * Absolute paths let it run from any directory with the configuration found there.
 */
export const eslint = ["node", join(repositoryRoot, "node_modules/eslint/bin/eslint.js")];

/** The extensions oxlint lints. oxfmt chooses its own files and skips the rest. */
export function isLintable(path: string) {
  return /\.(?:[cm]?[jt]sx?|vue|astro|svelte)$/.test(path);
}

export type Result = { ok: boolean; output: string };

/** Runs a command to completion and keeps its combined output. */
export async function run(command: string[], cwd: string): Promise<Result> {
  const child = Bun.spawn(command, { cwd, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { ok: code === 0, output: `${stdout}${stderr}`.trim() };
}

function gitOutput(args: string[], cwd: string) {
  const result = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  if (result.exitCode !== 0)
    throw new Error(`git ${args.join(" ")} failed: ${result.stderr.toString().trim()}`);
  return result.stdout.toString();
}

function gitPaths(args: string[], cwd: string) {
  return gitOutput(args, cwd).split("\0").filter(Boolean);
}

/** Keeps the paths, relative to the repository root, that are regular files: no deletions or submodules. */
export function existingFiles(root: string, paths: string[]) {
  return [...new Set(paths)]
    .filter((path) => {
      const absolute = join(root, path);
      return existsSync(absolute) && statSync(absolute).isFile();
    })
    .sort();
}

/**
 * The files that differ from where this branch left main: committed on the branch, staged,
 * unstaged and untracked (but not ignored), relative to the repository root.
 */
export function changedPaths(root: string, base = "main") {
  const mergeBase = gitOutput(["merge-base", base, "HEAD"], root).trim();
  return [
    ...new Set([
      ...gitPaths(["diff", "--name-only", "--no-renames", "-z", mergeBase, "--"], root),
      ...gitPaths(["ls-files", "--others", "--exclude-standard", "--full-name", "-z"], root),
    ]),
  ].sort();
}

/** Current regular files only, suitable for formatting and linting. */
export function changedFiles(root: string, base = "main") {
  return existingFiles(root, changedPaths(root, base));
}

/**
 * The files a commit of `paths` (files or directories relative to `cwd`) would add or change,
 * relative to the repository root `root`: staged, unstaged and untracked, without deletions.
 */
export function pendingFiles(root: string, cwd: string, paths: string[]) {
  return existingFiles(root, [
    ...gitPaths(["diff", "--cached", "--name-only", "--no-renames", "-z", "--", ...paths], cwd),
    ...gitPaths(["diff", "--name-only", "--no-renames", "-z", "--", ...paths], cwd),
    ...gitPaths(
      ["ls-files", "--others", "--exclude-standard", "--full-name", "-z", "--", ...paths],
      cwd,
    ),
  ]);
}

const nothing: Result = { ok: true, output: "" };

/**
 * Lists the files, relative to `root`, that oxfmt would reformat. It skips files it does not
 * handle or its configuration ignores. Without files it checks nothing, not the whole tree.
 */
export async function checkFormat(root: string, files: string[]) {
  if (files.length === 0) return nothing;
  return run([oxfmt, "--list-different", "--no-error-on-unmatched-pattern", ...files], root);
}

/** Formats the files, relative to `root`, that oxfmt handles. */
export async function writeFormat(root: string, files: string[]) {
  if (files.length === 0) return nothing;
  return run([oxfmt, "--write", "--no-error-on-unmatched-pattern", ...files], root);
}

/** The oxlint command for the files it handles, or nothing when there are none. */
export function lintCommand(files: string[]) {
  const lintable = files.filter(isLintable);
  return lintable.length > 0 ? [oxlint, "--no-error-on-unmatched-pattern", ...lintable] : undefined;
}

/** Lints the files, relative to `root`, with the oxlint configuration found there. */
export async function lint(root: string, files: string[]) {
  const command = lintCommand(files);
  return command ? run(command, root) : nothing;
}

/** The ESLint command for the files oxlint handles, or nothing when there are none. */
export function eslintCommand(files: string[]) {
  const lintable = files.filter(isLintable);
  return lintable.length > 0 ? [...eslint, "--no-warn-ignored", ...lintable] : undefined;
}

/**
 * Lints the files, relative to `root`, with the ESLint configuration there. A root without an
 * eslint.config file has nothing to check.
 */
export async function eslintFiles(root: string, files: string[]) {
  const command = eslintCommand(files);
  const configured = readdirSync(root).some((name) => /^eslint\.config\.[cm]?[jt]s$/.test(name));
  return command && configured ? run(command, root) : nothing;
}
