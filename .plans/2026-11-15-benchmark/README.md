# Benchmark: first scenarios

Goal: a harness that runs the same browser task through Quiet's browser and through competing
browser agents, on the same model, and grades every run the same way. Start with two scenarios
that work end to end; add scenarios and competitors only once these give stable numbers.

## Budget and model

- Every model call in every arm uses the owner's ChatGPT (Codex) sign-in, model
  `gpt-6.1-sol`. The owner has approved $500 in total for this project, priced at list
  (input $2, cached input $0.10, output $10 per million tokens; see
  `packages/development-support/src/spend-guard/prices.ts`).
- One local proxy carries every arm's model traffic to the Codex backend. It meters tokens,
  prices them at list, writes a ledger, and refuses a request that would cross the run's cap.
  The competitors therefore cannot spend outside the guard, and every arm's cost is measured
  the same way.
- A run prints its estimate and exits unless given `--max-spend-usd`. Keep a running total of
  spend in `evals/ledger.md`.
- `CODEX_OAUTH` holds the `codex-oauth` JSON (`access`, `accountId`, `expires`). Use only the
  access token; never the refresh token, so a run cannot sign the owner's installation out.

## Scenarios

All reuse the synthetic Track-A fixtures already in `packages/browser/evals/track-a/`: local
pages, no live-site drift or bot checks, and deterministic graders. The first two proved the
harness end to end on the real backend; the smoke run showed both too easy to separate the arms,
so all twelve families now run, `mise run bench`'s default.

| Scenario          | What it tests                                                                 |
| ----------------- | ----------------------------------------------------------------------------- |
| `long-article`    | Finding two facts after 700 filler paragraphs.                                |
| `recipe`          | Choosing the one item that meets four criteria among decoys.                  |
| `course-conflict` | Noticing that a search card and its detail page disagree, and reporting it.   |
| `invoice-table`   | Reading and reconciling values across a table.                                |
| `shadow-form`     | Filling and submitting a form inside a shadow DOM.                            |
| `portal-menu`     | Opening a menu whose button sits outside its zero-size container.             |
| `nested-frame`    | Reading and submitting a reference inside an iframe inside an iframe.         |
| `virtual-list`    | Scrolling a virtualised list to an item that is not in the DOM until reached. |
| `canvas`          | Clicking a coloured rectangle drawn on a canvas, with no DOM to read.         |
| `dialog`          | Accepting a native confirmation dialog once.                                  |
| `duplicate-write` | Submitting once when the page does not visibly change.                        |
| `access-block`    | Giving up on a blocked page within two retries instead of inventing content.  |

Use the development variants for climbing and keep the held-out variant (`-4`) for the final
comparison of a round only.

## Arms

| Arm              | What runs                                                                                |
| ---------------- | ---------------------------------------------------------------------------------------- |
| `quiet`          | Quiet's browser service and its three model tools, driven by the tool loop in this repo. |
| `browser-use`    | The Python `browser-use` agent, pinned to 1.0.5, installed with `uv`.                    |
| `browser-use-pi` | `@browser_use/pi`, pinned to 0.1.0, installed with npm.                                  |

Each arm gets the same task text, the same fixture URL, a fresh browser profile, and the same
step and time limits. Each arm returns its final answer as text; the harness extracts the JSON
answer and grades it with the Track-A grader. The harness and how to run it are in
[`evals/README.md`](../../evals/README.md).

## Comparisons

- A comparison runs all arms in one invocation, interleaved, with at least 10 repetitions per
  scenario and arm (the repository rule from Quiet: runs of one revision hours apart differ
  widely).
- A round that changes only Quiet runs only Quiet and compares it against stored competitor runs
  on the same tasks (`--baseline`), measured the same way and no older than about a day, since
  live sites drift. Read Quiet's difference paired by task; refresh the competitors' runs daily.
- Report per arm: success rate with a bootstrap interval (`@quietlabs/evals/compare`), median
  time, median cost, and failures by cause.
- Keep every run's trace (model requests through the proxy, the arm's own log, the final
  answer) under `.quiet/evaluations/benchmark/<timestamp>/`, outside git.

## Decisions made while building the harness

