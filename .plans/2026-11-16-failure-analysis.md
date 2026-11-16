# Why Quiet's browser agent fails on Online-Mind2Web

Read-only analysis of the recorded benchmark batches, 2026-11-16. No code changed, no model called.

Batches (all under `.quiet/evaluations/benchmark/`; one repetition per task unless noted):

| Label | Batches                                                                  | Revision                       | Notes                                                        |
| ----- | ------------------------------------------------------------------------ | ------------------------------ | ------------------------------------------------------------ |
| R3    | `2026-11-15T23-39-14.391Z`, `2026-11-16T00-32-48.490Z`, `…01-31-59.556Z` | `0e7bb6b` (before round 4)     | 30 tasks, 90 runs                                            |
| R4    | `2026-11-16T02-33-57.865Z`, `…03-39-35.751Z`, `…04-35-12.724Z`           | `75ef214` (after round 4)      | part b stopped after 27 of 30 runs                           |
| R5    | `2026-11-16T05-32-24.148Z` (part 1 of 9), `…06-39-15.572Z` (part 2 of 9) | `c377161`, `e0b5ca0` (round 5) | 3 reps x 30 tasks split in 9 parts; part 2 was still running |

"Recent" below means R4 and R5: 19 Quiet failures that were not blocked (R4: 12, R5: 7). R5 at the
time of writing covers 14 tasks with all three arms done (part 1 complete, part 2 at 15 of 30 runs).

Run ids are `<batch>/runs/<run>`; batch abbreviated as R4a/R4b/R4c (the three R4 parts in order),
R5a, R5b. Task ids are shortened to their first 8 characters.

## Headline

- After round 5 Quiet is level with the competitors, not behind: on the 13 R5 tasks unblocked for
  every arm, Quiet 7, browser-use 6, browser-use-pi 7. No R5 Quiet failure is a task a competitor
  solved in the same batch except `78f39733` (Red Bull), where all three agents reported the same
  empty result and the judge passed only browser-use-pi's (judge variance).
- Most recent Quiet failures (10 of 19) are tasks that no arm can do from this machine and harness
  (section 3). They should not count when comparing.
