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
| `evals`                     | The benchmark. See [`evals/README.md`](evals/README.md).                                                                           |

## What a host plugs in

`startBrowser` works with no options. A host replaces the defaults through these seams:

- `launcher` (`BrowserLauncher`): which Chromium runs. Default: a headless local Chromium.
- `credentials` (`CredentialAccess`): saved logins the trusted sign-in step fills. Default: none.
  Payment cards fill through the client's trusted `fillPaymentCredential`.
- `tracer` (`Tracer`): spans for each tool call and stage. Default: none.
- `scrubber` (`Scrubber`): scrubs credentials from reported request URLs and headers. Default:
  `defaultScrubber`.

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
