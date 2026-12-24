# Repository Agent Instructions

## Launching Chrome

- Every browser an agent starts runs headless; none may open a window on the owner's screen.
  `localBrowserLauncher` and `startTestBrowserService` default to headless; never pass
  `headless: false`, set `QUIET_TEST_HEADED=1` or run the benchmark with `--headed` unless the
  owner asks for it.
- Every Chrome or Chromium this repository starts on macOS must run with
  `--use-mock-keychain`. Without it, Chrome for Testing asks for the owner's login keychain
  ("Chromium Safe Storage") in a dialog that stays on the owner's screen until answered, and the
  browser blocks before loading a page.
- Playwright and Patchright add the flag themselves to `chromium.launch` and
  `launchPersistentContext`; keep it if you pass `ignoreDefaultArgs`. Anything that starts the
  binary directly (`spawn`, a shell command, a competitor's own launcher) must add it, as the
  tests in `packages/browser/src/service/*.browser.test.ts` and the benchmark's Chromium wrapper
  in `evals/src/bench.ts` do. This includes one-off diagnostic launches.

## Tooling

- Run pinned tools through mise: `mise exec -- <command>`, `mise run <task>`.
- Commit with the owner's configured Git identity; never override the author or committer. Use
  Conventional Commits, no co-author trailers. Do not push unless the owner asks.
- Stop processes you start by PID, never by name (`pkill`, `killall`): other agents share this
  machine.
- Benchmark runs are paid: see `evals/README.md` before running one.