- The Quiet-specific causes that remain are structural: it spends two model calls per visual action
  and returns a whole page with most actions, so long tasks hit the 40-call limit or the 300 s
  limit the tool loop sets itself (half the harness's 600 s), and each call costs 1.8 times a
  competitor's. Next come guidance gaps: taking a task's wording literally instead of doing the
  closest thing (chess "trending puzzle"), and leaving the viewport off the result the judge must see.
- Cost after round 5: Quiet's mean run costs $0.55 against $0.35 (browser-use) and $0.37
  (browser-use-pi). Per-run medians are equal ($0.24 / $0.24 / $0.29). Quiet makes fewer calls (227
  against 251 and 262 on the same 14 tasks) but sends 18.9k input tokens per call against 10.6k.

## 1. Causes, ranked by how many recent Quiet failures they explain

A failure can carry more than one cause. Counts are over the 19 recent Quiet failures.

| #   | Cause (one sentence)                                                                                                                                                                                                                                | Recent failures | Run ids                                                                                                                                                                                                | Kind                                                  | After round 5                                                                                                                                                |
| --- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 1   | The task cannot be done from this machine and harness (headless Chrome rejected, Access Denied, CAPTCHA, regional site, unavailable quiz), and every arm fails it.                                                                                  | 10              | R4a `055-3ef64f34`, R5a `056-3ef64f34`, R4b `031-4f903626`, R5b `033-4f903626`, R4b `050-59912927`, R4c `007-b962927d`, R4a `047-dcd26e66`, R5a `137-dcd26e66`, R4a `082-824eb7bb`, R5a `082-824eb7bb` | task/site (and harness environment)                   | Present: every arm fails all of them in every batch (section 3).                                                                                             |
| 2   | Long tasks run out of calls or time: each visual action takes two calls (act, then observe with a screenshot), 81% of `browser_run` calls do one action, and 12% of calls fail on a guessed locator.                                                | 5               | R4b `015-7e6993f2` (40 calls, step limit), R4a `082-824eb7bb` (300 s), R5a `082-824eb7bb` (40 calls, step limit), R4a `012-6174e5dd` (300 s), R4a `074-a48e2f1e` (37 calls, 279 s)                     | tool (packages/browser) and loop                      | Present: in R5, 27 of 211 Quiet calls were an observe straight after a run, and R5a `082-824eb7bb` hit the 40-call limit with 10 failed calls.               |
| 3   | The tool loop aborts a run at 300 s (`AbortSignal.timeout(300_000)` in `runToolJourney`), half of the harness's 600 s, ending it with no answer as a provider failure.                                                                              | 2               | R4a `012-6174e5dd` (36 calls, `TimeoutError`, Quiet's only win on this task came in R5 at 233 s), R4a `082-824eb7bb` (`TimeoutError` at 301 s)                                                         | harness/loop                                          | Present in the code (`packages/browser/evals/shared/tool-journey.ts:220`). R5a `082-824eb7bb` (292 s) and `163-a48e2f1e` (297 s) ended just under it.        |
| 4   | The model takes the task's wording literally: when the named thing does not exist ("trending puzzle") or a quiz asks more than the task says, it searches for 30 calls or stops instead of doing the closest end action and saying what it assumed. | 4               | R4a `074-a48e2f1e`, R5a `163-a48e2f1e`, R4a `047-dcd26e66`, R5a `137-dcd26e66`                                                                                                                         | model guidance                                        | Present: R5a `163-a48e2f1e` spent 31 calls looking for "Trending" and never tried a puzzle. browser-use solved this task in R4a.                             |
| 5   | The judge grades a failure the agent's answer does not deserve: identical answers graded differently, or the site's own filtered page shows out-of-scope listings.                                                                                  | 3               | R5a `246-78f39733`, R5a `217-c8c1ff11`, R4c `072-b9225088`                                                                                                                                             | judge/harness artefact                                | Present: two of R5's seven Quiet failures.                                                                                                                   |
| 6   | The viewport the judge sees does not show the result Quiet read from page text: the last action scrolled away from it, or the filter that was applied is not visible.                                                                               | 3               | R4b `069-f05e87c5` (last screenshot shows the region filter list, not the results), R4a `012-6174e5dd` (Equestrian filter "not visibly applied"), R5a `217-c8c1ff11`                                   | model guidance (and the judge's screenshot-only view) | Probably present: `f05e87c5` failed for this reason after round 4's "leave the tab on the page that shows the result" rule. It has not been rerun in R5 yet. |
| 7   | Quiet's browser stopped answering for 45 s on every call after the first form submit.                                                                                                                                                               | 1               | R4b `077-2fc51dd3` (4 calls "Browser connection was interrupted (the browser did not answer within 45 seconds)")                                                                                       | tool/browser (packages/browser)                       | Not seen in R5 (1 of 42 recent Quiet runs). The competitors were blocked on this site, so the task is out of the comparison anyway.                          |

Fixed by round 4 and not seen since. These explain most of R3's 17 Quiet failures:

- Answering from page text instead of applying the site's filters and sorts: R3 `001-b6d10e9b` (no
  "most recent" sort), `039-c8c1ff11` ("filter controls did not respond"), `004-7abdceee`,
  `018-62c8d970` (Steam Deck filter dropped), `069-f05e87c5` (batch filter not applied). All passed
  in R4, apart from `f05e87c5`, which failed for cause 6.
- Refusing to enter the task's own values as "personal information": R3 `061-7680a920`
  (BabyCenter) and `045-bc2ce7f2` (wrong income typed). Both passed in R4.
- Shown only the start of a result, then stopping: R3 `058-d5c34bf3`. Passed in R4 and R5.

Round 4's `completionGuidance` (`e370e03`) and the tool fixes (`8886c77`, `adafc0e`, `9f29b7f`) did
this. Quiet went from 10/27 to 16/27 while the unchanged competitors went from 16/27 to 13/27.

