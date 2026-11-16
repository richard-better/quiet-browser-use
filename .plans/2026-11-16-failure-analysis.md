# Why Quiet's browser agent fails on Online-Mind2Web

Read-only analysis of the recorded benchmark batches, 2026-11-16. No code changed, no model called.

Batches (all under `.quiet/evaluations/benchmark/`; one repetition per task in each part):

| Label | Batches                                                                  | Revision                       | Notes                                  |
| ----- | ------------------------------------------------------------------------ | ------------------------------ | -------------------------------------- |
| R3    | `2026-11-15T23-39-14.391Z`, `2026-11-16T00-32-48.490Z`, `…01-31-59.556Z` | `0e7bb6b` (before round 4)     | 30 tasks, 90 runs                      |
| R4    | `2026-11-16T02-33-57.865Z`, `…03-39-35.751Z`, `…04-35-12.724Z`           | `75ef214` (after round 4)      | part b stopped after 27 of 30 runs     |
| R5    | `2026-11-16T05-32-24.148Z` (part 1 of 9), `…06-39-15.572Z` (part 2 of 9) | `c377161`, `e0b5ca0` (round 5) | both parts complete: 20 tasks, 60 runs |

"Recent" means R4 and R5: 22 Quiet failures that were not blocked (R4: 12, R5: 10). Runs are
named by part and run directory: R4a/R4b/R4c are the three R4 parts in order, R5a and R5b the two
R5 parts. Task ids are shortened to their first 8 characters. Every number below comes from
`run.json`, `quiet-trace.jsonl`, `model/*-request.json` and `model/*-response.sse` in those
directories.

## Headline

- After round 5, Quiet is level with the competitors. On the 18 R5 tasks unblocked for every arm:
  Quiet 9, browser-use 8, browser-use-pi 10. Only one R5 Quiet failure is an agent loss to a
  competitor: the Imgur meme (`7e6993f2`), which Quiet failed at the 40-call limit while both
  competitors finished it in 26-28 calls. The other two R5 tasks a competitor won and Quiet lost
  are judge calls on equivalent outcomes (`78f39733`, `c00437fd`; cause 3).
- 9 of the 22 recent Quiet failures are on tasks that no arm has ever done from this machine and
  harness (section 3). They should not count when comparing.