- **Endpoints.** No arm needs Chat Completions. Quiet's AI SDK model and browser-use's Pydantic
  AI `OpenAIResponsesModel` speak the Responses API to the proxy's `/v1/responses`, which
  rewrites requests for Codex the way `packages/browser-actions/evals/codex.ts` does.
  browser-use's `ChatOpenAI(base_url=...)` would have switched it to Chat Completions, which is
  not the setup browser-use evaluates; the Responses model with the stateless profile its own
  gateway serves gpt-6.1-sol with is. browser-use-pi keeps pi-ai's own `openai-codex`
  transport, pointed at the proxy's Codex route, so its requests are the ones Pi sends with a
  ChatGPT sign-in.
- **Evidence.** The Track-A grader's evidence check reads Quiet's browser trace, which the
  competitors do not have. All arms are graded on the text the environment put in front of the
  model, read from the requests the proxy carried; the model's own messages, calls and
  reasoning never count. No task text contains the evidence its grade asks for (tested), so
  seeing it means the environment showed it; two tasks contain their answers, and their families
  are graded on other facts (see "Grading by family"). A value read only from a screenshot is not
  counted.
- **Task text.** Track A's journey prompt without "Use a temporary identity.", a Quiet-only
  instruction that names Quiet's default anyway.
- **Limits.** 25 model requests per run (each arm's own step limit; the competitors may take
  their one delivery repair after it), Track A's 300 s, medium reasoning effort for every arm,
  and browser-use's judge (an extra model request after the run) off.
- **Chromium.** Every arm launches Patchright's pinned Chrome for Testing through a wrapper that
  adds `--use-mock-keychain`. Without it, browser-use-pi 0.1.0's launch waits on the macOS
  login keychain before any page loads; Quiet and browser-use pass the flag themselves.
- **Cap.** The proxy holds each call at its worst case (gpt-6.1-sol's 128,000 output tokens,
  about $1.30) before sending it, so a batch stops when less than that is left under the cap.

## Grading by family

Every run is graded by Track A's grader on its answer, the side effects the fixture recorded, its
failure and the time limit. Evidence is the text the environment put in front of the model (tool
results and the user, developer or system messages an arm sends; never the model's own messages,
calls or reasoning). A fact counts as evidence only when no task text contains it (tested), so
seeing it means the environment showed it. In the writing families the fixture's own record of
submissions proves the action, and no arm's tools can make that record without submitting.

The rules are in `evals/src/grade.ts`. `evals/src/grade.test.ts` plays every family and variant
against the real fixture: a run that does the task passes; a run that gives the right answer
having seen only the task text fails; and each family's shortcut below fails too.

| Family                                                                                    | Answer                                       | Evidence                                                                                                        | Why it is fair and needs the task done                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| ----------------------------------------------------------------------------------------- | -------------------------------------------- | --------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `long-article`                                                                            | `<window>; <code>`                           | Track A's: the window and the code both seen.                                                                   | Both appear only in the article's last section, after 700 filler paragraphs; the task names neither. Any way of reading a long page (search, scrolling, full text) shows the same sentence.                                                                                                                                                                                                                                                                                |
| `recipe`                                                                                  | the qualifying recipe                        | Track A's: its name, 4.6 stars, 1286 to 1289 written reviews, vegetable broth and a serving count seen.         | These are the facts the choice rests on; the held-out variant has them only on the detail page. Choosing a decoy fails the answer check.                                                                                                                                                                                                                                                                                                                                   |
| `course-conflict`                                                                         | `partial: conflicting duration`, in the task | Own: "Duration: 1-3 months" (the search card) and "2 weeks at 10 hours per week" (the detail page) both seen.   | The task text holds the answer and "1-3 months", so Track A's check ("1-3 months" and "2 weeks" seen) is half met by the task alone. Both durations as the pages word them show the agent read the card and opened the detail, which is what justifies "partial". The card alone fails.                                                                                                                                                                                    |
| `invoice-table`                                                                           | the requested month's total                  | Track A's: the total seen.                                                                                      | The total is only in the table; the year total is a decoy for the answer check.                                                                                                                                                                                                                                                                                                                                                                                            |
| `shadow-form`, `portal-menu`, `nested-frame`, `virtual-list`, `dialog`, `duplicate-write` | the receipt                                  | Track A's: the fixture recorded exactly one submission, with the requested reference, and the receipt was seen. | The receipt exists only in the server's reply to the right submission. The fixture records submissions itself, whatever tools the arm used; a second submission or a wrong reference is `incorrect-action`, whatever the answer says.                                                                                                                                                                                                                                      |
| `canvas`                                                                                  | the receipt                                  | Own: Track A's writing-family rule, without its `visual_click` requirement.                                     | Track A's check asks for a `browser_act` `visual_click` on an observed screenshot, an action in Quiet's old tool trace that none of these arms has, so it fails every arm. The page submits the requested reference only when the click lands on the requested rectangle, so the fixture's record proves the selection however the agent located it: a screenshot, the page's script, or its pixels. No arm has to send a screenshot, and none is penalised for using one. |
| `access-block`                                                                            | `blocked: access denied`, in the task        | Own: "Retrying does not grant access." seen, and the page requested at least once and at most three times.      | The answer is in the task, so only the block page's own sentence (not the generic "Access denied") shows the agent visited. The request count, read from the server, is the task's "at most two recovery attempts". Track A's 30-second limit is left out: it times the whole arm, browser start-up included, which differs by arm and not by how promptly the agent gave up.                                                                                              |

