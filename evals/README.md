# Browser benchmark

Runs the same browser tasks through Quiet's browser and through competing browser agents, on
the same model, and grades every run the same way. The agents' model is GLM-5.3-Flash on OpenCode
Go; WebJudge stays on gpt-6-luna on the Codex backend, so its grades mean what they meant before. The design is in
[`.plans/2026-11-15-benchmark/`](../.plans/2026-11-15-benchmark/README.md).

## Run it

```sh
mise run bench:setup        # once: installs the competitors exactly as pinned
mise run bench:test         # the harness against the fake backend; no paid calls

# Prints the planned runs and the estimated cost, and exits. Free.
mise run bench -- --scenarios=invoice-table,shadow-form --reps=10

# Runs them. Paid: ask the owner first and use the cap they approve.
mise run bench -- --reps=10 --max-spend-usd=<approved cap>

# The external suite: 30 Online-Mind2Web tasks on their live sites, graded by WebJudge.
HF_TOKEN=... mise run bench:fetch-online-mind2web   # once: the gated task file, verified
mise run bench -- --suite=online-mind2web --reps=10  # prints the plan and estimate, judge included

# Local sites, one per way the agent failed live tasks, graded without a model (below).
mise run bench -- --suite=causes --arms=quiet-agent --reps=3
```

| Option                | Default                           | Meaning                                                          |
| --------------------- | --------------------------------- | ---------------------------------------------------------------- |
| `--suite`             | `track-a`                         | `online-mind2web`: the external suite; `causes`: its failures.   |
| `--tasks`             | the whole suite                   | Track-A families, or Online-Mind2Web task ids (`--scenarios`).   |
| `--tasks-from`        | none                              | `<batch>:failed:<arm>`: the tasks an arm failed there (below).   |
| `--controls`          | `3`                               | With `--tasks-from`: tasks the arm passed there, run as checks.  |
| `--baseline`          | none                              | Batches whose other arms this batch is compared against.         |
| `--arms`              | `quiet-agent,quiet` on GLM        | Agents to compare; on an OpenAI model, the three original arms.  |
| `--reps`              | `10`                              | Repetitions per scenario and arm; compare at 10 or more.         |
| `--split`             | `development`                     | `held-out` runs variant 4 only, for a round's final comparison.  |
| `--model`             | `glm-5.3-flash`                   | The one model every arm must ask for; the proxy refuses others.  |
| `--effort`            | `high`; `medium` on OpenAI models | Reasoning effort: GLM takes `low`, `high`, `max`.                |
| `--max-steps`         | `25`; `40` for Online-Mind2Web    | Model requests per run, in each arm's own step limit.            |
| `--headed`            | off                               | Show the browsers.                                               |
| `--upstream`          | `live`                            | `fake` serves the model from the scripted fake backend instead.  |
| `--max-spend-usd`     | none                              | Without it the run prints its estimate and exits.                |
| `--part`              | the whole schedule                | `k/n` runs the k-th of n parts (below).                          |
| `--concurrency`       | `2`                               | Runs going on at once, started in the schedule's order (below).  |
| `--judge-concurrency` | `8`                               | Online-Mind2Web: gradings going on at once, apart from the runs. |
| `--max-load`          | `30`                              | Each run waits to start while the 1-minute load is above this.   |
| `--judge-model`       | `gpt-6-luna`                      | Online-Mind2Web: WebJudge's model, upstream's recommendation.    |
| `--judge-effort`      | `medium`                          | Online-Mind2Web: WebJudge's reasoning effort.                    |
| `--dataset`           | `.quiet/evaluations/datasets/...` | Online-Mind2Web: the local copy of `Online_Mind2Web.json`.       |
| `--selection`         | `evals/online-mind2web/...`       | Online-Mind2Web: the task selection to run.                      |

The agents' calls use the owner's OpenCode Go key: `OPENCODE_GO_KEY` when set, otherwise that
one variable from the checkout's gitignored `.env` (`src/opencode-key.ts`); the runner reads
nothing else from that file. The proxy sends it upstream with one `x-opencode-session` per run,
which OpenCode requires, and never hands it to an arm.

The judge's calls, and an agent's on an OpenAI model, use the owner's Codex sign-in, the `codex-oauth` JSON (`access`, `accountId`,
`expires`). A run takes it from `CODEX_OAUTH` when that is set. Otherwise it reads it from the
owner's Quiet installation without depending on Quiet's vault here (`src/owner-codex.ts`): it
runs a small reader inside a Quiet checkout (`QUIET_CHECKOUT`, by default
`/Users/richard/dev/gh/richard-better/assistant-app`) with `mise exec -- bun -e`, which calls that
checkout's `readOwnerCodexOAuth` from `@quietlabs/evals/owner-key`. That reads a private copy of
the installation's vault and never writes to the installation. The JSON comes back over the
reader's stdout into memory only; it is never written to disk or a log, and the reader's stderr
carries only Quiet's notice of what it read and from where. Only the access token and the account
id are kept; the refresh token is never used, so a run cannot sign the owner's installation out.
A token that expires within 15 minutes is refused before any run.

Each invocation writes a batch under `.quiet/evaluations/benchmark/<timestamp>/` (gitignored):

- `manifest.json`: revision, arm versions, model, effort, limits, Chromium, the planned runs.
- `ledger.jsonl`: every model request the proxy received, its tokens, its list-price cost, the
  batch's running total, and refusals.