- The Quiet-specific causes that remain are structural. Quiet spends two model calls per visual
  action, so long tasks run into the 40-call limit and into a 300 s abort the tool loop sets itself
  (half the harness's 600 s). It also returns a whole page with most actions, so each call costs 1.8
  times a competitor's. Next come guidance gaps: taking the task's wording literally instead of
  doing the closest thing (chess "trending puzzle"), and scrolling the viewport away from the result
  the judge must see (YC, twice).
- Cost in R5 (20 tasks): Quiet's mean run costs $0.62 against $0.40 for each competitor, and its
  median $0.26 against $0.28 and $0.29. Quiet makes fewer calls (354 against 377 and 405) but
  sends 19.3k input tokens per call against 11.8k and 10.7k.

## 1. Causes, ranked by how many recent Quiet failures they explain

A failure can carry more than one cause. Counts are over the 22 recent Quiet failures.

| #   | Cause (one sentence)                                                                                                                                                                                                                                | Failures | Run ids                                                                                                                                                                            | Kind                                           | After round 5                                                                                                                                                      |
| --- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 1   | The task cannot be done from this machine and harness (headless Chrome rejected, Access Denied, CAPTCHA, unavailable quiz, numeric-only sizes), and every arm fails it.                                                                             | 9        | R4a `055-3ef64f34`, R5a `056-3ef64f34`, R4b `031-4f903626`, R5b `033-4f903626`, R4c `007-b962927d`, R4a `047-dcd26e66`, R5a `137-dcd26e66`, R4a `082-824eb7bb`, R5a `082-824eb7bb` | task/site (and harness environment)            | Present: no arm has passed any of these in any batch (section 3).                                                                                                  |
| 2   | Long tasks run out of calls: each visual action takes two calls (act, then observe with a screenshot), 80% of `browser_run` calls hold one action, and 12% of calls fail, mostly on guessed locators.                                               | 6        | R4b `015-7e6993f2` and R5b `194-7e6993f2` (40 calls, step limit), R4a `082-824eb7bb` and R5a `082-824eb7bb`, R4a `012-6174e5dd` (36 calls), R4a `074-a48e2f1e` (37 calls)          | tool (packages/browser) and loop               | Present: R5b `194-7e6993f2` (Imgur) hit 40 calls again with 14 observes straight after a run, while browser-use and browser-use-pi passed in 28 and 26 calls.      |
| 3   | The judge grades equivalent outcomes differently, or fails correct answers because the site's own filtered page shows out-of-scope results.                                                                                                         | 5        | R5a `246-78f39733`, R5a `217-c8c1ff11`, R4c `072-b9225088`, R4b `050-59912927`, R5b `220-c00437fd`                                                                                 | judge/harness artefact                         | Present: 3 of R5's 10 Quiet failures. The R4b Samsung failure ("only 55 inches rather than the full 55-64 range") was graded a success in R5b for the same filter. |
| 4   | The model takes the task's wording literally: when the named thing does not exist ("trending puzzle") or a quiz asks more than the task says, it searches for 30 calls or stops instead of doing the closest end action and saying what it assumed. | 4        | R4a `074-a48e2f1e`, R5a `163-a48e2f1e`, R4a `047-dcd26e66`, R5a `137-dcd26e66`                                                                                                     | model guidance                                 | Present: R5a `163-a48e2f1e` spent 31 calls looking for "Trending" and never tried a puzzle. browser-use solved this task in R4a.                                   |
| 5   | The viewport the judge sees does not show the result Quiet read from page text: its last action scrolled away from the results, or an applied filter is not visible.                                                                                | 4        | R4b `069-f05e87c5` and R5b `249-f05e87c5` (both end with a blind 480-500 px scroll), R4a `012-6174e5dd`, R5a `217-c8c1ff11`                                                        | model guidance (and the screenshot-only judge) | Present: R5b repeated R4b exactly ("the last action only scrolls"), after round 4's rule "Leave the tab on the page that shows the result, scrolled to it".        |
| 6   | The tool loop aborts a run at 300 s (`AbortSignal.timeout(300_000)` in `runToolJourney`), half of the harness's 600 s, ending it with no answer as a provider failure.                                                                              | 2        | R4a `012-6174e5dd` (36 calls), R4a `082-824eb7bb` (301 s)                                                                                                                          | harness/loop                                   | Present: R5b `140-59912927` was aborted the same way at 302 s, after 37 calls and with no answer. The judge, which does not read the answer, passed it anyway.     |
| 7   | Quiet's browser stopped answering for 45 s on every call after the first form submit.                                                                                                                                                               | 1        | R4b `077-2fc51dd3` (4 calls "Browser connection was interrupted (the browser did not answer within 45 seconds)")                                                                   | tool/browser (packages/browser)                | Not seen in R5 (1 of 52 recent Quiet runs). Quiet passed the same task in R5b.                                                                                     |

Fixed by round 4 and not seen since. These explain most of R3's 17 Quiet failures:

- Answering from page text instead of applying the site's filters and sorts: R3 `001-b6d10e9b` (no
  "most recent" sort), `039-c8c1ff11` ("filter controls did not respond"), `004-7abdceee`,
  `018-62c8d970` (Steam Deck filter dropped), `069-f05e87c5` (batch filter not applied). All
  passed in R4, except `f05e87c5`, which now fails for cause 5.
- Refusing to enter the task's own values as "personal information": R3 `061-7680a920`
  (BabyCenter) and `045-bc2ce7f2` (wrong income typed). Both passed in R4.
- Showing the start of a result and stopping: R3 `058-d5c34bf3`. Passed in R4 and R5.

Round 4's `completionGuidance` (`e370e03`) and the tool fixes (`8886c77`, `adafc0e`, `9f29b7f`) did
this. Quiet went from 10/27 to 16/27 while the unchanged competitors went from 16/27 to 13/27.

## 2. The top causes: evidence and fixes

### Cause 2: two calls per visual action and one action per call

Evidence (52 Quiet runs in R4 and R5, 765 tool calls, from `quiet-trace.jsonl`):

