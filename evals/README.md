# Browser benchmark

Runs the same browser tasks through Quiet's browser and through competing browser agents, on
the same model, and grades every run the same way. The design is in
[`.plans/2026-11-15-benchmark/`](../.plans/2026-11-15-benchmark/README.md).

## Run it

```sh
mise run bench:setup        # once: installs the competitors exactly as pinned
mise run bench:test         # the harness against a fake Codex backend; no paid calls

# Prints the planned runs and the estimated cost, and exits. Free.
mise run bench -- --scenarios=invoice-table,shadow-form --arms=quiet,browser-use,browser-use-pi --reps=10

# Runs them. Paid: ask the owner first and use the cap they approve.
mise run bench -- --reps=10 --max-spend-usd=<approved cap>
```

| Option            | Default                            | Meaning                                                         |
| ----------------- | ---------------------------------- | --------------------------------------------------------------- |
| `--scenarios`     | all twelve Track-A families        | Track-A families to run.                                        |
| `--arms`          | `quiet,browser-use,browser-use-pi` | Agents to compare.                                              |
| `--reps`          | `10`                               | Repetitions per scenario and arm; compare at 10 or more.        |
| `--split`         | `development`                      | `held-out` runs variant 4 only, for a round's final comparison. |
| `--model`         | `gpt-6.1-sol`                      | The one model every arm must ask for; the proxy refuses others. |
| `--effort`        | `medium`                           | Reasoning effort, set in each arm's own configuration.          |
| `--max-steps`     | `25`                               | Model requests per run, in each arm's own step limit.           |
| `--headed`        | off                                | Show the browsers.                                              |
| `--upstream`      | `codex`                            | `fake` serves the model from the scripted fake backend instead. |
| `--max-spend-usd` | none                               | Without it the run prints its estimate and exits.               |

The model calls use the owner's Codex sign-in. A run reads it from the owner's Quiet instance,
read-only from a private copy of its vault (`readOwnerCodexOAuth`), or from `CODEX_OAUTH` when
that holds the `codex-oauth` JSON (`access`, `accountId`, `expires`). Only the access token and
the account id are kept; the refresh token is never used, so a run cannot sign the owner's
installation out. A token that expires within 15 minutes is refused before any run.

Each invocation writes a batch under `.quiet/evaluations/benchmark/<timestamp>/` (gitignored):

- `manifest.json`: revision, arm versions, model, effort, limits, Chromium, the planned runs.
- `ledger.jsonl`: every model request the proxy received, its tokens, its list-price cost, the
  batch's running total, and refusals.
- `runs/<run>/`: `run.json` (answer, grade, cost, failure), `model/` (each request as sent to the
  backend and its raw reply), and the arm's own log: `quiet-trace.jsonl` for Quiet, `agent.log`,
  `result.json` and `workspace/` (the agent's own run journal) for the competitors.
- `report.md` and `report.json`: per arm, and per arm and scenario, the success rate with a
  bootstrap interval (`@quietlabs/evals/compare`), right answers, median time, median cost,
  median model calls, and failures by cause.

A run against the real backend also appends its spend to [`ledger.md`](ledger.md), the running
total against the project's $500 budget.

## The arms

Every arm gets the same task text, the same fixture URL, a fresh browser profile, the same
pinned Chromium (Patchright's, launched through a wrapper that adds `--use-mock-keychain`; see
below), the same model and effort, at most `--max-steps` model requests and the task's 300 s.

| Arm              | Version                       | What runs                                                                                                                                                                                                                          |
| ---------------- | ----------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `quiet`          | this repository               | `packages/browser`'s service behind its three model tools (`browser_run`, `browser_observe`, `browser_manage`), driven by Track A's tool loop (`runToolJourney`), with an AI SDK Responses model pointed at the proxy. In process. |
| `browser-use`    | `browser-use==1.0.5` (uv)     | `arms/browser-use/run_agent.py`: browser-use's evaluated setup for OpenAI reasoning models, a Pydantic AI `OpenAIResponsesModel` with the stateless profile its own gateway uses for gpt-6.1-sol, pointed at the proxy. Judge off. |
| `browser-use-pi` | `@browser_use/pi@0.1.0` (npm) | `arms/browser-use-pi/run-agent.mjs`: pi-ai 0.85.1's own `openai-codex` transport, what a ChatGPT sign-in uses in Pi, with its base URL moved to the proxy. Server-sent events rather than its WebSocket.                           |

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
(`packages/browser/evals/track-a/`) through `src/grade.ts`: `long-article`, `recipe`,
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

One local proxy (`src/proxy/proxy.ts`) carries every arm's model traffic to the Codex backend.
Each run gets its own token, so arms never see the owner's access token and every call in the
ledger has an owner. The proxy serves the Responses API as api.openai.com does
(`POST /v1/responses`, streamed or not, rewritten for Codex as
`packages/browser-actions/evals/codex.ts` does) and the Codex backend's own route
(`POST /backend-api/codex/responses`, passed through), and refuses any other model and any other
route.

The proxy holds each call at the most it can bill before sending it: its request bytes over
three as input tokens, and gpt-6.1-sol's whole 128,000-token output allowance, about $1.30. A
call that could take the batch past `--max-spend-usd` is refused unsent with HTTP 402
`spend_cap_reached`, the run is recorded as a `spend-cap` failure, and no further run starts.
Settled calls are priced from the usage the reply reported, at list price from
`packages/development-support/src/spend-guard/prices.ts` ($2 input, $0.10 cached input, $10
output per million). The estimate the runner prints assumes every run uses its whole step limit
at 20,000 input and 1,500 output tokens per call, so it errs high.

## The fake Codex backend

`src/fake-codex/` stands in for the Codex backend in tests and in `--upstream=fake` runs. It
refuses what the real backend is known to refuse (a wrong token or account id, missing
`instructions`, `store` other than false, an unstreamed request, `max_output_tokens`,
`temperature`, `top_p`, `previous_response_id`, stored item references, reasoning it did not
issue), and it builds every reply from the envelopes of a real Codex SSE capture
(`packages/evals/src/model-budget/fixtures/codex-recorded-responses.json`); its tests check the
event order and every event's fields against that capture. A scripted policy plays the model: it
solves every family, development and held-out variants alike, with the asking arm's own tools
(Quiet's `browser_run` and `browser_observe`; one Python or JavaScript cell for the competitors)
and reads its answer from their results. `mise run bench:test` runs every family through every
arm this way. On the canvas the scripted Quiet arm takes a screenshot and finds the requested
colour in the image its request carried, so the run fails if Quiet's loop stops showing the model
its screenshots; the competitors' scripts find it in the canvas's pixels. The scripted Quiet arm
also opens as `agent` whenever `browser_manage` offers it, as gpt-6.1-sol did, so a tool that
offers an identity the run is not admitted with fails the run. And unless its instructions say how to fill
a placeholder, it answers a receipt with the page's whole receipt line, as gpt-6.1-sol did.