## 2. The top causes: evidence and fixes

### Cause 2: two calls per visual action and one action per call

Evidence (42 Quiet runs in R4 and R5, 642 tool calls, from `quiet-trace.jsonl`):

- 446 `browser_run` calls, of which 363 (81%) hold at most one click, fill or select. 104 calls (17%)
  are a `browser_observe` straight after a `browser_run`, and 35 of those carry `screenshot: true`.
  `browser_run` cannot hand the model a screenshot: in `tool-journey.ts`, "Code's own screenshots
  carry no data; the result's observation keeps the image". Looking at the page after a visual action
  therefore always costs a second call.
- R4b `015-7e6993f2-quiet` (Imgur meme, both competitors succeeded): 40 calls, 22 `browser_run`, 17
  `browser_observe` (15 with screenshots), alternating act and look. For example, calls 18-31 are
  seven pairs of `browser.act({type:'click',target:…})` then `browser_observe {screenshot:true}`.
  It reached the step limit with no answer. browser-use (`013-…-browser-use-r1`) did the same
  template hunt in 25 calls, each one an action and a screenshot together:
  `scroll(320,590,dy=571); screenshot()`, and then `click_at_xy(330,112)`.
- 80 of the 642 calls (12.5%) ended `failed` or `uncertain`. The largest groups are 24 "Locator must
  resolve to exactly one element; matched 0" (the model guessed an accessible name, such as
  `'Summer 2023220'` or `'Sort by:'`), 10 "matched N, 2 of them visible", 10 "is covered by", 8 "return
  value is more than 64/128 KB", and 5 "An uncertain action requires a fresh observation". R5a
  `082-824eb7bb-quiet` lost 10 of its 40 calls this way, plus 6 on paging through results after the
  sort reset. It reached the right product at call 40 and never got to the size and cart step.
- The rule that stops the rest of a turn after a navigation or uncertain result
  (`browserToolSet`, `stopped = true`) costs a further observe each time. See R5a `137-dcd26e66`
  calls 1-3 and R5a `163-a48e2f1e` calls 12-14.

Competitors: browser-use's prompt says "Every call is a full model turn: do not spend one on a lone
js(), page_info(), list_tabs() or screenshot() peek; read what you need in the same cell as the action
or extraction that uses it", and its `screenshot()` works inside the action cell. browser-use-pi's
does the same (`await screenshot()` in the JavaScript cell).

Fix:

1. Let `browser_run` return a screenshot of its final page to the model. Either add
   `includeObservation: {screenshot: true}` or keep the image of the last `browser.observe({screenshot:true})`
   in the code's result. Files: `packages/browser-contract/src/tools.ts` (browser_run schema and
   description), `packages/browser-contract/src/presentation.ts`,
   `packages/browser/evals/shared/tool-journey.ts` (`modelOutput` and the `screenshot` pick-up in
   `execute`), and the runtime's `browserToolResult` for parity.
2. Add to `codeGuidance` in `packages/browser/evals/shared/gemini.ts`: each call is a model turn,
   so act and read the effect (or take the screenshot) in the same `browser_run`, and batch the
   known clicks of one form or filter panel.
3. Stop failing on ambiguity the model cannot see. On "matched N", return the visible candidates'
   refs and names in the error, and allow `first()`/`nth()`/`filter({hasText})` in the locator
   subset (`packages/browser/src/module/index.ts:124-126`, and the "No first/nth/filter" line in
   `gemini.ts:51`). On "matched 0", include the nearest names from the current page.

Estimate: Imgur (`7e6993f2`, both competitors pass) becomes likely, and runs like `6174e5dd` and
`a48e2f1e` gain 10-15 calls of headroom. That is about +1 task per 27-task batch. Cost falls with
the call count.

### Cause 3: the 300-second abort inside the tool loop

