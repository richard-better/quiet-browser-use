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

| Scenario        | Track-A family  | What it tests                                     |
| --------------- | --------------- | ------------------------------------------------- |
| `invoice-table` | `invoice-table` | Reading and reconciling values across a table.    |
| `shadow-form`   | `shadow-form`   | Filling and submitting a form inside a shadow DOM. |

Use the development variants for climbing and keep the held-out variant (`-4`) for the final
comparison of a round only.

## Arms

| Arm              | What runs                                                                               |
| ---------------- | --------------------------------------------------------------------------------------- |
| `quiet`          | Quiet's browser service and its three model tools, driven by the tool loop in this repo. |
| `browser-use`    | The Python `browser-use` agent, latest release, installed with `uv`.                     |
| `browser-use-pi` | `@browser_use/pi`, latest release, installed with npm.                                   |

Each arm gets the same task text, the same fixture URL, a fresh browser profile, and the same
step and time limits. Each arm returns its final answer as text; the harness extracts the JSON
answer and grades it with the Track-A grader.

## Comparisons

- A comparison runs all arms in one invocation, interleaved, with at least 10 repetitions per
  scenario and arm (the repository rule from Quiet: runs of one revision hours apart differ
  widely).
- Report per arm: success rate with a bootstrap interval (`@quietlabs/evals/compare`), median
  time, median cost, and failures by cause.
- Keep every run's trace (model requests through the proxy, the arm's own log, the final
  answer) under `.quiet/evaluations/benchmark/<timestamp>/`, outside git.