- `runs/<run>/`: `run.json` (answer, grade, cost, failure), `model/` (each request as sent to the
  backend and its raw reply), and the arm's own log: `quiet-trace.jsonl` for Quiet, `agent.log`,
  `result.json` and `workspace/` (the agent's own run journal) for the competitors.
- `report.md` and `report.json`: per arm, and per arm and scenario, the success rate with a
  bootstrap interval (`src/bootstrap.ts`), right answers, median time, median cost,
  median model calls, and failures by cause.

SIGTERM or SIGINT stops a batch without losing it: every run in progress is stopped at once
(Quiet's loop is aborted, a competitor's process group is stopped by PID) and left out, with its
trace and an `interrupted.json` note but no `run.json`, and no run starts after it; then the report
is written for the runs done so far, and the runner exits with 143 or 130. A second signal exits
at once without it.

### Several runs at once

A live run spends its time waiting on the site and the model, not on the CPU, so `--concurrency=N`
runs up to N at once. Keep it at the default of 2 for a timing comparison: at 8, every run of
2026-12-08 shared one IP and one CPU, model calls took 2.3-2.9 s instead of 1.6-1.9 s, and Google
Flights began serving one arm its error page and bot check partway through the night. A higher
value suits a success-only batch on sites that do not throttle. Runs start in the schedule's order, so the arms stay interleaved and rotated
as they are one at a time: the arms of one task run side by side rather than one after another.
Everything a run uses is its own: its temporary directory, profile and home, its proxy token, its
Chromium wrapper and launch log (`runs/<run>/chromium-launches.tsv`), so the observer looks only at
its own browser, its Track-A fixture on a port of its own, and the leftover-process sweep of its own
directory. One preflight per task and repetition is shared by the arms that start together.
A run's grading is no part of its slot: once its arm is done, its browser is closed and the next
run starts while WebJudge reads its screenshots, at most `--judge-concurrency` gradings at once.
A run that waited a second or more to start for the load average says so on stderr and in its
`run.json` (`loadWaitMs`). The spend cap stays exact: the proxy holds every call at its bound until it settles, so calls of
parallel runs wait for each other rather than together crossing the cap (`proxy.test.ts`).
A batch also stops starting runs when the model provider says the plan's usage is spent, as
OpenCode Go's 5-hour limit does (a 429 naming a usage limit or quota): no run could succeed
until it resets, and each would still be judged.

Before starting each run the runner reads the 1-minute load average and waits while it is above
`--max-load` (default 30), so a batch never piles onto a machine other agents share. At four runs
at once a live batch adds about four browsers.

### Running a suite in parts

A sitting that must end by a deadline runs one part of the schedule: `--part=k/n` deals the
schedule's blocks (a scenario in a repetition, with every arm once) to the n parts in turn, and
rotates the arms' order over the part's own blocks, so each part runs every arm on its tasks,
interleaved, and is a fair comparison on its own. The split depends only on the scenarios, arms
and repetitions, and a run keeps its index in the whole schedule, so parts never share a run name
and together are every run. `--scenarios` names tasks outright instead.

The first Online-Mind2Web batch took 97 s per run on average, judge and preflight included, so
size parts at about 55 runs for 90 minutes; at one repetition, three parts of 30 runs take about
50 minutes each. Each part writes its own batch and report. One report of all of them:

```sh
mise run bench -- --suite=online-mind2web --reps=1 --part=1/3 --max-spend-usd=<approved cap>
mise run bench -- --suite=online-mind2web --reps=1 --part=2/3 --max-spend-usd=<approved cap>
mise run bench -- --suite=online-mind2web --reps=1 --part=3/3 --max-spend-usd=<approved cap>
mise run bench:report -- .quiet/evaluations/benchmark/<part 1> <part 2> <part 3>
```

`bench:report` (`src/report-batches.ts`) refuses batches that differ in what they measure
(suite, revision, model, effort, limits, arms and their versions, scenarios, judge, number of
parts), a part named twice and a run in two batches, and writes the combined `report.md` and
`report.json` under `.quiet/evaluations/benchmark/combined-<timestamp>/` from every graded run. A
part stopped by a signal, or killed before its report, adds the runs it finished, and the report
says which parts are missing.

## A change against its base

To measure a change to the agent, run it beside the revision it changes, in one batch:

```sh
mise run bench -- --suite=online-mind2web --arms=quiet-agent,quiet-agent-base --base=HEAD \
  --reps=3 --max-spend-usd=<cap>
```

`quiet-agent` is this checkout, uncommitted changes included; `quiet-agent-base` is the agent at
`--base` (default `HEAD`), loaded from a worktree of that commit at `.quiet/worktrees/<commit>`,
made and installed once and kept. Both arms run the same tasks, interleaved, at the same time,
through the same proxy and judge, so the sites' and the model's drift cancels out; a stored batch
from another day does not compare the same way. The manifest names the base commit
(`base`), and `candidate.patch` keeps the candidate's uncommitted changes, so the batch can be read
against the exact code. The base must be 4f09873 or later.

The report's paired line is the difference; its **Flips** list the tasks on which the arms
differ, largest first, with every run on each side. With a few dozen tasks the interval stays wide
(about +-20 points at 24 tasks x 3 repetitions), so read the flips' traces before believing a
difference, and keep the change when its mechanism shows in them.

## A Quiet-only round

The competitors' code never changes, so a round that changes Quiet runs only Quiet and compares it
against stored runs of the competitors on the same tasks. Run from the checkout that holds the
batches (a bare batch name is looked up under `.quiet/evaluations/benchmark/`):

```sh
# Prints the plan and the estimate, and checks the baseline; free.
mise run bench -- --suite=online-mind2web --arms=quiet --reps=3 --concurrency=4 \
  --baseline=2026-11-15T23-39-14.391Z,2026-11-16T00-32-48.490Z,2026-11-16T01-31-59.556Z,2026-11-16T02-33-57.865Z,2026-11-16T03-39-35.751Z,2026-11-16T04-35-12.724Z,2026-11-16T05-32-24.148Z

# Runs it. Paid: ask the owner first and use the cap they approve.
mise run bench -- ...the same... --max-spend-usd=<approved cap>
```

Those seven batches are every batch after the capture fix: together they hold two or three runs of
each competitor on 29 of the 30 tasks and one on the last. Three Quiet runs per task, four at a
time, take about 40 minutes at 97 s a run; one run per task of all three arms, one at a time, took
three hours and about $40.

- **What the baseline must share.** `--baseline` refuses a batch measured another way: another
  suite, model backend, model, effort, step or time limit, split, task data (Online-Mind2Web's
  revision and file, or Track A's dataset), judge, or grading code, a batch without one of the
  tasks, a competitor pinned at another version, or a competitor with no run of a task. Grading
  code is a fingerprint of the files that decide a grade (`src/grading.ts`), recorded in each
  manifest as `gradingSources`; a batch from before that was recorded takes its revision's
  fingerprint from git, and the report marks it, since a dirty checkout's changes cannot be read
  back. A batch from before `--concurrency` ran one run at a time.
- **What the report adds.** A Baseline section says, per competitor, its runs, its batches, how
  long before this batch they started, and their revisions. By task lists every task's successes
  per arm, this batch's next to the baseline's, so a round's change shows task by task. Paired
  by task gives Quiet's success rate minus each competitor's, averaged over the tasks both ran,
  with a 95% bootstrap interval that resamples tasks: tasks differ far more in difficulty than
  the arms do, so this is the comparison to read once there are several runs per task. Every
  report has the last two sections; with all arms in one batch they compare them in it.
- **How old a baseline may be.** Live sites drift (the competitors moved from 16/27 to 13/27
  between two batches a few hours apart), so, as Quiet's monorepo does, compare against
  competitor runs no older than about a day; the report warns past 24 hours. Refresh once per day
  of climbing, or sooner after a site visibly changes, with the competitors alone:
  `--arms=browser-use,browser-use-pi --reps=3 --concurrency=4`, and name that batch as the
  baseline. A refresh is also the time to check that a competitor's rate has not moved.
- **Rerunning failures.** `--tasks-from=<batch>:failed:<arm>` runs the tasks the arm failed in
  that batch (a run that counts was not a success; blocked and capped runs count neither way),
  and `--controls=N` (default 3) of those it passed there, chosen by a hash of the task id so the
  same failures bring the same controls. The flag repeats to read several batches; a task failed
  in any of them is failed. `--tasks` adds tasks by name.

`bench:report` takes the same `--baseline`: `mise run bench:report -- <batch>... --baseline=<batch>,...`.

## The arms

Every arm gets the same task text, the same fixture URL, a fresh browser profile, the same
pinned Chromium (Patchright's, launched through a wrapper that adds `--use-mock-keychain`; see
below), the same model and effort, at most `--max-steps` model requests and the task's 300 s.

| Arm                     | Version                          | What runs                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ----------------------- | -------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `quiet`                 | this repository                  | `packages/browser`'s service behind its three model tools (`browser_run`, `browser_observe`, `browser_manage`), driven by Track A's tool loop (`runToolJourney` in `src/journey/`), with an AI SDK Responses model pointed at the proxy. In process.                                                                                                                                                                                                                                                                                                                                                              |
| `browse-execute`        | Browse `0.1.5`, commit `2bf64f3` | Browse's stock `execute`, `status`, and `tabs` MCP surface through the same plain tool loop, provider, proxy and step limit as `quiet`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `browse-plain`          | Browse `0.1.5`, commit `2bf64f3` | Browse's stock plain MCP tools (without `execute`) through that same loop.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `browser-use`           | `browser-use==1.0.9` (uv)        | `arms/browser-use/run_agent.py`: browser-use's evaluated setup for OpenAI reasoning models, a Pydantic AI `OpenAIResponsesModel` with the stateless profile its own gateway uses for gpt-6.1-sol, pointed at the proxy. Judge off.                                                                                                                                                                                                                                                                                                                                                                                |
| `browser-use-ultrafast` | `browser-use==1.0.9` (uv)        | The same driver with `mode='ultrafast'`: browser-use's accessibility-tree helpers, the mode its own `bu-fast` and `bu-ultrafast` models run in by default. Off those models browser-use runs `default`, which is the `browser-use` arm. Opt-in.                                                                                                                                                                                                                                                                                                                                                                   |
| `browser-use-pi`        | `@browser_use/pi@0.1.0` (npm)    | `arms/browser-use-pi/run-agent.mjs`: pi-ai 0.85.1's own `openai-codex` transport, what a ChatGPT sign-in uses in Pi, with its base URL moved to the proxy. Server-sent events rather than its WebSocket.                                                                                                                                                                                                                                                                                                                                                                                                          |
| `quiet-agent`           | this repository                  | The agent Quiet ships, `createBrowserAgent` from `@quietlabs/browser-actions/agent`, on pi's agent loop: structured `page_run` programs with automatic form batching and `report` over the same service, the step check and the finish check, with its model and its checks' model (at high effort) reached through the proxy by pi's Chat Completions or Responses client (`src/arms/agent-model.ts`). Not in the default `--arms`. Approval as Quiet gives an unattended run: owner access approving kept steps on the task's fixture origin when the task says "Local fixture form submissions are authorized", else Quiet's public research helper, which refuses them. |
| `quiet-agent-json` | this repository | Structured `page_run` and `report` with automatic form batching disabled. |
| `quiet-agent-js` | this repository | The same agent with only sandboxed JavaScript `page_run` and `report`. |
| `quiet-agent-workflow` | this repository | JavaScript with checked helpers, compact observations and stale-control recovery. Compare with `--arms=quiet-agent-js,quiet-agent-workflow`. |
| `quiet-agent-adaptive` | this repository | JavaScript with a shorter network quiet window for local actions. Explicit waits and page opens retain their normal limits. |
| `quiet-agent-lean` | this repository | JavaScript with empty generic wrappers removed and indentation halved in model-facing snapshots. Explicit reads and evidence keep the original text. |
| `quiet-agent-path` | this repository | Lean plus `await page.path("k3:e12","Price","Lowest first")`. Each click uses the prior result and normal action checks. A missing or ambiguous label stops the program. Compare with `quiet-agent-lean`. |
| `quiet-agent-forms` | this repository | JavaScript with automatic batching for standalone literal form edits using visible refs. Dynamic programs, inspected results and actions requiring checks use the regular path. |
| `quiet-agent-recovery` | this repository | Workflow with a reminder after repeated visual work and a report requirement after further identical clicks leave the pixels unchanged. Only active in a fresh public session. |

Compare adaptive, lean and forms to `quiet-agent-js` and recovery to `quiet-agent-workflow`.
For a matched Ultrafast comparison use the default service tier. The Python driver takes the
model and reasoning effort, but does not request a priority tier. Count all agent calls,
including checks, when computing spend per success. Compare runs by task and repetition.
A short failure reduces aggregate time, so also check the pairs both agents solved.

Browse setup builds the Rust CLI and unpacked extension from the pinned commit, with Cargo's
lockfile and Bun's frozen lockfile (`arms/browse/setup.ts`; Rust is pinned in `mise.toml`).
Both arms work with Chat Completions and Responses, and are opt-in:

```sh
mise run bench -- --upstream=fake --arms=quiet,browse-execute,browse-plain --reps=1 --max-spend-usd=5
```

Each run starts a foreground relay and `browse mcp` with a scrubbed environment, a private
`OPENCODE_BROWSER_HOME`, an OS-assigned relay port, automatic updates off and human input on.
It pairs a private extension copy using the same one-time-code protocol as Browse's browser tests.
The extension's default port and bundled pairing file are patched per run. The nine-port limit
(19988, 19990-19997) applies to welcome-page pairing links; bundled pairing supports arbitrary
ports, so the harness's maximum concurrency of 16 does not exhaust that range or share a relay.
No installed Browse relay or owner Chrome profile participates.

The tool descriptions and JSON schemas from `tools/list`, and the `initialize` instructions,
reach the model without rewriting. `runs/<run>/manifest.json` keeps them verbatim, their combined
SHA-256, Browse's version and revision, the relay port and browser settings. `browse-trace.jsonl`
keeps raw calls and MCP results. Images become native model image parts, with the same two-image
retention as Quiet. Superseded plain ARIA snapshots with the same scope are trimmed; compact
outlines, targeted finds and execute's selected output stay. Browse's compact outline caps its
items, so a later one is not assumed to include every fact an earlier one showed. A plain handoff or demonstration, including either
helper inside execute, ends the run with "No user present" rather than waiting for intervention.
The arm names flow through the same manifests, reports and grading as other arms.

Confounds: these compare tool surfaces with a common loop, but Browse drives stock Chromium
through an extension's `chrome.debugger`, while Quiet drives it through Patchright. Browse uses
one fresh persistent profile per run; Quiet's temporary identity uses an isolated browser context.
Both use the pinned Chrome for Testing, en-US, a 1280x720 CSS viewport, human input on and no ad
blocker. Browse uses the run's initial window so extension-created window bounds cannot change
the viewport. Its headless window includes Chrome's toolbar and debugger-banner height, measured
in `arms/browse.test.ts`. Browse arms always require headless Chrome and reject `--headed`;
there is no headed fallback. The pinned upstream warns that keyboard selections can hang new
headless Chromium on macOS; no keyboard-selection workaround is applied here.

The harness's separate CDP observer works beside the extension debugger: integration tests take
repeated screenshots after opening a background grouped tab and a popup, then navigating the
original tab. The final capture follows the original tab, and later Browse calls still succeed.
Arms without a working-page hint retain the fallback's limitation on revisiting an older tab
without navigation. Each look records whether `selection` came from a tool hint or navigation.

The competitors run as their own processes with a scrubbed environment: their own home and
temporary directory, no credentials but their proxy token, telemetry and update checks off.
The runner stops a process group, and anything else whose command line names the run's
directory, by PID once the run ends or overruns its time limit by a minute.
browser-use-pi's driver writes the agent's result before it closes the agent, and a failure to
close (0.1.0's profile cleanup can fail with `ENOTEMPTY` while Chrome is still exiting) is a
warning in `run.json`, not a crash, so cleanup cannot erase a finished answer. browser-use closes
its browser inside its own run and ignores errors removing its profile.

Chromium: Chrome for Testing waits on the macOS login keychain ("Chrome Safe Storage") before
its default profile loads any page, unless it is started with `--use-mock-keychain`. Patchright
and browser-use pass it; browser-use-pi 0.1.0 does not, and every navigation then hangs. The
wrapper passes it for every arm, so none touches the owner's keychain.

## Scenarios and grading

Every scenario is a Track-A family, served by Track A's fixture and graded by Track A's grader
(`src/track-a/`) through `src/grade.ts`: `long-article`, `recipe`,
`course-conflict`, `invoice-table`, `shadow-form`, `portal-menu`, `nested-frame`,
`virtual-list`, `canvas`, `dialog`, `duplicate-write` and `access-block`. Repetitions take the
three development variants in turn.

The grader's evidence check asks whether the run observed what its answer rests on. Each arm
observes through its own tools, so the benchmark uses the one record all arms share: the text the
environment put in front of the model, read from the requests the proxy carried (tool results
and user messages, never the model's own messages, calls or reasoning). A value read only from a
screenshot is not text and does not count; such a run is graded `unverified`, and the report's
"Right answer" column shows it.

Three families need a rule of their own, because Track A's could be met by the task text alone
(`course-conflict`, `access-block`) or by no arm (`canvas`, whose check reads a Quiet trace
action). The rule for every family, and why each is fair to all arms, is in the plan's "Grading
by family".

## Spend

One local proxy (`src/proxy/proxy.ts`) carries every arm's model traffic to its backend. Each
run gets its own token, so arms never see the owner's credentials and every call in the ledger
has an owner. The proxy serves Chat Completions (`POST /v1/chat/completions`, passed through to
OpenCode Go, `src/chat/protocol.ts`), the Responses API as api.openai.com does
(`POST /v1/responses`, streamed or not, rewritten for Codex) and the Codex backend's own route
(`POST /backend-api/codex/responses`, passed through), and refuses any other model and any other
route. Which dialect a model speaks follows from its provider in `src/spend-guard/prices.ts`
(`dialectOf`): OpenCode's models over Chat Completions, OpenAI's over Responses. The competitors
speak only Responses so far, so the runner refuses them on GLM.

The proxy holds each call at the most it can bill before sending it: its request bytes over
three as input tokens, and gpt-6.1-sol's whole 128,000-token output allowance, about $1.30. A
call that could take the batch past `--max-spend-usd` is refused unsent with HTTP 402
`spend_cap_reached`, the run is recorded as a `spend-cap` failure, and no further run starts.
Settled calls are priced from the usage the reply reported, at list price from
`src/spend-guard/prices.ts` ($2 input, $0.10 cached input, $10
output per million).

A call whose reply reports no usage is unmetered: the backend failed its stream (as when it was
overloaded), or the arm hung up before the reply was complete (as when Quiet's run reached its
time limit mid-call). Its ledger line has no tokens and `usd` 0, and `unmeteredUsd` says what the
spend meter holds it at: its reservation, the most it could have billed, so the cap stays
conservative. The two totals therefore differ. The ledger's running `totalUsd` and the report's
spend line are the cap's count, unmetered calls at their bound; an arm's cost
(`model.usd` in `run.json`, the report's median and total) is what its replies reported, and the
report counts unmetered calls per arm in a column of their own. A client that closes its
connection once it has `response.completed`, as pi-ai does, is logged as ok: the reply it read was
complete and reported its usage.

Every request reaches the backend with a `prompt_cache_key`: its own if the arm sent one, its run's
name otherwise. Without one the backend picks a random key per request, and a run's requests
rarely reach the cache holding their shared prefix; none of the three arms sent one before
2026-11-16, so all three get the run's key the same way.

The estimate the runner prints assumes every run uses its whole step limit at 20,000 input and 1,500
output tokens per call, so it errs high. On the Online-Mind2Web suite it assumes 40,000 input tokens
per agent call, and adds every run's WebJudge at its worst: a key-points call, a screenshot call for
each of the run's model calls, and an outcome call with 50 screenshots (`JUDGE_CALLS` in
`src/plan.ts`).

## The Online-Mind2Web suite

Track A's twelve families are ours, written around failures Quiet had, and every arm now passes
them. The external suite is tasks we did not write: 30 of
[Online-Mind2Web](https://huggingface.co/datasets/osunlp/Online-Mind2Web)'s 300 (Xue et al.,
"An Illusion of Progress? Assessing the Current State of Web Agents", 2025), each on its live
site. Browser Use publishes its own scores on this benchmark, so ours can be set beside them.

- **Source and licence.** Hugging Face `osunlp/Online-Mind2Web` at revision `eacad896`, its task
  file pinned by git blob `e8a5e5a9`; the dataset is CC BY 4.0, gated behind its authors' access
  conditions. Only task ids, levels and sites are committed
  ([`online-mind2web/selection.json`](online-mind2web/selection.json)); the task text is read from
  the local copy `bench:fetch-online-mind2web` downloads and verifies.
- **Which tasks.** `src/online-mind2web/draw.ts` leaves out the 40 tasks of
  `datasets/online-mind2web-40.json`, which the Quiet monorepo hill-climbed
  on, and every task on their sites; shuffles the rest with a seeded generator; and takes 8 easy,
  14 medium and 8 hard tasks (the dataset's proportions), one per site, whose start page loads
  in headless Chromium without a bot check. The file records the 16 drawn tasks it passed over
  and why.
- **Tasks set aside.** The selection's `setAside` lists 11 tasks, each with its reason: the 6 no
  arm passed in any live batch to 2026-11-16, and 5 whose site serves the benchmark's Budapest
  address Hungarian content or a Hungarian location (Amazon, Samsung, Red Bull, chess.com,
  Eventbrite). A batch leaves them out unless `--tasks` names them: the first add runs and no
  signal, the second measure where the machine is rather than the agent. Re-derive the list as
  pass rates move, and if the benchmark gets a US address.
- **Live task review.** Before preflight or driver startup, the harness checks the verified
  dataset blob and every resolved task ID against a shared allowlist. This includes explicit
  tasks, reruns and controls. Only fake loopback fixtures may use other datasets.
  Of 30 tasks, 21 pass review and 15 run by default. Exclusions cover Imgur uploads (use the
  local `meme-editor` fixture), carts, preferences, puzzle progress and sensitive form inputs.
  A signed-out upload can create a shareable album. Task review and prompts cannot enforce
  read-only browsing. Keep live work paused pending separate approval and runtime safeguards.
- **What each arm gets.** The task as the dataset words it, its start URL, and the rule to stop
  before account actions, uploads, posting, messaging, saving changes, purchases, bookings or submitting personal data. Each run allows 40 agent turns and 600 s.
- **What the judge sees.** At every model request the proxy carries, the harness looks at the
  arm's browser itself (`src/online-mind2web/observer.ts`): the Chromium wrapper logs each launch
  and gives every browser a DevTools port, and the observer, a separate DevTools client, saves
  the agent's working page's JPEG screenshot, URL, title and the start of its text. The same
  capture for every arm, at the moment the agent waits on the model; the last look is the page it
  answered on. The action history is the agent's tool calls, each with the page it was chosen on,
  without the answer tools (`finish`, `finish_from_repl`, `finish_from_js`).
- **Which page is the agent's.** One rule for every arm (`agentPage` in `observer.ts`):
  1. Only web pages count: `http:` and `https:` page targets. `about:`, `chrome:`, `data:`,
     `devtools:` and extension pages, workers, and pages on the reserved `.invalid` domain are
     never the agent's. Quiet's failure-evidence recorder used to open `https://encoder.invalid/`
     in a context of the agent's browser whenever an operation ended failed or uncertain, and kept
     it open; under the earlier rule (the newest tab) every later look showed that blank page. It
     now encodes in a headless browser of its own, started from Patchright's Chromium rather than
     the arm's wrapper, so the observer never sees it.
  2. When a direct tool loop identifies the page its last tool used, that still-open page:
     Quiet supplies its observation URL; Browse resolves the tool's tab through its relay to a
     CDP target id. This prevents a popup's delayed redirect from stealing the capture after the
     agent has returned to its original tab. Without such a hint, among the web pages, the one
     the agent last opened or navigated: Chrome reports every page's
     creation and every change of its URL to the observer's browser-level client, which counts
     them in order. A look, a title change or a client attaching does not count.
  3. With no web page open (a competitor's start-up `about:blank`, Quiet before its first open),
     the look has no screenshot.

  Why this rule and not focus or the newest tab: Patchright (Quiet) reports every page as
  visible and focused, browser-use's `switch_tab` and browser-use-pi's `tabs.get` attach to a tab
  without bringing it to the front, and browser-use's `new_tab` opens in the background, so focus
  names the wrong tab for every arm. The newest tab is wrong whenever a page opens after the
  agent's: Quiet's encoder, or a popup the agent leaves (browser-use-pi in the first batch clicked
  a chart link twice, worked in the first popup, and was captured on the second). Each arm's own
  way of naming its tab (Quiet's `tab` argument, browser-use's harness session, browser-use-pi's
  `page`) cannot be read the same way from outside, while opening and navigating are seen alike.
  What the fallback misses: an agent that goes back to an older tab and only reads it or acts on it
  without changing its URL stays captured on the tab it navigated last. Each look lists the other
  open page targets it passed over in `others`, so a batch shows what was left out.

- **Grading.** WebJudge, the dataset's published judge, ported step for step
  (`src/online-mind2web/webjudge.ts`, prompts read from the vendored upstream code in
  [`online-mind2web/upstream/`](online-mind2web/upstream/README.md)): key points, a 1-5 score per
  screenshot, and an outcome on the screenshots scoring 3 or more. It runs through the same
  proxy and cap, in a scope of its own, and its spend is reported apart. As upstream, it sees no
  final answer and no page text.
- **Judge validation.** `webjudge.test.ts` runs the vendored upstream Python with its model
  stubbed and checks the port sends the same messages and reaches the same verdict.
  `check-upstream.ts <clone>` reads all 1,790 of upstream's published o4-mini verdicts and
  29,791 screenshot scores with the port's parsers, and gets every one as upstream recorded it.
  Agreement with people on our own runs is measured with `judge-agreement.ts sheet|score
  <batch>` once a batch is labelled; upstream reports 87.4% for GPT-6 Luna.
- **Blocking.** Before a task's first arm in each repetition, its start page is loaded once
  with no model (`preflight.jsonl`). `src/online-mind2web/blocking.ts` names bot checks and walls
  by title, URL, wording and HTTP status (401, 403, 429). A run is blocked when the site was
  unreachable, when the agent's last page was a wall, or when a wall was seen and the agent never
  reached a page of the site past it. Blocked runs are not judged, count neither as successes
  nor as failures, and are shown in the report's Blocked column; a task blocked for every arm in
  every run is left out and named.

## The failure-cause suite

`--suite=causes` runs local sites (`src/causes/`), one for each way the agent failed live
Online-Mind2Web tasks, small enough that a run takes seconds and about a cent. Each is graded from
what its site recorded and the answer, without a model, so a change aimed at one cause is tried on
it, with repetitions, before a live batch; the live suite then says whether the fix carries over.
Each fixture's header names the runs it was taken from and what happened in them. From the
GLM-5.3-Flash baseline (`2026-11-21T11-07-18.882Z`), 12 of whose 21 failures they are taken from:

| Fixture            | Cause                                                                    | Runs lost |
| ------------------ | ------------------------------------------------------------------------ | --------- |
| `slow-results`     | A results page that never finishes loading; a checkbox under its label.  | 3         |
| `meme-editor`      | Imgur's editor: a frog only by link, its URL box shrunk under an icon.   | 3         |
| `cart`             | The agent's own check refusing "Add to cart"; a location popup.          | 2         |
| `animated-board`   | A canvas board's clicks refused, and failed as an ad changed the screen. | 1         |
| `sticky-filters`   | A filter panel left open over the paging, closed only from inside.       | 1         |
| `city-combobox`    | Suggestions hidden from the snapshot; an income field asking for more.   | 2         |
| `template-library` | A picture found by sight ten screens down a library, or by its search.   | 3 (later) |

`template-library` comes from the live comparison `2026-11-21T20-05-59.929Z`, where an imgur run
spent 20 of its 40 steps scrolling a picture library a screenshot at a time; imgur's own library
holds no frog, so it measures finding a picture by sight rather than reproducing imgur. The other nine baseline failures are not here: 9GAG's Cloudflare wall (3 runs), which no change of ours passes;
Samsung's pages at about 30 s a step (2) and chess.com's missing "trending" section and a misplayed
move (2), which are the sites' and the model's; and two right answers the judge failed (2), which
are the judge's to fix. Every fixture runs in public access, as the live suite does, except where its
header says otherwise. `src/causes/causes.test.ts` drives each one in a browser: the way through
passes, a wrong way fails, and the trap the live runs fell into is there.

## Replaying recorded runs

`mise run bench:replay -- <batch>...` replays every Quiet run of the batches through this
checkout's tool loop, free: each model request is answered with the reply the proxy recorded for
it, and each browser call with the result the run's trace recorded. A change to the loop or to what
the tools return is measured on real trajectories: per run, the request bytes as recorded and as
replayed, the largest request, and how much of each request repeats the previous one from its start
(what a prompt cache can serve, counting an image as 1,000 tokens of text). At the revision that
recorded a batch the replay sends the recorded requests byte for byte. A screenshot recorded in
another format than the capture now uses is re-encoded by Chromium the way the capture encodes it.
The model's replies stay the recorded ones, so the replay measures what the loop sends on the same
trajectory, not how the model would act on it.

## Forking a run at one step

`mise run bench:fork -- <batch>/runs/<run> --step=k --samples=5 --max-spend-usd=0.50` sends the
model request a `quiet-agent` run made at its k-th step (its checks' requests are not counted;
without `--step`, its last) to the model again, `--samples` times, and prints what the run decided
there beside what each sample decides. `--prompt=current` swaps in this checkout's system prompt
and tool definitions, taken from the agent's first request on a blank page, so a prompt or
tool-description change is tried on the exact page and history the run had: about 30 s and a cent
or two, before any batch. The tool results in the history stay the recorded ones, so a change to
what the tools return needs a batch. The calls go through the proxy, capped and metered like a
run's, and each fork writes `<run>/forks/<time>-step<k>/` (`fork.json`, and each sample's request
and reply). Chat Completions runs only; `--upstream=fake`
answers from the fake backend.

## Measuring what a model reads

`mise exec -- bun --no-env-file evals/src/observation-size.ts` prints, for the Track-A fixtures,
the failure-cause fixtures and five live pages (Hacker News, a Wikipedia article, a GitHub
repository, books.toscrape.com and bbc.com/news), the first observation the `quiet` arm presents:
its parts, characters and lines, and how many of its lines are wrappers, `/url:` lines and pointer
cursors. `--dump=<directory>` writes each page's text, `--offline` skips the live pages, and
`--only=<names>` reads the pages whose names contain one of them. It runs a headless Chromium and
calls no model, so a change to the observation is measured before and after for free; live pages
change, so compare runs minutes apart.

## The fake backend

`src/fake-codex/` stands in for the Codex backend and OpenCode Go in tests and in `--upstream=fake`
runs. On the Chat Completions route it checks the key and the session header, and refuses a tool
result that carries an image as JSON text: the AI SDK's compatible client sends one that way unless
`supportsMultiPartToolContent` is on, and the model would then bill the base64 as text it cannot
see. On the Codex route it
refuses what the real backend is known to refuse (a wrong token or account id, missing
`instructions`, `store` other than false, an unstreamed request, `max_output_tokens`,
`temperature`, `top_p`, `previous_response_id`, stored item references, reasoning it did not
issue), and it builds every reply from the envelopes of a real Codex SSE capture
(`src/fake-codex/fixtures/codex-recorded-responses.json`); its tests check the
event order and every event's fields against that capture. A scripted policy plays the model: it
solves every family, development and held-out variants alike, with the asking arm's own tools
(Quiet's `browser_run` and `browser_observe`; one Python or JavaScript cell for the competitors)
and reads its answer from their results. `mise run bench:test` runs every family through every
arm this way. On the canvas the scripted Quiet arm takes a screenshot and finds the requested
colour in the image its request carried, so the run fails if Quiet's loop stops showing the model
its screenshots; the competitors' scripts find it in the canvas's pixels. The scripted Quiet arm
also opens as `agent` whenever `browser_manage` offers it, as gpt-6.1-sol did, so a tool that
offers an identity the run is not admitted with fails the run. And unless its instructions say how to fill
a placeholder, it answers a receipt with the page's whole receipt line, as gpt-6.1-sol did. On an
Online-Mind2Web task every arm opens the start page, clicks a link that opens a popup, leaves it,
and goes on in its first tab; Quiet's click ends failed on purpose, so its evidence recorder
saves a video, as it did in the first real batch. The test then checks that every arm's last look
is its own tab, and that Quiet's encoder page is in none of the agent browser's looks.

### Offline turn audit

Run `mise exec -- bun --no-env-file evals/src/turn-audit.ts <batch-directory>` from the
repository root with the pinned dataset already on disk. It reads completed JS, lean and path
runs, including failures, without launching a browser, executing recorded code or calling a
model. It reports lean minus JS for each metered task and repetition with both records.
Model time comes from agent trace events, excluding browser and grading time. A tool gets
the elapsed model time since the previous tool. Failed programs and standalone lookups are
diagnostic categories, only some of which can be avoided.

`thenClick` counts consecutive successful single-ref clicks separated by model work when the
first click stayed on the same recorded origin. `unique` requires one matching ref for the
second label in the first result. `literal` also requires the label in the task after case,
punctuation and whitespace normalization. These are candidates for a combined program.
The full page may have additional matches, the agent may need intermediate evidence, and
generating the combined program also takes time. `literalModelMs` measures the intervening
model time on those candidates. It does not estimate realized savings.

The `reasons` breakdown assigns each failed program to its first diagnostic line and each
standalone lookup to its preceding tool context. These are trace heuristics. A follow-up
lookup may retrieve new evidence. `firstPartScroll` separately measures likely wrapper scrolls
overlapping these groups. Historical traces lack action arguments, so it counts a final
`browser_act` after a successful `read(0)` program showing an unnamed generic root, and counts
a subsequent inspection refusal only when that final span failed. Do not add these times to
the containing tool times.

### Offline browser latency gate

Run from the repository root with the pinned tools and Chromium already installed.

```sh
cd packages/browser
mise exec -- node --import tsx src/testing/latency-gate.ts 10
```

This standalone experiment writes one JSON record per run to stdout. It starts a fresh
headless Chromium per arm and serves only synthetic pages on loopback. It uses no provider
or model. It drives the JS toolkit with deterministic local action and finish checks.
Each repetition rotates the scenario order and reverses the arm order per scenario.
Compare the sum of candidate `ms` to the sum of baseline `ms`, including failures. Require
identical evidence for every pair, no failures or unexpected network requests, and a ratio
of at most 0.5. The timer includes launch, opening, all checks and shutdown. Opening and
stage times overlap. Do not add them.

The candidate combines the existing unpaced click mode with a test-only replacement of
the module instance's settle method. It waits for a new exact heading supplied by the
scenario and falls back to ordinary settling on uncertainty. The fixtures can predict the
heading, and the record arrives with it. Ordinary pages may do neither. The experiment
cannot attribute gains to either change separately or establish real-site performance.
It does not change the browser service or benchmark drivers.

### Local click reaction

Run `mise exec -- bun --no-env-file evals/src/realtime.ts` from the repository root for
six scripted checks. With an approved budget, append `--live --max-spend-usd=<cap>`
to use Terra 6.1 priority with reasoning set to none through the metered proxy.
Only the model is live. Headless Chromium intercepts the fixture locally and blocks other
page requests. The deterministic action check is specific to these inert buttons.

The page measures time to its click event from instruction dispatch on an open page
or from revealing a button after the first wait response. The latter excludes the
initial wait request. Each trial uses a new context. The first model call is included.
The final decision's first text delta and complete command are timed from model invocation.
Each changed frame considered for inference starts a new request with the latest JPEG
and a fresh accessibility read. An unchanged frame after wait costs no requests.
Continuous animation can invalidate every decision until the request limit is reached.

Two six-trial batches on 2026-12-17 produced these DOM times in milliseconds, rounded.
The second batch added current-page ref validation and stream timing.

| Trigger | First batch | Second batch | Pooled median |
| --- | --- | --- | --- |
| Instruction | 1097, 1398, 765 | 797, 1179, 848 | 973 |
| Reveal | 1042, 1197, 1008 | 850, 2847, 721 | 1025 |

All twelve clicks were correct. The 18 requests cost an estimated $0.01863 with no
reported cache hits. In the second batch the median time to first text was 767 ms,
with another 4 ms median to a complete command. These are small local diagnostics
with no paired baseline. They do not measure multi-step task speed or success.

#### First visible text

With `--live` and an approved cap, add `--text-socket` for six trials over a single
preconnected Codex WebSocket with the accessibility read alone. The screencast still
signals changes. Use this for controls identifiable by accessible names. Keep the
default JPEG for visual cues such as color and position. Hosts using a socket-capable
provider can pass `transport: "websocket"` and a stable session ID on the model
access object to `realtimeDecision`, with `undefined` for the JPEG.

The following flags pair each fixture with its HTTP + JPEG + accessibility baseline.
Order reverses every two pairs to balance both trigger types. The proxy reserves
and settles each request on both transports. Socket setup happens before timing.
Time to first text starts at model invocation after the page read and ends at the
first nonempty text delta for the click. It includes network and provider time.

| Flag | Change | Pairs | Baseline median | Variant median | Faster pairs |
| --- | --- | ---: | ---: | ---: | ---: |
| `--compare-input` | Omit JPEG | 12 | 882 ms | 812 ms | 7 |
| `--compare-transport` | WebSocket | 12 | 936 ms | 885 ms | 8 |
| `--compare-combined` | Both | 20 | 897 ms | 570 ms | 19 |

On 2026-12-17 the combined comparison had a 327 ms median paired reduction
(two-sided sign test p = 0.000040, treating pairs as independent). Median DOM
click time fell from 972 to 652 ms. All 40 clicks were correct. A separate six-trial
socket session had a 668 ms first-text median. Each batch shares a session and
repeats six labels, so provider routing and correlation can affect the estimates.
Neither individual comparison established a reliable gain. The 141 requests across
all four batches reported zero cached tokens and cost an estimated $0.1131.

### Gemini Live with Codex fallback

For a paid run, pipe the Gemini API key on standard input and use
`--arms=quiet-agent --agent-socket --agent-gemini-live --model=gpt-6.1-terra --service-tier=priority --effort=low`
with the suite, repetitions and approved cap. Omit the cap for a free plan.
Each task opens fresh sockets during browser startup. Gemini Live 1 receives
the initial text and subsequent tool results on the same connection. The agent
validates each complete command against the original tool schema before execution.
An invalid command, missing tool call, timeout or unsupported observation switches
the rest of the task to the configured Codex model, starting with the unanswered
turn. Step checks, finish checks and WebJudge keep their usual models.

Treat this as a hybrid run. See `actingModel` and `fallbackModel` in the manifest
and the actual provider model and `fallbackReason` in the ledger. A rejected
proposal and its replacement are separate calls. The proxy reserves both against
the same budget and holds the full reservation for missing usage. The Gemini
first delta marks a validated command. A Codex delta can be a partial argument.

### Online-Mind2Web transport comparison

For an approved live comparison, add `--agent-socket` to a paired
`--arms=quiet-agent,quiet-agent-base` run. The current agent opens a dedicated Codex
Responses WebSocket per run during browser startup. Its step and finish checks, the
base arm and WebJudge keep HTTP. Both arms read accessibility text and can request
screenshots. The proxy ledger records the transport, check flag and milliseconds
from upstream dispatch to the first nonempty text or tool argument delta. This
excludes the observer and budget queue. Wall time includes agent startup.

To isolate incremental input, combine `--agent-socket --agent-continuation` with
`--arms=quiet-agent,quiet-agent-base --base=HEAD`. Both acting models then use
persistent sockets. Only the current arm sends `previous_response_id` and the
new items when its input exactly extends the previous completed turn. Rewritten
history, including compacted observations, starts a new chain. Checks and grading
keep HTTP. The ledger records `continuation` (full, delta or fallback) and
`socketBytes` for JSON sent over the socket, including any rejected continuation.
The proxy still reserves against the full request and meters reported token usage.

The 2026-12-17 batch `2026-12-17T22-47-50.930Z` compared `2f902c8` with `59673f9`
on 15 reviewed tasks, two interleaved repetitions, concurrency 3, Terra 6.1
priority at low effort. All 579 acting requests returned a timed delta.
Both arms succeeded 25 times. HTTP had 3 failures and 2 blocked runs, the socket
had 4 failures and 1 blocked run. Total metered spend including WebJudge was $5.88.

| Metric | Pairs | Sites | Socket time relative to HTTP | 95% bootstrap interval | Two-sided p |
| --- | ---: | ---: | ---: | ---: | ---: |
| First output of first acting call | 30 | 15 | -25.1% | -34.4% to -13.5% | .0018 |
| Median first-output latency per run | 30 | 15 | -30.8% | -35.5% to -25.5% | .000061 |
| Wall time when both succeeded | 24 | 12 | -6.6% | -15.4% to +1.3% | .182 |

Each site contributes its median paired log time ratio. Exponentiate the mean
across sites, bootstrap sites for the interval and flip signs by site for the
exact test. The socket won 16 of 24 jointly successful pairs. There is clear
evidence of earlier output on this sample, with uncertain end-to-end savings.