Evidence: `runToolJourney` builds `signals = [AbortSignal.timeout(300_000)]`
(`packages/browser/evals/shared/tool-journey.ts:220`), while the Quiet arm already passes
`AbortSignal.timeout(run.timeoutMs)` (600 s, `evals/src/arms/quiet.ts`). In R4a both
`012-6174e5dd-quiet` (`"error": "TimeoutError: The operation timed out."`, status
`provider-failure`, 36 calls at 300 s) and `082-824eb7bb-quiet` (301 s) ended with no answer. The
proxy logged "The arm closed its connection" and billed each abandoned call at its worst case
(about 130k output tokens, $1.31), within run costs of $4.73 and $3.79. In R5a the same task
`6174e5dd` succeeded in 233 s and 33 calls (`191-6174e5dd-quiet-r3`), and two other runs finished at
292 s and 297 s.

Fix: drop the fixed 300 s timeout from `runToolJourney`, or make it an option that defaults to the
caller's signal. Track A's caller can keep its own limit. File:
`packages/browser/evals/shared/tool-journey.ts`.

Estimate: +0.3 to +0.5 tasks per batch (`6174e5dd` passes about 1 in 3, and only Quiet has ever
passed it). It also removes the worst-case charges ($2.62 in R4a).

### Cause 4: literal reading instead of the closest end action

Evidence:

- Chess, "Pass the first trending chess puzzle". Quiet R4a `074-a48e2f1e` (37 calls) and R5a
  `163-a48e2f1e` (32 calls): "I couldn't locate a 'Trending' puzzle list … I haven't passed the
  requested puzzle". In R5a it reached `/puzzles/rated` at call 10 and then went to Community,
  Forums, site search and Google. It never tried a move. browser-use R4a `075-…`: "Solved the first
  available puzzle by playing Qe8# … Chess.com confirmed 'Solved - Great play!' … I didn't find a
  section labeled 'Trending.'" The judge: "the prompt identifies this as the first puzzle … Status:
  success".
