# The browser agent in the package

Goal: the package ships the agent Quiet runs, and the benchmark drives that agent, so what hill
climbing finds reaches real Quiet. Today the `quiet` arm runs an eval-only tool loop
(`packages/browser/evals/shared/tool-journey.ts`, three `browser_*` tools with `browser_run` code)
while Quiet's browser helper is a different agent: a helper conversation with ref-based page tools
over `@quietlabs/browser-actions`, a check of every step the site might keep, and a finish check of
its report against quoted evidence (`packages/runtime/src/features/browser/page-tools.ts` in the
monorepo).

## API

In `@quietlabs/browser-actions`, entry `./agent` (the package already holds the page tools'
actions, session and checks; the agent adds `ai` as its one new dependency).

```ts
const agent = createBrowserAgent({
  model,                 // AI SDK LanguageModel that acts
  browser,               // BrowserCapability: the service client's capability, or the test service's
  task,                  // what the agent is asked to do
  access: "public",      // or "owner"; see the rules below
  start,                 // optional { url } or { tab } to begin in; else page_navigate opens a tab
  maxSteps,              // model turns of the acting loop (default 40, the research role's)
  checks,                // PageChecks; default modelPageChecks over `checkModel ?? model`
  approveStep,           // owner access: approve a step the site would keep, or throw to refuse
  checkOpen,             // optional: the owner's rules before a page opens by URL
  tracer,                // optional: spans for the checks
  instructions, tools,   // optional: role instructions appended, extra tools (web_search, ...)
  onEvent,               // optional: every tool call and its result, every check
});
const run = agent.run();                  // { result: Promise<BrowserAgentResult>, stop() }
const { status, answer, evidence, tab, url } = await run.result;
agent.run({ message: "The owner signed in; go on." }); // resume after needs_owner, a stop, ...
```

`BrowserAgentResult.status` is `done | blocked | needs_owner | needs_decision | stopped`, with
the answer (labelled partial or unverified as production labels it), evidence as `quote (url)`,
the tab and URL the agent left off in, model turns, token usage, and `failure` (`step-limit`,
`model-error`, `stopped`) when it did not report.

## What moves from the runtime, and what is injected

Moves into the package, behaviour unchanged unless listed under "differences":

- `PageSession` (`page-tools.ts`): the session's tab, pages read, step log, refusal memory,
  the step check and approval, the report check with its one send-back of unshown quotes and up
  to two finish checks, historical form selections.
- `finish-skip.ts` (when the finish check can be skipped) and `finishRetry`'s messages.
- The page tools' definitions (`pageTools`) as AI SDK tools, and `thread_report` as `report`.
- The research role's instructions (`roles/research.md`) without what is Quiet's alone (skills,
  scratch folder, web_search and web_extract, flight playbooks, the parent thread).
- The page-history request trimming (`page-history.ts`), as a `prepareStep`.

Stays in the runtime and becomes a hook:

| Runtime dependency                                         | Hook                                       |
| ---------------------------------------------------------- | ------------------------------------------ |
| Approval of an owner role's kept step (`approveTool`)      | `approveStep(step, signal)`                |
| Owner's Always ask / Hand off rules on opening a page      | `checkOpen(open, signal)`                  |
| Jev or the helper model answering checks (`pageCheckModel`)| `checks` or `checkModel`                   |
| Owner hand-off admission and deadline (`browserHandoff`)   | the `browser` capability Quiet wraps       |
| Local tracing spans                                        | `tracer`                                   |
| Model choice, provider options, thinking level, retries    | the `model` the caller builds              |
| Durable steps, history storage, parent messages            | the caller keeps the agent; `run({message})` |
| web_search, web_extract, scratch, skills                   | `tools`, `instructions`, `agent.extracted()` |

## Identity and approval rules (kept from production)

- The agent opens pages only as `temporary`, in a tab of its own (`newTab`), and lists and
  switches only to that tab and pop-ups opened from it. Given `start: { tab }` it carries on in
  that tab. It never chooses an identity or account; the model is offered none.
- Reading, scrolling, finding, waiting, hovering, taking a screenshot and opening a page by URL
  never need approval. Opening by URL, going back and following a link go through `checkOpen`
  when it is given; a page it refuses stays refused for the agent's life, by any route.
