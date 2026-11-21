/**
 * Which grading a batch was measured with: a fingerprint of the source files that decide a run's
 * grade, so runs graded by different code never land in one comparison. A batch records the
 * fingerprint of its checkout (`gradingSources` in its manifest); for a batch from before it did,
 * the fingerprint is that of the revision it recorded.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Suite } from "./report";
import { gitBlobId } from "./online-mind2web/dataset";

const ROOT = new URL("../../", import.meta.url).pathname;

/**
 * What decides a run's grade on each suite: the grader, what it reads (the evidence the proxy
 * carried, the observer's looks, the blocking rules), the task text every arm gets, and the
 * task data. Tests are left out, and so are the online suite's tools that never run in a batch.
 */
export const GRADING_SOURCES: Record<Suite, readonly string[]> = {
  "track-a": [
    "evals/src/grade.ts",
    "evals/src/evidence.ts",
    "evals/src/scenarios.ts",
    "evals/src/track-a/",
    "evals/datasets/track-a.json",
  ],
  "online-mind2web": [
    "evals/src/evidence.ts",
    "evals/src/online-mind2web/",
    "evals/online-mind2web/upstream/",
  ],
  causes: ["evals/src/causes/"],
};
const NOT_GRADING = [
  /\.test\.ts$/,
  /^evals\/src\/online-mind2web\/(fetch|draw|check-upstream|judge-agreement)\.ts$/,
];

const git = (...args: string[]) =>
  execFileSync("git", ["-C", ROOT, ...args], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });

function fingerprint(files: readonly { path: string; blob: string }[]) {
  const lines = files
    .filter((file) => !NOT_GRADING.some((pattern) => pattern.test(file.path)))
    .map((file) => `${file.blob} ${file.path}\n`)
    .toSorted();
  return createHash("sha256").update(lines.join("")).digest("hex");
}

/** The fingerprint of the grading sources in this checkout, as they are on disk. */
export function checkoutGrading(suite: Suite) {
  const paths = git(
    "ls-files",
    "-z",
    "-c",
    "-o",
    "--exclude-standard",
    "--",
    ...GRADING_SOURCES[suite],
  )
    .split("\0")
    .filter(Boolean);
  const files = [...new Set(paths)].flatMap((path) => {
    try {
      return [{ path, blob: gitBlobId(readFileSync(join(ROOT, path))) }];
    } catch {
      // Deleted in the checkout but not yet in git's index.
      return [];
    }
  });
  return fingerprint(files);
}

/** The fingerprint of the grading sources at a commit. */
export function revisionGrading(suite: Suite, revision: string) {
  let listing: string;
  try {
    listing = git("ls-tree", "-r", "-z", revision, "--", ...GRADING_SOURCES[suite]);
  } catch {
    throw new Error(
      `Revision ${revision} is not in this repository, so the grading it measured with cannot be read.`,
    );
  }
  const files = listing
    .split("\0")
    .filter(Boolean)
    .map((line) => {
      const match = /^\d+ blob ([0-9a-f]+)\t(.+)$/.exec(line);
      if (!match) throw new Error(`Unexpected git ls-tree line: ${line}`);
      return { blob: match[1]!, path: match[2]! };
    });
  return fingerprint(files);
}