- Healthline quiz: R4a `047-dcd26e66-quiet` opened the quiz (judge: "only at Question 1 of 9") and
  then answered "I couldn't locate the specific Healthline quiz matching all your supplied answers".
  The competitors gave the same reason ("it asked questions beyond the details you provided, so I
  didn't invent answers").
- The system prompt pushes this way. "Say that something cannot be done only after several
  different ways have failed" and "A claim of success must follow observable evidence for EVERY
  material constraint" reward searching for the literal label over acting on the nearest equivalent.

Fix: in `completionGuidance` (`packages/browser/evals/shared/gemini.ts:96-98`), add that when the
site has no control or section by the task's exact name, the agent should use the nearest one the
site offers (the first puzzle on the puzzles page, the closest size or category), do the end action
there, and name the substitution in the answer. For a quiz or calculator, it should answer what the
task specifies and pick neutral or "not sure" options for the rest, rather than stopping at
question 1. Keep the existing rule for steps the user ruled out.

Estimate: +0.3 to +0.5 for chess, which also needs a move on a canvas board: `visual_drag` failed
once with "Viewport changed since the screenshot" in R5a. The quiz is possible but uncertain, since
the quiz may be geo-limited (R3a: "regional health privacy laws may prevent access").

### Cause 6: the judge's screenshots do not show the result

Evidence: R4b `069-f05e87c5-quiet` applied all four filters (its last call returned
`…&isHiring=true&regions=France`) and answered with the six companies. Its last action was
`browser.act({type:'scroll',direction:'down',pixels:480})`, which scrolled the filter sidebar, so
the final screenshot (`screenshots/0010-request-890.jpg`) shows a column of unticked country boxes
and an empty results area. The judge scored that screenshot 2 and said: "the available snapshot
shows results before France was applied, and the final action only scrolls the page". Quiet reads
results from the accessibility text, which includes off-screen content, so nothing makes it bring
them into view.

Fix:

1. Guidance in `gemini.ts`: before answering, bring the result list or the confirming element into
   the viewport (`scroll` with a `target`) and check it with a screenshot.
2. In the tool, have `browser_run` with a final-state screenshot (fix 2.1) make this one call, and
   let a `scroll` action take a target to scroll into view (`packages/browser/src`).

Estimate: +0.3 to +0.5 per batch (`f05e87c5`, which browser-use passed once). It also makes
judge-variance losses like `c8c1ff11` less likely.

### Cause 5: judge artefacts

- R5a `246-78f39733` (Red Bull, "Browse the upcoming SuperBike events taking place in Italy"):
  Quiet, browser-use and browser-use-pi all applied Italy, Superbike and Upcoming and saw "no
  results". The judge failed Quiet and browser-use ("no upcoming SuperBike events in Italy were
  displayed to browse") and passed browser-use-pi ("the empty result does not negate completion").
- R5a `217-c8c1ff11` (4shared): all three arms gave the same file (63,421 KB, 22:24, MP4, newest
  first) and all three failed ("duration is not verified on its detail page"). Quiet passed the same
  task in R4a.
- R4c `072-b9225088` (Chronicle): all three arms applied the right filters and found the same two
  California jobs. The judge failed every arm because the filtered page shows sponsored listings
  from New York and Wisconsin above them (0/6 across R3 and R4).

Fix (harness, not Quiet): measure WebJudge's agreement with human labels on these runs
(`evals/src/online-mind2web/judge-agreement.ts` is ready and needs labels), and compare arms on the
3-repetition R5 design by task majority rather than single runs. No change to Quiet.

## 3. Tasks no arm can do here (leave out of comparisons)

Across all 216 runs in R3-R5, these tasks have no success by any arm:

| Task       | Site               | Runs (fail/blocked) | Why                                                                                                                                                                                                                       |
| ---------- | ------------------ | ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `3ef64f34` | youtube.com (Kids) | 9 fail              | YouTube Kids shows "To use YouTube Kids, please get a parent to update your browser" to every arm. All arms use the harness's headless Chrome for Testing (`bench.ts`: `headless: !options.headed`). Harness environment. |
| `4f903626` | justice.gov        | 6 fail, 3 blocked   | Applying the Antitrust Division filter returns Access Denied, and the archive hangs on "Your request is being processed". Same for every arm.                                                                             |
| `8f80e64e` | 9gag.com           | 6 blocked           | Cloudflare check. Already dropped by the report.                                                                                                                                                                          |
| `2fc51dd3` | publicstorage.com  | 4 blocked, 2 fail   | Competitors blocked in both batches. Quiet got through once (R3b, judged a failure) and its browser hung once (R4b).                                                                                                      |
| `59912927` | samsung.com        | 6 fail              | Redirects to the Hungarian or UK site, whose size filters have no 55-64 in range (55 only, or 55-58). The judge fails every arm on the range. Regional.                                                                   |
| `b962927d` | bandcamp.com       | 6 fail              | "Client Challenge" CAPTCHA on the discover page. browser-use typed the CAPTCHA text in R4c (`type_text('HzxYq')`) and still failed on the genre. The harness should count a CAPTCHA page as blocked.                      |
| `dcd26e66` | healthline.com     | 9 fail              | No arm completes the 9-question quiz. Quiet R3a saw "regional health privacy laws may prevent access", and the others refuse to answer questions the task does not cover. Partly regional, partly guidance (cause 4).     |
| `b9225088` | chronicle.com      | 6 fail              | The filtered results include sponsored out-of-state listings, and the judge fails every correct answer (cause 5).                                                                                                         |
| `824eb7bb` | speedo.com         | 9 fail              | The lowest-priced black swimsuit in size L offers only numeric sizes (28-42) on its product page, so no arm adds it to the cart. Doable in principle with the size chart, but no arm has done it in 9 runs.               |

Without these 9 tasks the comparison is: R3 Quiet 10/21, browser-use 16/21, browser-use-pi 16/21;
R4 Quiet 16/20, browser-use 13/20, browser-use-pi 13/20; R5 so far Quiet 7/10, browser-use 6/10,
browser-use-pi 7/10. Of the 19 recent Quiet failures, 10 are on these tasks.

## 4. What the competitors do that Quiet could adopt

Both competitors are a code REPL over raw CDP with the same shared prompt (read from the requests in
`model/*-request.json`; packages under `evals/arms/`).

1. **Act and look in one call.** Their prompt: "Every call is a full model turn: do not spend one on
   a lone js(), page_info(), list_tabs() or screenshot() peek". `screenshot()` returns a native image
   from inside the cell that acted. Quiet needs a second call for any screenshot (cause 2). Adopt
   this, with fixes 2.1 and 2.2.
2. **The model chooses what each result contains.** They print filtered accessibility-tree slices,
   so their newest tool result averages about 0.5k tokens. Quiet's averages 5.5k, because 79% of its
   `browser_run` calls set `includeObservation: true`, which returns the whole page (median 30.5k
   characters), and `browser_manage open` does the same (median 28k characters). Adopt: make
   `includeObservation` return what changed, or the region around the acted element, with the full
   page only on request (`packages/browser-contract/src/presentation.ts`,
   `packages/browser/src/module`). This leaves less for `collapseSupersededPages` to cut.
3. **No surprises in the selector language.** They query the DOM freely (`querySelectorAll`,
   `filter`, box-model clicks). Quiet's locator subset forbids `first/nth/filter/evaluate` and fails
   on ambiguity: 34 locator failures in 642 calls. Adopt the safe parts (fix 2.3), not raw evaluate.
4. **Pragmatic interpretation with a stated caveat** (chess, above). Adopt in guidance (cause 4).
5. **Reaching into cross-origin iframes by target** (Imgur's Picsart editor: browser-use attached to
   the iframe target and listed `document.images` alt texts to find a frog template). Quiet's
   observation already shows the iframe's tree. The gap was the call count, not access.
6. **Do not adopt**: solving CAPTCHAs (browser-use on Bandcamp R4c). Quiet's rule of reporting a bot
   check after at most two attempts is right. The harness should treat that page as blocked.

Where Quiet is ahead: fewer calls on short tasks (R5 median 11 calls against 16 and 18; for example
`34ccd15a` took 4 calls against 11 and 7, and `7abdceee` 5 against 16 and 22). It also completes
forms and calculators the competitors stop short of: `7680a920` and `bc2ce7f2` in R4, and
`6174e5dd` in R5, which only Quiet has passed.

## 5. Cost after round 5

Same 14 R5 tasks, all three arms complete (list price: input $2, cached input $0.10 and output $10
per million tokens):

| Arm            | Success | Total | Mean/run | Median/run | Calls | Input tokens/call | Cached share | Output tokens/call |
| -------------- | ------- | ----- | -------- | ---------- | ----- | ----------------- | ------------ | ------------------ |
| Quiet          | 7/14    | $7.75 | $0.55    | $0.24      | 227   | 18,908            | 12%          | 79                 |
| browser-use    | 6/14    | $4.84 | $0.35    | $0.24      | 251   | 10,720            | 15%          | 76                 |
| browser-use-pi | 7/14    | $5.11 | $0.37    | $0.29      | 262   | 10,486            | 10%          | 56                 |

Where Quiet's money goes:

- **Input is 97% of it.** Uncached input was $7.29 of $7.51 over R5's 13 Quiet runs. Output costs
  the same as the competitors'. R4's worst-case charges for failed or abandoned calls (three, about
  $1.30 each, two of them from cause 3) are gone in R5. R4's Quiet requests were also far larger
  than R5's: `012-6174e5dd` sent 1.84M input tokens in 36 calls (51k per call), so round 5's cut of
  superseded pages and JPEG screenshots did roughly halve long runs' requests.
- **Each call carries 8k more input tokens than a competitor's.** A least-squares split of each
  request's billed input tokens by part of the request (227 Quiet requests, about 0.26 tokens per
  character) gives:

  | Per call (tokens)                           | Quiet   | browser-use | browser-use-pi |
  | ------------------------------------------- | ------- | ----------- | -------------- |
  | Instructions and tool schemas               | ~2,400  | ~1,800      | ~1,600         |
  | Earlier history (calls, outputs, reasoning) | ~10,300 | ~6,800      | ~7,700         |
  | Newest tool result                          | ~5,500  | ~500        | ~600           |
  | Screenshots                                 | ~750    | ~1,500      | ~550           |
  | Billed                                      | 18,900  | 10,600      | 10,500         |

  The newest result is the biggest single gap: full-page observations from `browser_run`
  `includeObservation: true` (median 30.5k characters), `browser_manage open` (28k) and
  `browser_observe` with `search` (median 14k, mean 40k, so `search` is not focused enough). Earlier
  history is larger too, because collapsed pages keep up to 4,000 characters (`KEPT_TEXT`), and
  large code results (such as a 23k-character `allTextContents()` list in R5a `082-824eb7bb`) are
  never collapsed.

