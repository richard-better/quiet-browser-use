import { expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * A Docker CLI that lists every name in `names` whatever the filter, as Docker's substring filter
 * can, and records what it is asked to remove.
 */
function fakeDocker(directory: string) {
  const script = join(directory, "docker");
  writeFileSync(
    script,
    `#!/bin/sh
case "$1" in
  ps) cat "${join(directory, "names")}" ;;
  rm) shift 2; echo "$@" >> "${join(directory, "removed")}" ;;
esac
`,
  );
  chmodSync(script, 0o755);
}

test("a test process killed outright still has its own Containers removed, and only those", async () => {
  const directory = mkdtempSync(join(tmpdir(), "workerd-containers-"));
  try {
    fakeDocker(directory);
    writeFileSync(join(directory, "names"), "");
    const child = join(directory, "child.ts");
    writeFileSync(
      child,
      `import { writeFileSync } from "node:fs";
import { workerdContainers } from ${JSON.stringify(new URL("./testing.ts", import.meta.url).pathname)};
const containers = workerdContainers("probe");
const owned = "workerd-" + containers.name() + "-Compute-1";
writeFileSync(${JSON.stringify(join(directory, "names"))}, [
  owned,
  owned + "-proxy",
  "workerd-qt-" + process.pid + "0-other-worker-Compute-1",
  "workerd-qt-1-other-worker-Compute-1",
  "unrelated",
].join("\\n") + "\\n");
writeFileSync(${JSON.stringify(join(directory, "owned"))}, owned);
process.kill(process.pid, "SIGKILL");
`,
    );
    const run = Bun.spawn([process.execPath, child], {
      env: { ...process.env, PATH: `${directory}:${process.env.PATH}` },
    });
    expect(await run.exited).not.toBe(0);
    const owned = readFileSync(join(directory, "owned"), "utf8");
    const removed = join(directory, "removed");
    for (let attempt = 0; !Bun.file(removed).size; attempt++) {
      if (attempt > 100) throw new Error("The killed process's Containers were never removed.");
      await Bun.sleep(100);
    }
    expect(readFileSync(removed, "utf8").trim().split(/\s+/u)).toEqual([owned, `${owned}-proxy`]);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}, 30_000);
