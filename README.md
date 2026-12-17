# Quiet Browser Use

A browser agent package, in the spirit of browser-use, and the benchmark that measures it. Quiet
uses it and adds its own hosts and integrations (its sandboxed Chromium, its vault and wallet,
its OpenTelemetry tracing) through the interfaces the package exports.

It started as a copy of Quiet's browser packages, taken from the Quiet monorepo at the revision in
`.source-revision`, and was then cut down to what is not Quiet's own.

| Directory                   | What it is                                                                                                                         |
| --------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `packages/browser`          | The browser service: `startBrowser`, the launchers, and the seams a host plugs into. See its [README](packages/browser/README.md). |
| `packages/browser-contract` | The model tools, the result types and the HTTP client (`BrowserServiceClient`).                                                    |
| `packages/browser-actions`  | The agent on top: page tools, the step and finish checks, and `createBrowserAgent`.                                                |
| `packages/browser-sandbox`  | The bounded QuickJS runtime shared by the browser service and the agent.                                                           |
| `evals`                     | The benchmark. See [`evals/README.md`](evals/README.md).                                                                           |

## Choosing an agent interface

`createBrowserAgent` and `browserToolkit` accept an optional `toolMode`. By default the model
gets structured `page_run` programs and `report`. Programs can combine up to 12 operations
and branch on the observed page using `ifShown`. Consecutive unconditional form edits and a
following click can share one observation when the browser's action checks allow it.
Use `batch: false` for intermediate observations or `toolMode: "mixed"` to restore individual
tools and the short program syntax. Explicit `toolMode: "json"` leaves automatic batching off
unless `batchForms` is enabled. Here is a search and lookup in one call.

```json
{
  "steps": [
    { "op": "fill", "target": "Search", "text": "Oslo", "submit": true },
    { "op": "find", "text": ["Price", "Duration"] }
  ]
}
```

With `toolMode: "javascript"`, the equivalent arguments are

```json
{ "code": "await page.fill('Search','Oslo',true); return await page.find(['Price','Duration'])" }
```

Use a single operation to inspect a result before choosing the next step. Each call accepts up
to 12 operations. The JavaScript runs in a fresh QuickJS context with a checked page API and
no DOM or network access. All modes use the same action and report checks as the mixed agent.

With `toolMode: "workflow"`, the JavaScript sandbox also offers these helpers.

| Call                                        | Behavior                                                                                               |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| `await page.search("Oslo")`                 | Fill the unique search field and press Enter. Supply a second argument to specify a field name or ref. |
| `await page.choose("Sort", "Newest")`       | Select a native option or open a menu and click the named choice.                                      |
| `await page.form({City: "Oslo"}, "Search")` | Fill text fields and optionally click a final button.                                                  |
| `await page.filters({Direct: true})`        | Set checkboxes to their requested states.                                                              |
| `return await page.table(8)`                | Read up to eight accessible rows including headers, with evidence refs.                                |

The helpers count their underlying steps toward the same 12-operation limit. Large page results
show an excerpt prioritizing task terms, controls and state. Use `page.read()` for the whole
part or `page.find()` for specific evidence. A public workflow can retry an undispatched stale
control once if its replacement is unambiguous in the same document. Uncertain actions and
form submissions never get this retry.

When the only remaining task is to open a known destination, supply `finish` alongside
`code` or `steps` to save a model turn. Choose text specific to the destination.

```json
{
  "code": "await page.click('View order')",
  "finish": { "whenShown": "Order details", "answer": "Opened order details." }
}
```

The host checks the page after the last click and submits the report through the normal
evidence checks. A failed click, a missing match or a change of site leaves the result for
inspection. If the task asks for information you have yet to read, use a separate `report`.

See the [benchmark](evals/README.md) to compare them.

## What a host plugs in

`startBrowser` works with no options. A host replaces the defaults through these seams:

- `launcher` (`BrowserLauncher`): which Chromium runs. Default: a headless local Chromium.
- `credentials` (`CredentialAccess`): saved logins the trusted sign-in step fills. Default: none.
  Payment cards fill through the client's trusted `fillPaymentCredential`.
- `tracer` (`Tracer`): spans for each tool call and stage. Default: none.
- `scrubber` (`Scrubber`): scrubs credentials from reported request URLs and headers. Default:
  `defaultScrubber`.

## The agent

`createBrowserAgent` in `packages/browser-actions` runs one task on a browser capability until it
reports. Owner values a task needs typed, such as a phone number or a one-time code, go in
`variables` rather than the task text:

```ts
createBrowserAgent({
  ...options,
  variables: { phone: { value: ownerPhone, description: "Owner's mobile number" } },
});
```

The model reads the names and descriptions and types `%phone%`, alone, into a field. The value
goes to the browser through the capability's trusted `setVariables`, the browser types it at
dispatch, and every result redacts it. `origins: ["https://example.com"]` limits where it may be
typed; a public agent's variables need them.

### Streaming browser commands

On an open page, `createBrowserAgent` can start the first tool call while the model is still
responding. A complete `page_read`, `page_find` or `page_screenshot` starts the observation.
A complete `report` can start the finish check. For structured `page_run` or mixed-mode `page_act`, the agent can start the step
check as soon as the first action with a known ref is complete, while the model writes the
rest of the batch. Later steps use the page left by the preceding step.

The agent waits for normal tool dispatch before using an observation, requesting approval,
changing the page or delivering a report. It discards early work if the call changes, the
response is truncated or the run stops. A discarded check can still cost a model request.
Providers without tool call events use the usual sequential path.

The `stream` trace event records `leadMs` from starting early work to dispatch. This measures
the opportunity for overlap. Compare run durations separately, since model and tool timings
can now overlap.

## Benchmark

`evals/` runs the same browser tasks through this package and competing browser agents on one
model and grades them alike; see [`evals/README.md`](evals/README.md). Runs that call the real
model are paid; with `--upstream=fake` they run against a local fake of the backend and cost
nothing.

## Develop

```sh
mise exec -- bun install
mise run bench:setup                # the competing agents, pinned
mise exec -- bun run check-types    # every package and the benchmark

cd packages/browser
mise exec -- bun run test           # hermetic tests
mise exec -- bun run test:library   # drives a local Chromium
```