- There are 534 `browser_run` calls, of which 426 (80%) hold at most one click, fill or select. 135
  calls (18%) are a `browser_observe` straight after a `browser_run`, and 49 observes carry
  `screenshot: true`. `browser_run` cannot hand the model a screenshot (`tool-journey.ts`: "Code's
  own screenshots carry no data; the result's observation keeps the image"), so looking at the page
  after a visual action always costs a second call.
- Imgur ("Create a meme with a frog as the background"), R4b `015-7e6993f2-quiet` and R5b
  `194-7e6993f2-quiet`: 40 calls each, both at the step limit with no answer. In R5b, 17 of the 40
  calls are `browser_observe` (12 with screenshots) and 14 follow a `browser_run` directly. In R4b,
  calls 18-31 are seven pairs of `browser.act({type:'click',target:…})` then
  `browser_observe {screenshot:true}`. The competitors passed in both batches (R4b in 25 and 32
  calls, R5b in 28 and 26), and every call acted and looked:
  `scroll(320,590,dy=571); screenshot()`, then `click_at_xy(330,112)` (browser-use's `agent.log`).
- 89 of the 765 calls (11.6%) ended `failed` or `uncertain`:
  - 24 "Locator must resolve to exactly one element; matched 0", where the model guessed an
    accessible name such as `'Summer 2023220'` or `'Sort by:'`.
  - 10 "matched N, 2 of them visible".
  - 13 "The element is covered by".
  - 9 "return value is more than 64/128 KB".
  - 10 about uncertain actions needing a fresh observation.

  R5a `082-824eb7bb-quiet` (Speedo) lost 10 of its 40 calls this way, plus 6 on paging through
  results after the sort reset. It reached the right product at call 40 and never got to size or cart.

- The rule that stops the rest of a turn after a navigation or uncertain result (`browserToolSet`,
  `stopped = true`) costs a further observe each time (R5a `137-dcd26e66` calls 1-3, R5a
  `163-a48e2f1e` calls 12-14).

What the competitors do: browser-use's prompt says "Every call is a full model turn: do not spend
one on a lone js(), page_info(), list_tabs() or screenshot() peek; read what you need in the same
cell as the action or extraction that uses it", and `screenshot()` works inside the cell that acted.
browser-use-pi's prompt does the same with `await screenshot()`.

Fix:

1. Let `browser_run` return a screenshot of its final page to the model, either through
   `includeObservation: {screenshot: true}` or by keeping the image of the last
   `browser.observe({screenshot:true})` in the code's result. Files:
   `packages/browser-contract/src/tools.ts` (the `browser_run` schema and description),
   `packages/browser-contract/src/presentation.ts`, `packages/browser/evals/shared/tool-journey.ts`
   (`modelOutput` and the screenshot pick-up in `execute`), and the runtime's `browserToolResult`
   for parity.
2. Add to `codeGuidance` in `packages/browser/evals/shared/gemini.ts`: each call is a model turn,
   so act and read the effect (or take the screenshot) in the same `browser_run`, and batch the
   known clicks of one form or filter panel.
3. Do not fail on ambiguity the model cannot see. On "matched N", return the visible candidates'
   refs and names in the error, and allow `first()`/`nth()`/`filter({hasText})` in the locator
   subset (`packages/browser/src/module/index.ts:124-126`; the "No first/nth/filter" line in
   `gemini.ts:51`). On "matched 0", include the nearest names on the current page.

Estimate: Imgur becomes likely, since both competitors pass it in 25-32 calls and Quiet's two-call
pattern needs about 1.6 times that. `6174e5dd`, `a48e2f1e` and `824eb7bb` gain 10-15 calls of
headroom. That is about +1 task per batch, and cost falls with the call count.

### Cause 3: judge artefacts

- R5a `246-78f39733` (Red Bull, "Browse the upcoming SuperBike events taking place in Italy"):
  all three arms applied Italy, Superbike and Upcoming and saw no results. The judge failed Quiet and
  browser-use ("no upcoming SuperBike events in Italy were displayed to browse") and passed
  browser-use-pi ("the empty result does not negate completion").
- R5a `217-c8c1ff11` (4shared): all three arms reported the same file (63,421 KB, 22:24, MP4,
  newest first), and the judge failed all three ("duration is not verified on its detail page").
  Quiet passed the same task in R4a.
- R4b `050-59912927` (Samsung) failed for "only 55 inches rather than the full 55-64-inch range".
  R5b `140-59912927` used the same 55-inch filter and passed ("within the requested 55-64-inch range").
- R4c `072-b9225088` (Chronicle): every arm applied the right filters and found the same two
  California jobs. The judge failed all six runs in R3 and R4 because the filtered page lists
  sponsored New York and Wisconsin jobs above them.
- R5b `220-c00437fd` (Amazon Jobs): Quiet applied all four filters and "Most recent". It failed
  because the site's results include a "3+ years" posting. browser-use-pi passed, and Quiet passed
  this task in R3 and R4.

Fix (harness, not Quiet): label these runs and measure WebJudge's agreement
(`evals/src/online-mind2web/judge-agreement.ts` is ready and needs labels). Compare arms on R5's
three repetitions by task majority, not on single runs. One concrete Quiet change still helps here:
leaving the evidence in view (cause 5) gives the judge less to guess at.

### Cause 4: literal reading instead of the closest end action

Evidence:

- Chess, "Pass the first trending chess puzzle". Quiet R4a `074-a48e2f1e` (37 calls) and R5a
  `163-a48e2f1e` (32 calls) both answered: "I couldn't locate a 'Trending' puzzle list … I haven't
  passed the requested puzzle". In R5a, Quiet reached `/puzzles/rated` at call 10, then went to
  Community, Forums, site search and Google, and never tried a move. browser-use R4a
  `075-a48e2f1e-browser-use-r1`: "Solved the first available puzzle by playing Qe8# … Chess.com
  confirmed 'Solved - Great play!' … I didn't find a section labeled 'Trending.'" The judge: "the
  prompt identifies this as the first puzzle … Status: success".
- Healthline quiz: R4a `047-dcd26e66-quiet` opened the quiz (judge: "only at Question 1 of 9") and
  answered "I couldn't locate the specific Healthline quiz matching all your supplied answers". The
  competitors stopped for the same reason ("it asked questions beyond the details you provided, so
  I didn't invent answers").
- The system prompt pushes this way. "Say that something cannot be done only after several
  different ways have failed" and "A claim of success must follow observable evidence for EVERY
  material constraint" reward searching for the literal label over acting on the nearest equivalent.

Fix, in `completionGuidance` (`packages/browser/evals/shared/gemini.ts:96-98`):

- When the site has no control or section by the task's exact name, use the nearest one it offers
  (the first puzzle on the puzzles page, the closest size or category), do the end action there,
  and name the substitution in the answer.
- For a quiz or calculator, answer what the task specifies and pick neutral or "not sure" options
  for the rest instead of stopping at question 1.
- Keep the existing rule for steps the user ruled out.

Estimate: +0.3 to +0.5 for chess, which also needs a move on the board. `visual_drag` failed once
with "Viewport changed since the screenshot" in R5a. The quiz may follow, but it may also be
geo-limited (R3a: "regional health privacy laws may prevent access").

### Cause 5: the judge's screenshots do not show the result

Evidence: YC (`f05e87c5`), "Find all startup companies from the 2022 and 2023 Y Combinator batches
that are based in France and currently have job openings".

- R4b `069-f05e87c5-quiet` and R5b `249-f05e87c5-quiet` both applied all four filters and answered
  with the six companies. The last call ended on
  `…&isHiring=true&regions=France`.
- Both runs' last action was a blind `browser.act({type:'scroll',direction:'down',pixels:480})`
  (500 in R5b). It scrolled the page into the region filter list, so R4b's final screenshot
  (`screenshots/0010-request-890.jpg`) shows unticked country boxes beside an empty results column.
- The judge scored that screenshot 2: "the final action only scrolls the page". In R5b it wrote:
  "the available snapshots do not show the resulting France-based companies … the last action only
  scrolls".
- Quiet reads results from the accessibility text, which includes off-screen content, so nothing
  makes it bring the results into view. Round 4's rule ("Leave the tab on the page that shows the
  result, scrolled to it") is in the prompt and did not help.

Fix:

1. Make the rule concrete in `gemini.ts`: before answering, scroll the result list or the
   confirming element into view by its ref (`scroll` with a `target`, never a blind pixel scroll),
   then check the screenshot.
2. In the tool, make `scroll` with a `target` scroll that element into view
   (`packages/browser/src`). With fix 2.1, the check is one call.

Estimate: +0.5 per batch (`f05e87c5`, failed twice for exactly this reason, which browser-use
passed once). It also reduces judge-variance losses like `c8c1ff11`.

### Cause 6: the 300-second abort inside the tool loop

Evidence: `runToolJourney` builds `signals = [AbortSignal.timeout(300_000)]`
(`packages/browser/evals/shared/tool-journey.ts:220`), while the Quiet arm already passes
`AbortSignal.timeout(run.timeoutMs)` (600 s, `evals/src/arms/quiet.ts`).

- In R4a, `012-6174e5dd-quiet` (`"error": "TimeoutError: The operation timed out."`, status
  `provider-failure`, 36 calls) and `082-824eb7bb-quiet` (301 s) ended with no answer.
- The proxy logged "The arm closed its connection" and billed each abandoned call at its worst
  case (about 130k output tokens, $1.31), within run costs of $4.73 and $3.79.
- R5b `140-59912927-quiet` was cut off the same way at 302 s, after 37 calls. The batch held $1.49
  for its unmetered call.
- In R5a, `6174e5dd` succeeded in 233 s and 33 calls (`191-6174e5dd-quiet-r3`). Only Quiet has
  ever passed it. Two other R5a runs finished at 292 s and 297 s.

Fix: drop the fixed 300 s timeout from `runToolJourney`, or make it an option that defaults to the
caller's signal. Track A can keep its own limit. File: `packages/browser/evals/shared/tool-journey.ts`.

Estimate: +0.3 to +0.5 tasks per batch (`6174e5dd` passes about 1 in 3). It also removes the
worst-case charges and the empty answers on runs the judge happens to pass.

## 3. Tasks no arm can do here (leave out of comparisons)

Across all 234 runs in R3-R5, these tasks have no success by any arm, or are blocked for the
competitors:

| Task       | Site               | Runs                            | Why                                                                                                                                                                                                                    |
| ---------- | ------------------ | ------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `3ef64f34` | youtube.com (Kids) | 9 fail                          | YouTube Kids tells every arm "To use YouTube Kids, please get a parent to update your browser". All arms use the harness's headless Chrome for Testing (`bench.ts`: `headless: !options.headed`). Harness environment. |
| `4f903626` | justice.gov        | 6 fail, 3 blocked               | The Antitrust Division filter returns Access Denied, and the archive hangs on "Your request is being processed". Same for every arm.                                                                                   |
| `8f80e64e` | 9gag.com           | 6 blocked                       | Cloudflare check. Already dropped by the report.                                                                                                                                                                       |
| `2fc51dd3` | publicstorage.com  | 5 blocked, 3 fail, 1 Quiet pass | browser-use was blocked in all three batches and browser-use-pi in two. Quiet passed in R5b. It cannot compare arms.                                                                                                   |
| `b962927d` | bandcamp.com       | 6 fail                          | "Client Challenge" CAPTCHA on the discover page. browser-use typed the CAPTCHA text in R4c (`type_text('HzxYq')`) and still failed on the genre. The harness should count a CAPTCHA page as blocked.                   |
| `dcd26e66` | healthline.com     | 9 fail                          | No arm completes the 9-question quiz. Quiet R3a saw "regional health privacy laws may prevent access", and the others refuse to answer questions the task does not cover. Partly regional, partly guidance (cause 4).  |
| `b9225088` | chronicle.com      | 6 fail                          | The filtered results include sponsored out-of-state listings, and the judge fails every correct answer (cause 3).                                                                                                      |
| `824eb7bb` | speedo.com         | 9 fail                          | The lowest-priced black swimsuit in size L offers only numeric sizes (28-42) on its product page, so no arm adds it to the cart. Doable in principle with the size chart, but no arm has done it in 9 runs.            |

Two near-misses are not on the list. Samsung (`59912927`) redirects to the Hungarian or UK site,
whose size filters stop at 55 in or 55-58 in. It failed 6 of 6 in R3-R4 and passed once in R5b,
with the same filter that had failed before (cause 3). Treat it as a judge coin flip until labelled.

Without these 8 tasks the comparison is:

| Batches | Quiet | browser-use | browser-use-pi |
| ------- | ----- | ----------- | -------------- |
| R3      | 10/22 | 16/22       | 16/22          |
| R4      | 16/21 | 13/21       | 13/21          |
| R5      | 9/15  | 8/15        | 10/15          |

Of the 22 recent Quiet failures, 9 are on these tasks.

## 4. What the competitors do that Quiet could adopt

Both competitors are a code REPL over raw CDP with a shared prompt (read from their
`model/*-request.json`; the packages are under `evals/arms/`).

1. **Act and look in one call.** "Every call is a full model turn: do not spend one on a lone js(),
   page_info(), list_tabs() or screenshot() peek." Their `screenshot()` returns a native image from
   inside the cell that acted. Quiet needs a second call for any screenshot (cause 2). Adopt this
   with fixes 2.1 and 2.2.
2. **The model chooses what each result contains.** They print filtered accessibility-tree slices,
   so their newest tool result averages about 560 tokens. Quiet's averages 5,700 tokens: 77% of
   its R5 `browser_run` calls set `includeObservation: true`, which returns the whole page (median
   30.6k characters), and `browser_manage open` does the same (median 28k). Adopt: make
   `includeObservation` return what changed, or the region around the acted element, with the full
   page only on request (`packages/browser-contract/src/presentation.ts`, `packages/browser/src/module`).
   That also leaves less for `collapseSupersededPages` to cut.
3. **A full selector language.** They query the DOM freely (`querySelectorAll`, `filter`,
   box-model clicks). Quiet's locator subset forbids `first/nth/filter/evaluate` and fails on
   ambiguity: 34 locator failures in 765 calls. Adopt the safe parts (fix 2.3), not raw evaluate.
4. **Pragmatic interpretation with a stated caveat**, as in the chess run above. Adopt in guidance
   (cause 4).
5. **Reaching into cross-origin iframes by target.** In Imgur's Picsart editor, browser-use attached
   to the iframe target and listed `document.images` alt texts to find a frog template. Quiet's
   observation already shows the iframe's tree; its gap there was the call count, not access.
6. **Do not adopt: solving CAPTCHAs** (browser-use on Bandcamp, R4c). Quiet's rule of reporting a
   bot check after at most two attempts is right. The harness should treat that page as blocked.

Where Quiet is ahead:

- It takes fewer calls on short tasks: the R5 median is 11.5 calls against 16 and 19.5. For
  example, `34ccd15a` took 4 calls against 11 and 7, `7abdceee` 5 against 16 and 22, and
  `c181f903` 8 against 16 and 19.
- It completes forms and calculators that the competitors stop short of: `7680a920` and
  `bc2ce7f2` in R4, and `6174e5dd` in R5, which only Quiet has passed.

## 5. Cost after round 5

The 20 R5 tasks with all three arms complete, priced at list (input $2, cached input $0.10, output
$10 per million tokens):

| Arm            | Total  | Mean/run | Median/run | Calls (median) | Input tokens/call | Cached share | Output tokens/call |
| -------------- | ------ | -------- | ---------- | -------------- | ----------------- | ------------ | ------------------ |
| Quiet          | $12.49 | $0.62    | $0.26      | 354 (11.5)     | 19,349            | 11%          | 80                 |
| browser-use    | $8.08  | $0.40    | $0.28      | 377 (16)       | 11,835            | 13%          | 79                 |
| browser-use-pi | $8.01  | $0.40    | $0.29      | 405 (19.5)     | 10,744            | 11%          | 62                 |

Where Quiet's money goes:

- **Input is 97% of it.** Uncached input is $12.13 of $12.49. Output costs the same as the
  competitors'. R4's worst-case charges for abandoned calls are gone from R5's run costs. R5b's one
  abandoned call (cause 6) is held only in the batch's spend total.
- **Each call carries 7.5-8.5k more input tokens than a competitor's.** A least-squares split of
  each request's billed input tokens by part of the request (353 Quiet requests, about 0.27 tokens
  per character of text; encrypted reasoning adds almost nothing) gives:

  | Per call (tokens)                           | Quiet   | browser-use | browser-use-pi |
  | ------------------------------------------- | ------- | ----------- | -------------- |
  | Instructions and tool schemas               | ~2,300  | ~1,700      | ~1,650         |
  | Earlier history (calls, outputs, reasoning) | ~10,500 | ~7,700      | ~8,000         |
  | Newest tool result                          | ~5,700  | ~560        | ~560           |
  | Screenshots                                 | ~800    | ~1,800      | ~500           |
  | Billed                                      | 19,400  | 11,800      | 10,700         |

  The newest result is the biggest single gap. It holds full-page observations from `browser_run`
  with `includeObservation: true` (median 30.6k characters), `browser_manage open` (28k) and
  `browser_observe` (median 41.6k without `search`). Even with `search` the median is 6.3k and the
  mean 41k, because one search can match much of a page. Earlier history is larger too: collapsed
  pages keep up to 4,000 characters (`KEPT_TEXT` in `page-history.ts`), and large code results are
  never collapsed, such as a 23k-character `allTextContents()` list in R5a `082-824eb7bb`.

- **Long runs dominate the mean.** Five R5 Quiet runs are 66% of its R5 spend: `59912927` $2.16,
  `6174e5dd` $1.98, `824eb7bb` $1.72, `7e6993f2` $1.32 and `a48e2f1e` $1.11. Request size grows
  with history, so cause 2's extra calls cost more than the median suggests. Round 5 did help:
  R4a `012-6174e5dd` sent 1.84M input tokens in 36 calls (51k per call), against 19k per call now.
- **Prompt cache: round 5's key did not help Quiet.** With one `prompt_cache_key` per run, Quiet's
  cached tokens are almost always exactly 2,048, its instructions prefix.
  - Only 9 of 353 R5 requests (3%) were cached beyond that, against 47 of 377 (12%) for
    browser-use and 52 of 405 (13%) for browser-use-pi.
  - When a competitor gets a deep hit, its cached count is close to the previous request's full
    length (for example, a 20,617-token request with 18,944 cached, right after a 19,090-token
    request). This backend appears to reuse a previous request whole, not its longest shared prefix.
  - Quiet's `collapseSupersededPages` rewrites the previous request's newest tool result on every
    turn, so the previous request is never a prefix. Contrary to `page-history.ts`'s comment, the
    part before the cut does not stay cached on this backend.
  - The cached share is still similar for all arms (11% against 11-13%), because deep hits are rare
    for everyone. Fixing this is worth a few percent. The real lever is the size of each result.

Estimate: a compact newest result (about 1.5k tokens instead of 5.7k) cuts about 4k tokens per
call (-20%). Fewer calls on long runs (cause 2) cuts more, because those runs carry the largest
histories. Together they should bring Quiet's mean cost per run to the competitors' $0.40 or
below, given its lower call count.

## Summary of estimated gains

| Fix                                                                                      | Files                                                                                                                          | Tasks turned (per batch of ~21 comparable tasks)   |
| ---------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------- |
| Screenshot from `browser_run`, act and look in one call, help with locator ambiguity     | `browser-contract/src/tools.ts`, `presentation.ts`, `evals/shared/tool-journey.ts`, `gemini.ts`, `browser/src/module/index.ts` | about +1 (`7e6993f2`), plus headroom on long tasks |
| Bring the result into view by ref before answering                                       | `gemini.ts`, scroll-into-view in `packages/browser/src`                                                                        | about +0.5 (`f05e87c5`)                            |
| Closest-equivalent end action, and completing quizzes                                    | `packages/browser/evals/shared/gemini.ts`                                                                                      | +0.3 to +0.5 (`a48e2f1e`), possibly `dcd26e66`     |
| Remove the 300 s abort in `runToolJourney`                                               | `packages/browser/evals/shared/tool-journey.ts`                                                                                | +0.3 to +0.5 (`6174e5dd`)                          |
| Compact `includeObservation` and `search` results                                        | `browser-contract/src/presentation.ts`, `packages/browser/src/module`                                                          | 0 directly; cost -20% or more                      |
| Harness: count CAPTCHA pages as blocked, measure judge agreement, compare on repetitions | `evals/src/online-mind2web/blocking.ts`, `judge-agreement.ts`, report                                                          | makes the comparison fair                          |

In total, about +2 to +3 of the 22 comparable tasks, from what this data shows. Judge variance
(cause 3) moves single batches by about as much, so measure the gains on R5's three-repetition
design.
