/** Build Browse's two Rust MCP surfaces and extension from the same pinned source. */
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const BROWSE_COMMIT = "2bf64f3649d2eab22bd099dd64115035f751e970";
export const BROWSE_SOURCE = fileURLToPath(new URL("source/", import.meta.url));
export const BROWSE_BINARY = `${BROWSE_SOURCE}rust/target/release/browse`;

if (import.meta.main) {
  const run = (command: string, args: string[], cwd = BROWSE_SOURCE) =>
    execFileSync(command, args, { cwd, stdio: "inherit" });
  if (!existsSync(`${BROWSE_SOURCE}.git`))
    run(
      "git",
      ["clone", "--no-checkout", "https://github.com/anomalyco/browse.git", BROWSE_SOURCE],
      new URL(".", import.meta.url).pathname,
    );
  run("git", ["fetch", "origin", BROWSE_COMMIT]);
  run("git", ["checkout", "--detach", BROWSE_COMMIT]);
  run("bun", ["install", "--frozen-lockfile"]);
  run("bun", ["run", "build"]);
  run("cargo", ["build", "--locked", "--release", "-p", "browse"], `${BROWSE_SOURCE}rust`);
}
