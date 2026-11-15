# Quiet browser

## Settings the model may change

The model may change a browser setting only when the owner asked for that change in the
conversation. Security switches are never reachable by the model: cookie scope, owner Chrome
guardrails, human-like input (`QUIET_BROWSER_HUMAN_INPUT`) and the failure recording limits are set
in the environment or in code only.

## Connection state in the sandbox

The web sandbox has no network interface, so its Chromium believes it is offline. `PageShields`
overrides that per page with `Network.overrideNetworkState`, because sites that check
`navigator.onLine` otherwise discard what they fetched. Regression test, against the real image:
`QUIET_WEB_SANDBOX_IMAGE=<image> bun run test:sandbox`.

Observations also list the current document's failed `fetch` and XHR requests (`failedRequests`:
server errors, 403, 429 and network errors, by endpoint without the query), so a model can tell a
site whose backend is down from one with nothing to show.

## Failure evidence

When an operation on an agent-controlled tab ends `failed` or `uncertain`, or the agent hands the
tab to the owner, Quiet saves the tab's last 60 seconds as two task artifacts:

- `browser-recording-<tab>-<time>.mp4` (`video/mp4`, H.264), or `.webm` (`video/webm`, VP8) where the
  browser cannot encode H.264: screencast frames, at most four a second.
- `browser-network-<tab>-<time>.har` (`application/json`): the tab's requests, with no bodies and no
  cookies. Cookie, authorization and other secret-looking header values are redacted, and so are
  the task's secrets in every string.

Never recorded:

- The owner's own Chrome.
- A tab while the owner controls it.
- Credential entry: the username and password fill of `browser_authenticate` and the payment card
  fill. Recording resumes only after the page has loaded a new document.

Limits: frames are kept to 12 MiB per tab and 96 MiB across tabs. A tab saves at most one bundle a
minute, and a task at most five. A video that is not ready within 30 seconds is skipped and the HAR
is kept. A video over 25 MiB is re-encoded at half bitrate, and skipped if still too large.

Evidence never changes the result of the operation. Artifacts are written with mode `0600` under the
service's `artifacts` directory, listed in the result's `artifacts`, and published by Runtime with
their media type. The service empties that directory when it starts, and a task removes its own
artifacts when it is disposed.
