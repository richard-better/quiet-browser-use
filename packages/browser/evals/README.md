# Browser research evals

These maintained command-line experiments exercise the real TypeScript browser driver. They
retain traces and independent grades; they are not shipped Runtime behavior. Run commands from
the repository root through mise. The tasks use `bun --no-env-file` so Bun cannot load credentials
before the script's spend guard.

Every live invocation is paid. First run without a spend cap to print its estimate and exit.
Obtain the owner's approval for that exact run, then append the approved `--max-spend-usd` value.
[Repository paid-run rules](../../../AGENTS.md) apply, including matched revision comparisons with
at least ten repeats per case. Small default smoke samples do not establish comparative quality.
No paid run is needed to discover the commands or validate an uncapped estimate.

| Task                     | Inputs and purpose                                                                                                                                                                                                                                                                                                                                                            | Output                                                                                  |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| `eval:browser-fixture`   | Synthetic invoice/support tasks. `QUIET_BROWSER_EVAL_TASK=invoice-work`, `invoice-personal` or `support-ticket`.                                                                                                                                                                                                                                                              | `QUIET_BROWSER_EVAL_OUTPUT`, default `artifacts/browser-evaluation/<task>.json`         |
| `eval:browser-procedure` | Synthetic first/repeat invoice pair; set `QUIET_PROCEDURE_MODEL_EVIDENCE` before a paid run.                                                                                                                                                                                                                                                                                  | That required JSON path                                                                 |
| `eval:browser-standard`  | `<dataset.json> <task_id>`, one published task through the Gemini journey.                                                                                                                                                                                                                                                                                                    | `QUIET_BROWSER_EVAL_OUTPUT` or a task-hashed file under `artifacts/browser-evaluation/` |
| `eval:browser-jev`       | `--suite=fixture                                                                                                 \| live --arms=fast,grounded,legacy,tools --repetitions=N`; optional `--tasks`, `--model`, `--output`.                                                                                                                                                       | Private trace/manifest directory under `.quiet/evaluations/` by default                 |
| `eval:browser-live`      | `<dataset.json> <journey                                                                                         \| jev> <provider/model> [repetitions]`; live public sites.                                                                                                                                                                                                  | Timestamped batch under `.quiet/evaluations/live/`                                      |
| `eval:browser-track-a`   | `<task-id                                                                                                        \| development                                                                                         \| held-out> [model] [repetitions]`; checked-in synthetic fixture cases. `QUIET_BROWSER_EVAL_BACKEND`chooses`gemini`, `journey`, `jev`or`enumerated`. | `.quiet/evaluations/track-a/` batch with manifest/traces/grades                         |
| `eval:browser-failures`  | Existing failed-request fixture comparison.                                                                                                                                                                                                                                                                                                                                   | Runner's recorded failure evidence                                                      |

For example, these commands only request uncapped estimates:

```sh
mise run eval:browser-fixture
mise run eval:browser-jev -- --suite=fixture --arms=fast,grounded --repetitions=1
mise run eval:browser-track-a -- development gemini-3.8-flash 1
mise run eval:browser-standard -- /path/to/full-public-tasks.json TASK_ID
mise run eval:browser-live -- /path/to/full-public-tasks.json journey google/gemini-3.8-flash 1
```

The standard/live dataset is a JSON array containing `task_id`, `website`, `task_description`
and nonnegative `reference_length`; live rows may also carry difficulty `level`. The checked-in
`datasets/online-mind2web-40.json` is an ID/level selection manifest, not that full dataset.
Supply actual full public task records; do not substitute the selection file or invent missing
instructions. `datasets/track-a.json` belongs to the separate synthetic Track-A fixture.

After approval, the fixture/procedure/standard Gemini runners read `GEMINI_API_KEY` or their
explicit/local dotenv source after the guard. Jev reads the selected writer model's key and
`TYPESAFE_API_KEY` after the guard. Live and Track-A use their selected backend's credentials.
See each runner's source for backend-specific environment flags. Uncapped estimates need no keys
or browser instance; dataset-based commands still need a valid public input dataset.

`browser-loop/` is retained because Jev, live and Track-A runners use it. Jev's `legacy` arm is
the original enumerated-loop experimental control, alongside the fast, grounded and tools arms.
It is not a stored-data compatibility layer. Keep its recorded-data interpretation separate
from the production Runtime/page-check path and avoid treating a single experiment as a release gate.

The [Runtime research commands](../../runtime/evals/README.md) run whole Runtime browser tasks,
judge recorded batches, and exercise reviewer and injection behavior.
