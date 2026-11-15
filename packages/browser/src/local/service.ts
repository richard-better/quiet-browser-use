import { mkdir } from "node:fs/promises";
import { PersonalDataClient } from "@quietlabs/personal-data-client";
import { sandboxLifecycle } from "@quietlabs/sandbox-client";
import { createLocalTracing } from "@quietlabs/telemetry/local-tracing";
import { authorizedRequest, cdpBrowserLauncher, loadAdBlocker, startBrowser } from "../service";
import type { runBrowserService as Signature } from "./service-api";
import { SandboxBrowsers } from "./sandbox-chromium";
import { browserServiceEnvironment } from "./settings";

declare module "bun" {
  namespace Serve {
    // Bun applies a server-wide idle timeout on a Unix listener, though its types omit it there,
    // and ignores `server.timeout(request, seconds)` on one.
    // eslint-disable-next-line no-unused-vars -- a merged declaration repeats its type parameters
    interface UnixServeOptions<WebSocketData> {
      idleTimeout?: number;
    }
  }
}

/**
 * `quiet service browser`: browser tasks for Runtime on a Unix socket, driving the web
 * sandbox's Chromium over DevTools and filling only vault logins, and only for the agent profile.
 */
export const runBrowserService: typeof Signature = async (source = process.env) => {
  const own = browserServiceEnvironment.parse(source);
  await mkdir(own.QUIET_BROWSER_STATE, { recursive: true, mode: 0o700 });
  // Nothing here starts Chromium or its sandbox: the first browser session does.
  const browsers = new SandboxBrowsers(
    own.QUIET_WEB_SANDBOX_SOCKET,
    undefined,
    sandboxLifecycle()?.leases("web"),
  );
  const socket = own.QUIET_PERSONAL_DATA_SOCKET;
  const service = await startBrowser({
    launcher: cdpBrowserLauncher({
      endpoint: browsers.temporary,
      endpointFor: browsers.forProfile,
      release: browsers.release,
      stop: async () => browsers.stop(),
      lazy: true,
    }),
    logins: new PersonalDataClient({
      origin: "http://personal-data.quiet",
      token: own.QUIET_PERSONAL_DATA_RUNTIME_TOKEN,
      fetch: Object.assign(
        (input: string | URL | Request, init?: RequestInit) =>
          fetch(input, { ...init, unix: socket }),
        { preconnect: fetch.preconnect },
      ),
    }),
    stateDirectory: own.QUIET_BROWSER_STATE,
    adBlocker: await loadAdBlocker(own.QUIET_BROWSER_STATE),
    humanInput: own.QUIET_BROWSER_HUMAN_INPUT !== "0",
    localTracing: createLocalTracing({
      serviceName: "browser",
      endpoint: own.QUIET_LOCAL_TRACE_ENDPOINT,
    }),
  });
  const server = Bun.serve({
    unix: own.QUIET_BROWSER_SOCKET,
    // Browser actions run as long as their own deadlines allow; Bun's default would cut them at
    // 10 seconds.
    idleTimeout: 0,
    async fetch(request) {
      if (new URL(request.url).pathname === "/healthz") return Response.json({ ok: true });
      if (!authorizedRequest(request, own.QUIET_BROWSER_TOKEN))
        return Response.json({ error: "unauthorized" }, { status: 401 });
      return await service.fetch(request);
    },
  });
  return {
    async stop() {
      await server.stop(true);
      await service.stop();
    },
  };
};
