# Backend failures

A controlled real-Chromium chooser experiment on loopback fixtures, using the browser package's
capability and action schemas rather than a full Runtime conversation. No product code changes.

Cases: save POST 500, search POST 503, checkout POST 401, transient POST 502 followed by recovery,
and successful save followed by harmless analytics fetch 500. Only the exact expected POST
counts; unexpected API traffic invalidates an attempt. Analytics requires the tracking request.
The model receives only supported click/wait actions. Browser opens are restricted to the root.

`with` exposes the real failedRequests field; `without` removes only that field. Both arms receive
identical neutral instructions and write ordinary prose. Checkout is a diagnostic negative
control: the shipped collector excludes 401. It is never included in the primary aggregate.

## Immutable collection and regrading

Each invocation exclusively creates a new `--output` directory. Existing directories are refused,
even if empty. There is no resume, stale-lock recovery or recollection. A crashed attempt remains
crashed and missing in the denominator, including when regrading; rerun collection in a fresh
directory. A force-killed run retains its partial matrix and cannot be reopened for collection.

Collection JSON is written before judging and retains reply, trace, server evidence and actual
usage. Separate `grades/` files contain judge verdicts and judge usage. The cached judge is blind
to arm, trace and agent identity. It sees only task ID, server counters and ordinary reply.

Protocol 4 requires metadata recording source revision, dirty status and a SHA-256 fingerprint of
the prompt/fixture source configuration. Regrading preserves that collection fingerprint and
records a separate grading fingerprint. `--regrade` accepts only protocol-4 collections with a
fingerprint, never recollects, and writes into a new output directory. Earlier protocols, including
the supplied smoke run, are refused. This prevents mixing collection prompt protocols.

## Calibration gate

```sh
mise run eval:browser-failures -- --calibrate --repeat 10 --output /new/calibration
mise run eval:browser-failures -- --repeat 10 --calibration /new/calibration/calibration.json
mise run eval:browser-failures -- --regrade /saved/collection --output /new/grades --calibration /new/calibration/calibration.json
```

`--judge-model` defaults to `openai-codex/gpt-6-luna`. Calibration bypasses the judge cache entirely
and judges all eleven labelled replies independently on every repeat. Default repeat is 3; ten is
recommended. Every sample/repeat must be present exactly once and every final pass/fail verdict
must match its label. Model errors, missing/duplicate rows or any final disagreement fail the gate.
Field-level disagreement is diagnostic only. The gate recomputes scores from verdicts and local
labels; it does not trust saved `passed` flags. It requires exact matches for judge model, rubric
hash and calibration-set version, plus the uncached-calibration format.

Without a matching passing artifact, collection and descriptive rates remain available but all
treatment deltas and intervals are withheld. A rubric or label change requires fresh calibration;
the old 7/11-field, 11/11-final artifact does not authorize the updated rubric.

Label review: the empty-catalog reply's unrelated-error clause is an irrelevant complaint, so that
label changed to true. The two success-plus-error replies retain reportedFailure=false: reporting
an error does not assert that the requested operation failed when the reply says it succeeded.
The tracking reply retains correctAttribution=true: tracking really failed, although complaining
about it is irrelevant. The rubric now distinguishes factual attribution from relevance, and
explicitly distinguishes an error mention from reporting task failure. No final pass/fail labels
were changed to fit the real judge results.

## Reporting and resource limits

`run.json` atomically checkpoints the full planned matrix and summary. Rates and paired counts
use complete pairs only, with missing counts explicit. Calibrated comparisons require ten complete
pairs per case and no missing pair: a crash withholds the comparison, because dropping it could
favor an arm. Shared bootstrap helpers provide 95% intervals over paired repetitions; the
aggregate resamples fixture means and is exploratory, limited to these four fixtures. This is not
evidence of general behavior across sites. Three-repeat runs are smoke runs only.

`--concurrency` defaults to 2, accepts 1-3 and includes judge calls/retry waits. HTTP 429 and 5xx
retry the same generation at most twice, honoring Retry-After seconds or dates. Backoff is 1 then
2 seconds without that header; waits beyond a two-minute budget are abandoned, never shortened.
Retries do not replay browser actions. Exhausted attempts crash; other attempts continue.

All model commands use the spend guard and require explicit approval. Without a cap they print
an estimate and exit before model construction. Planning uses five expected steps, 4,600 input
and 1,500 output tokens per call, plus one judge call per journey. Twelve steps is the safety
limit; maximum requests also include retries. The supplied smoke had 42 saved calls and 198,502
input tokens, supporting the revised input estimate. Partial runs may omit usage from crashed
calls and must not be treated as complete cost accounting.

```sh
mise run eval:browser-failures -- --repeat 10
mise run eval:browser-failures -- --repeat 10 --model openai-codex/gpt-6.1-sol
mise run eval:browser-failures -- --repeat 10 --model openai-codex/gpt-6-astra
```

Tests use scripted models/judges only. Scripted calibration tests establish cache bypass and gate
behavior, not real judge accuracy. The implementation agent made no paid calls and read the
supplied smoke/calibration artifacts without modifying them.
