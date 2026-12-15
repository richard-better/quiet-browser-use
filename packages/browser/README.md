# @quietlabs/browser

A browser service for model agents: Chromium behind an HTTP API of browser tools. A run opens
tabs under an identity, observes pages as an ARIA snapshot with stable refs, acts on them, runs
model-written code against a sandboxed page facade, fills saved logins and payment cards through
trusted steps the model never sees, and keeps failure evidence. The tool definitions, result
types and the HTTP client live in `@quietlabs/browser-contract`; `@quietlabs/browser-actions`
holds the agent loop on top.

## Start it

```ts
import { authorizedRequest, startBrowser } from "@quietlabs/browser";
import { BrowserServiceClient } from "@quietlabs/browser-contract/client";

const service = await startBrowser();
const token = crypto.randomUUID() + crypto.randomUUID();
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  // Browser actions run as long as their own deadlines allow.
  idleTimeout: 0,
  fetch: (request) =>
    authorizedRequest(request, token)
      ? service.fetch(request)
      : Response.json({ error: "unauthorized" }, { status: 401 }),
});

const browser = new BrowserServiceClient(`http://127.0.0.1:${server.port}`, token).capability(
  "session",
  "run",
);
const opened = await browser.execute("browser_open", {
  identity: "temporary",
  url: "https://example.com",
});
await browser.finish();
await server.stop(true);
await service.stop();
```

`startBrowser` returns a Web handler (`fetch`) and `stop`. It has no listener of its own: the host
serves it on whatever listener it wants and authenticates each request first (`authorizedRequest`
checks a bearer token in constant time).

With no options it works on its own: a headless local Chromium, no saved logins, its state in a
temporary directory that `stop` removes, no ad blocker, no tracing, and the default scrubber.

| Option           | Absent                                   | What it is                                                                                                         |
| ---------------- | ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `launcher`       | headless `localBrowserLauncher`          | The Chromium the service drives (`BrowserLauncher`).                                                               |
| `credentials`    | none                                     | Saved logins the trusted sign-in step may fill (`CredentialAccess`).                                               |
| `stateDirectory` | a temporary directory, removed by `stop` | Account profiles, site procedures and artifacts.                                                                   |
| `adBlocker`      | none                                     | A Ghostery `PlaywrightBlocker` for every page of the service's own contexts; `loadAdBlocker(directory)` makes one. |
| `humanInput`     | on                                       | Curved pointer paths, paced typing and eased scrolling instead of Playwright's direct input.                       |
| `tracer`         | no spans                                 | Receives a span per tool call and per stage (`Tracer`).                                                            |
| `scrubber`       | `defaultScrubber`                        | Scrubs credentials from the request URLs and headers the browser reports (`Scrubber`).                             |

A host that wants the module without the HTTP service can construct `BrowserModule` itself and
bind a run's capability with `module.bind(taskId, identities)`.

## Seams

Everything a host such as Quiet plugs in goes through these interfaces, all exported from the
package's entry point.

- **`BrowserLauncher`**: which Chromium runs. `localBrowserLauncher` starts Patchright's Chromium
  on this machine with `--use-mock-keychain` (account profiles are persistent directories, locked
  by `chromium-launcher.py`, which needs `python3`). `cdpBrowserLauncher` drives a Chromium that
  runs elsewhere over CDP, with `endpointFor(profile)` for one Chromium per account profile; Quiet
  points it at its sandboxed Chromium and its Cloudflare container.
- **`CredentialAccess`**: saved logins. `list` and `nearby` say which accounts a task may use on an
  origin, and `read` returns one with its password only for the trusted sign-in step, never to the
  model. `grantedBrowserCredentials` builds one from a login store (`savedLoginSource`), filling
  only on an origin the login lists and checking the grant again before every read. Quiet plugs its
  vault in here. Payment cards (Quiet's wallet) never pass through the service's state: the host
  reads the card and calls the client's `fillPaymentCredential(tab, expectedOrigin, card)`, a
  trusted step outside the model's tools.
- **Variables**: other owner values a task needs typed, such as an address or a one-time code, of
  at least 4 characters. The host passes them to the client's
  `setVariables({ name: { value, origins? } })`, a trusted step outside the model's tools; a fill
  whose whole text is `%name%` types the value in its place, at dispatch. A fill that puts anything
  beside a name, or names an unknown one, fails. A value with `origins` is typed only into a frame
  on one of them whose every parent frame is too. Each value is a task secret from then on, matched
  anywhere in a string: observations, field reads and messages show `[redacted]`, and the task
  keeps no recording, as after credential entry. Disposing the task forgets them.
- **`Tracer`**: `start(name, attributes)` returns a span with `with`, `attributes` and `end`;
  `withRemoteParent(traceparent, operation)` joins a tool call to the trace its request's
  `traceparent` header names. The browser starts `browser.tool` spans (attribute `operation`) and
  `browser.stage` spans (attribute `stage`); a failed span gets a fixed `browser.error.kind`. On the
  client side, `new BrowserServiceClient(origin, token, fetch, { traceparent })` sends the caller's
  current traceparent. Quiet adapts its OpenTelemetry tracing to both; the package has no
  OpenTelemetry dependency.
- **`Scrubber`**: `scrubUrl(url)` and `scrubText(text)`. The browser runs every failed-request
  endpoint a model reads, and every URL and header value of the failure network log, through it.
  The values the browser itself typed are redacted separately, by value, whatever the scrubber.

## Failed requests

Observations list the current document's failed `fetch` and XHR requests (`failedRequests`: server
errors, 403, 429 and network errors, by endpoint without the query, scrubbed), so a model can tell
a site whose backend is down from one with nothing to show.

A Chromium with no network interface, such as one in a sandbox, believes it is offline.
`PageShields` overrides that per page with `Network.overrideNetworkState`, because sites that check
`navigator.onLine` otherwise discard what they fetched.

## Failure evidence

When an operation on an agent-controlled tab ends `failed` or `uncertain`, or the agent hands the
tab to the owner, the browser saves the tab's last 60 seconds as two task artifacts:

- `browser-recording-<tab>-<time>.mp4` (`video/mp4`, H.264), or `.webm` (`video/webm`, VP8) where the
  browser cannot encode H.264: screencast frames, at most four a second.
- `browser-network-<tab>-<time>.har` (`application/json`): the tab's requests, with no bodies and no
  cookies. Cookie, authorization and other secret-looking header values are redacted, URLs and
  header values go through the scrubber, and the task's secrets are redacted in every string.

Never recorded:

- The owner's own Chrome.
- A tab while the owner controls it.
- Credential entry: the username and password fill of `browser_authenticate` and the payment card
  fill. Recording resumes only after the page has loaded a new document.

Limits: frames are kept to 12 MiB per tab and 96 MiB across tabs. A tab saves at most one bundle a
minute, and a task at most five. A video that is not ready within 30 seconds is skipped and the HAR
is kept. A video over 25 MiB is re-encoded at half bitrate, and skipped if still too large.

Evidence never changes the result of the operation. Artifacts are written with mode `0600` under the
service's `artifacts` directory and listed in the result's `artifacts`, for the host to publish with
their media type. The service empties that directory when it starts, and a task removes its own
artifacts when it is disposed.

## Settings the model may change

The model may change a browser setting only when the owner asked for that change in the
conversation. Security switches are never reachable by the model: cookie scope, owner Chrome
guardrails, human-like input and the failure recording limits are set by the host or in code only.

## Test

```sh
mise exec -- bun run test           # hermetic tests
mise exec -- bun run test:library   # the service path a host uses, against a local Chromium
mise exec -- bun run test:browser   # every test that drives Chromium
```