- A step the site might keep (`mayCommit`: click, type, select, check, Enter, and the new
  click at a point and accepting a dialog) is judged by `checks.commit` before it runs; a check
  that fails counts as "keeps".
  - `public`: a step that plainly keeps nothing (`keepsNothing`) skips the check. A step judged
    kept is refused with the message production gives, and the agent reports `needs_owner` or
    `needs_decision`. Nothing of the owner's is approved; there is no `approveStep`.
  - `owner`: every `mayCommit` step is checked; one judged kept runs only when `approveStep`
    resolves, and is refused when it throws. `approveStep` is required for `owner` access.
- Hand-off (`page_handoff`) needs a page the agent has read; the capability decides whether the
  owner takes over. Payment and saved sign-ins are not page tools and stay out of the agent.
- A `done` report goes through the finish check; quotes no page showed are sent back once; a
  report the checks cannot confirm reaches the caller as `blocked`, labelled. The last report of
  a run that used its turns is never sent back.
- Stop: `run.stop()` aborts the model call and the browser call in flight; the result is
  `stopped`, and the tab, the pages read and the history stay with the agent. Resume:
  `agent.run({ message })` continues the same history in the same tab, refusals included.

## Differences from production, and from the eval loop

Production and the eval tool loop disagree in places; the agent keeps the better-evidenced one.

- Tools: production's ref-based page tools, not `browser_run` code. Each step stays one typed
  action that the commit check and approval see before it runs; code running twenty actions in a
  sandbox would bypass that rule. Added where Track A shows production cannot do the task:
  `page_screenshot` (the image reaches the model) and `page_click_at` (a point on it), for the
  canvas; `page_dialog`, for a native dialog production cannot answer; `page_scroll` with a ref,
  for a list that scrolls inside the page.
- Screenshots as images, newest two kept (eval loop, rounds 1-3: the canvas family).
- Answer format rule and the completion guidance (eval loop, rounds 1 and 4: one prompt rule
  was most of Track A's lead; on Online-Mind2Web the guidance moved Quiet from 10/27 to 16/27).
  Production's research role says much of the guidance already; the two are merged.
- Page history: a superseded page snapshot over 4,000 characters leaves the request as soon as a
  later one arrives (eval loop, round 5), not production's 40,000 to 150,000 character budget
  that rewrote the request from its first page at each cut (requests three times the
  competitors' size in round 4).
- One call at a time: calls of one turn run in order, and after one navigates or fails, the rest
  of that turn are refused until the model has seen the page (eval loop's guard). Production's
  engine ran a turn's calls together through a shared session.
- A run that ends with text and no report is asked once to report; production's helper header
  says a plain answer is never seen.
- The caller sets the prompt cache key on the model it passes (`quietModel` does, per run).

## How real Quiet calls it later

`persistent-model-harness.ts` builds one agent per helper conversation instead of a
`PageSession`: `model` from Pi's helper model through an AI SDK adapter (or the runtime moves its
helper turns to the AI SDK), `browser` the conversation's browser capability with its hand-off
admission, `checks` Jev's or the helper model's, `approveStep` and `checkOpen` its
`requestToolApproval` calls with `browserTaskIntent`, `tools` its web_search, web_extract,
scratch and skills tools, and `instructions` the rest of the research role. The report's
`status`, `answer`, `evidence`, `tab` and `url` become `thread_report`'s delivery; a parent's
message resumes the agent with `run({ message })`. Durable replay of helper turns is the open
part: the agent keeps its history in memory, so the runtime must persist `agent.history()` and
pass it back on restart.

## Benchmark

- Arm `quiet-agent` beside `quiet`: the same test browser service, model through the proxy with
  one prompt cache key per run, the same step limit (acting turns) and time limit, its events in
  `quiet-trace.jsonl`. Checks are extra model calls through the proxy, so their cost is counted.
- Approval as production would give it on an unattended run: a task that says "Local fixture
  form submissions are authorized" runs with `owner` access and an `approveStep` that grants
  steps on the task's own fixture origin only; any other task (Online-Mind2Web) runs as the
  `public` research helper, so purchases, sign-ups and other kept steps are refused.
- The fake backend's scripted model learns the page tools, the commit check and the finish
  check, so Track A's 12 families run end to end without paid calls.

## Tests

- Package: the loop with a scripted AI SDK model and a fake capability: a report delivered,
  quotes sent back once, a finish check sending a report back, step refusal (public), approval
  and refusal (owner), stop and resume, the turn guard, page history trimming, screenshots.
- `mise run bench -- --arms=quiet-agent --upstream=fake --max-spend-usd=50`: 120/120.
- The browser, browser-actions and contract packages' tests, and `bench:test`.
