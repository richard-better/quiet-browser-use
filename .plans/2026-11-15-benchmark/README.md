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

Both reuse the synthetic Track-A fixtures already in `packages/browser/evals/track-a/`: local
pages, no live-site drift or bot checks, and deterministic graders.

| Scenario        | Track-A family  | What it tests                                      |
| --------------- | --------------- | -------------------------------------------------- |
| `invoice-table` | `invoice-table` | Reading and reconciling values across a table.     |
| `shadow-form`   | `shadow-form`   | Filling and submitting a form inside a shadow DOM. |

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
  reasoning never count. Task texts never contain their answers (tested), so seeing the value
  means the environment showed it. A value read only from a screenshot is not counted.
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
