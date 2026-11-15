/**
 * The Chromium every arm launches: Patchright's pinned Chrome for Testing, through a wrapper
 * that adds `--use-mock-keychain`. Quiet (Patchright) and browser-use pass that flag themselves;
 * browser-use-pi 0.1.0 does not, and Chrome for Testing's default profile then waits on a
 * keychain prompt before it loads any page.
 *
 * With `observe`, the wrapper also logs each launch (its PID, home and profile directory) and
 * makes sure the browser serves the DevTools protocol on a port, which it writes to the
 * profile's `DevToolsActivePort`. That is how the harness's observer (`online-mind2web/observer.ts`)
 * finds and looks at whichever browser an arm started, in the same way for every arm.
 */
import { writeFile } from "node:fs/promises";
import { join } from "node:path";

const quote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;

export async function writeChromiumWrapper(
  directory: string,
  chromiumPath: string,
  options: { observe: boolean },
) {
  const path = join(directory, "chromium");
  const launchLog = join(directory, "chromium-launches.tsv");
  const lines = options.observe
    ? [
        `#!/bin/sh`,
        `profile=""`,
        `port=""`,
        `for arg in "$@"; do`,
        `  case "$arg" in`,
        `    --user-data-dir=*) profile="\${arg#--user-data-dir=}" ;;`,
        `    --remote-debugging-port=*) port=1 ;;`,
        `  esac`,
        `done`,
        `printf '%s\\t%s\\t%s\\t%s\\n' "$$" "$HOME" "$profile" "$(date +%s)" >> ${quote(launchLog)}`,
        // A launcher that drives Chrome over a pipe gets a port too; one that asked for a port keeps it.
        `if [ -n "$port" ]; then exec ${quote(chromiumPath)} --use-mock-keychain "$@"; fi`,
        `exec ${quote(chromiumPath)} --use-mock-keychain --remote-debugging-port=0 "$@"`,
      ]
    : [`#!/bin/sh`, `exec ${quote(chromiumPath)} --use-mock-keychain "$@"`];
  await writeFile(path, lines.join("\n") + "\n", { mode: 0o700 });
  return { path, launchLog: options.observe ? launchLog : undefined };
}