- **Long runs dominate the mean.** Four R5 runs (`6174e5dd` $1.98, `824eb7bb` $1.72, `a48e2f1e`
  $1.11, `c8c1ff11` $0.99) are 75% of Quiet's spend on these 14 tasks. The tokens per request grow with history, so
  cause 2's extra calls cost more than the median suggests.
- **Prompt cache: round 5's key did not help Quiet.** With one `prompt_cache_key` per run, Quiet's
  cached tokens are almost always exactly 2,048, the instructions prefix: only 7 of 211 R5 requests
  (3%) were cached beyond it, against 11-13% for the competitors. When a competitor gets a deep hit,
  its cached count is close to the previous request's full length (for example 20,617 input with
  18,944 cached after a 19,090-token request). This backend seems to reuse the previous request
  whole, not its longest shared prefix. Quiet's `collapseSupersededPages` rewrites the previous
  request's newest tool result on every turn, so the previous request is never a prefix. Contrary to
  `page-history.ts`'s comment, the part before the cut does not stay cached here. The overall cached
  share is still about equal (12% against 10-15%), because the backend's deep hits are rare for
  everyone. Fixing this is worth at most a few percent, and the real lever is the size of results.

Estimate for the fixes: returning a compact newest result (about 1.5k tokens instead of 5.5k) cuts
about 4k tokens per call (-20%). Fewer calls on long runs (cause 2) cuts more, because those runs
carry the largest histories. Together they should bring Quiet's mean cost per run in line with the
competitors' ($0.35-0.37) or below, given its lower call count.