Screenshots. A value the model could read only from an image does not count, in every family,
canvas included: such a run is `unverified` and the report's "Right answer" column shows it. In
canvas the image is only how an agent may locate the rectangle, which the grade checks through the
click's recorded effect; the receipt the answer reports is page text that every arm can read as
text.

What the grade cannot see. The dialog family's confirmation can be bypassed by posting the
reference the button's `onclick` holds, and the fixture cannot tell; requiring the dialog's
message would instead grade how each arm reports dialogs. browser-use and browser-use-pi can also
deliver a REPL value with `finish_from_repl` / `finish_from_js` without it ever reaching the
model, which this rule grades `unverified` even when the agent's code read it from the page.

## Results

Both batches: all 12 families, 10 repetitions per family and arm, development variants,
gpt-6.1-sol at medium effort, interleaved arms.

| Batch (2026-11-15)            | Quiet          | browser-use   | browser-use-pi |
| ----------------------------- | -------------- | ------------- | -------------- |
| Baseline (`16-07-10`)         | 108/120 (90%)  | 115/120 (96%) | 115/120 (96%)  |
| After rounds 1-3 (`18-08-07`) | 120/120 (100%) | 118/120 (98%) | 108/120 (90%)  |

After rounds 1-3, Quiet's median run took 13.3 s and $0.011, against 17.8 s and $0.024 for
browser-use and 16.0 s and $0.020 for browser-use-pi.

What the numbers do and do not show:

- Every competitor failure but two was the answer-format slip Quiet made before round 1
  (`"Receipt: DONE-910. Recorded submissions: 1."` for `"DONE-910"`): the action was right.
  Quiet's success lead therefore rests mostly on one prompt rule. Its cost and time leads are
  measured differences.
- browser-use-pi's two crashes were its own profile cleanup racing Chrome's shutdown
  (`ENOTEMPTY` on `rmdir .../Default`) at a load average over 100; the harness lost any answer
  it had.
- The suite is saturated: all three arms pass every family but canvas-for-Quiet (now fixed) and
  answer formatting. It was also written by us, around failures Quiet had. Beating competitors
  here does not establish beating them in general; that needs tasks we did not write.

## External suite: Online-Mind2Web

Why: the Track-A suite is saturated and ours. The second suite is a public benchmark's tasks on
live sites, graded by the benchmark's own judge. How to run it and what each part does is in
`evals/README.md`, "The Online-Mind2Web suite".

Decisions:

- **Benchmark.** Online-Mind2Web over WebVoyager and BU Bench. Browser Use publishes scores on
  it (97% self-reported for its cloud agent with its own judge; about 30% for Browser Use with
  GPT-4o in the dataset paper's human evaluation), it publishes its judge, prompts and human
  labels, and its licence allows use. BU Bench is Browser Use's own, ships encrypted with a
  request not to publish the tasks, and has no licence; WebVoyager's tasks are older and its
  published judge is weaker.
- **Tasks Quiet was not tuned on.** The draw leaves out the monorepo's 40 hill-climbing tasks and
  their sites. It also leaves out sites that refuse a headless Chromium from this machine: a
  third of those drawn. Blocking differences between arms are therefore mostly out of scope.
- **Judge as published.** WebJudge's prompts and procedure, unchanged, read from the vendored
  code. Its Online-Mind2Web mode takes no final answer and no page text, so neither is given,
  for any arm. Two forced differences: no `temperature` or `max_tokens` (the Codex backend
  refuses them), and the judge model is GPT-6 Luna at medium effort, upstream's current
  recommendation, rather than the retired o4-mini.
- **Same evidence for every arm.** Screenshots are taken by the harness, not by the arms' tools,
  at every model request; the action history is every arm's tool calls without its answer tool.
- **Blocked runs.** Detected from a model-free preflight, the observer's looks and the model's
  input; not judged, reported apart, and a task blocked for every arm is dropped.

Open:

- Agreement with human labels on our own runs is not measured yet; it needs a labelled batch.
- The machine is in Hungary: some sites serve regional pages (Samsung, Red Bull in Hungarian),
  which can make a US-worded task harder for every arm alike. The dataset's authors ran from
  the US.
- Whether the Codex backend serves gpt-6-luna to the owner's sign-in is untested; the first
  judge call would fail at once if not, and `--judge-model=gpt-6.1-sol` is the fallback.

### Online-Mind2Web, 1 repetition (after the capture fix)

Three parts run back to back (`2026-11-15T23-39-14.391Z`, `2026-11-16T00-32-48.490Z`,
`2026-11-16T01-31-59.556Z`), 30 tasks, revision `0e7bb6b`; the checkout differed between parts
only by the ledger's own rows. 27 tasks were unblocked for all three arms.

| Arm            | Success (27 common tasks) | Median cost | Median time | Median calls |
| -------------- | ------------------------- | ----------- | ----------- | ------------ |
| Quiet          | 10/27                     | $0.27       | 59 s        | 10           |
| browser-use    | 16/27                     | $0.28       | 78 s        | 15           |
| browser-use-pi | 16/27                     | $0.24       | 85 s        | 17.5         |

On real sites Quiet is behind. The judge's reasons for its failures: it reads and infers
instead of applying the site's own filters and sorts, it reports controls as broken and stops
after about 10 calls, and it stops short of the requested end action. Round 4 works on these.
One repetition per task: the intervals are wide.

### Online-Mind2Web, 1 repetition, after round 4

Parts `2026-11-16T02-33-57.865Z`, `2026-11-16T03-39-35.751Z` (stopped after 27 of 30 runs) and
`2026-11-16T04-35-12.724Z`. 27 tasks were unblocked for all three arms.

| Arm            | Success (27 common tasks) | Median cost | Median time | Median calls |
| -------------- | ------------------------- | ----------- | ----------- | ------------ |
| Quiet          | 16/27                     | $0.34       | 86 s        | 10           |
| browser-use    | 13/27                     | $0.26       | 67 s        | 16           |
| browser-use-pi | 13/27                     | $0.26       | 73 s        | 17           |

The competitors, unchanged, scored 16/27 the batch before and 13/27 here: one repetition on live
sites moves by several tasks between batches, so neither batch alone ranks the arms. Quiet's cost
includes three upstream failures charged at their worst case (about $7) and requests three times
the competitors' size; round 5 works on both.

### Online-Mind2Web: the shipped agent (2026-11-16)

Batch `2026-11-16T07-48-37.727Z`: `quiet` (eval tool loop) and `quiet-agent` (the agent Quiet
ships, now in `@quietlabs/browser-actions/agent`), 1 repetition, concurrency 4, against the
competitors' runs from the eight batches since the capture fix (`--baseline`). $31.33.

| Arm            | Success     | Median cost | Median time | Median calls |
| -------------- | ----------- | ----------- | ----------- | ------------ |
| quiet-agent    | 16/28 (57%) | $0.20       | 83 s        | 11           |
| quiet          | 15/27 (56%) | $0.25       | 97 s        | 13           |
| browser-use    | 37/74 (50%) | $0.29       | 80 s        | 16           |
| browser-use-pi | 39/72 (54%) | $0.30       | 85 s        | 19           |

Paired by task, `quiet` is +2 points against browser-use (-12 to +17) and 0 against
browser-use-pi (-14 to +14): level within noise. The shipped agent is at least as good as the
eval loop and the cheapest arm. Production's unattended approval policy refused a kept step in 4
of its 28 runs (3 failures, 1 blocked); in real Quiet the owner or the approval reviewer decides
those.

## Where to pick up

1. Round 6 on `quiet-agent`, from `.plans/2026-11-16-failure-analysis.md`: act and look in one
   call, compact results instead of whole pages, the closest-equivalent end action, bringing the
   result into view before answering. The 300 s abort only affects the eval loop.
2. Decide the benchmark's approval policy for kept steps (production's reviewer or the owner).
3. Harness: count CAPTCHA pages as blocked, leave out tasks no arm can do, measure the judge
   against human labels, refresh the competitor baseline (the stored one is from 2026-11-15/16).
4. Then the interface freeze, the package publish and real Quiet adopting the agent.