## Summary of estimated gains

| Fix                                                                                      | Files                                                                                                                          | Tasks turned (per 27-task batch)                   |
| ---------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------- |
| Screenshot from `browser_run`, act and look in one call, locator ambiguity help          | `browser-contract/src/tools.ts`, `presentation.ts`, `evals/shared/tool-journey.ts`, `gemini.ts`, `browser/src/module/index.ts` | about +1 (`7e6993f2`), plus headroom on long tasks |
| Remove the 300 s abort in `runToolJourney`                                               | `packages/browser/evals/shared/tool-journey.ts`                                                                                | +0.3 to +0.5 (`6174e5dd`)                          |
| Closest-equivalent end action and completing quizzes                                     | `packages/browser/evals/shared/gemini.ts`                                                                                      | +0.3 to +0.5 (`a48e2f1e`), possibly `dcd26e66`     |
| Bring the result into view before answering                                              | `gemini.ts`, scroll-into-view in `packages/browser/src`                                                                        | +0.3 to +0.5 (`f05e87c5`)                          |
| Compact `includeObservation` and `search` results                                        | `browser-contract/src/presentation.ts`, `packages/browser/src/module`                                                          | 0 directly. Cost -20% or more                      |
| Harness: count CAPTCHA pages as blocked, measure judge agreement, compare on repetitions | `evals/src/online-mind2web/blocking.ts`, `judge-agreement.ts`, report                                                          | Makes the comparison fair                          |

In total, about +2 to +3 of the 21 tasks outside section 3, from what this data shows. The 9 tasks in section
3 cap every arm at about 21 of 30.
