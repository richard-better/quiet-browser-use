import { z } from "zod";

/** The browser service's environment, as the Quiet binary's supervisor writes it. */
export const browserServiceEnvironment = z.object({
  QUIET_BROWSER_SOCKET: z.string().min(1),
  QUIET_BROWSER_TOKEN: z.string().min(32),
  QUIET_BROWSER_STATE: z.string().min(1),
  /** The web sandbox's agent socket, through which Chromium runs. */
  QUIET_WEB_SANDBOX_SOCKET: z.string().min(1),
  QUIET_PERSONAL_DATA_SOCKET: z.string().min(1),
  QUIET_PERSONAL_DATA_RUNTIME_TOKEN: z.string().min(32),
  /** A local OTLP collector for development traces; absent, no tracing. */
  QUIET_LOCAL_TRACE_ENDPOINT: z.string().min(1).optional(),
  /** "0" turns human-like pointer and typing off; absent, on. */
  QUIET_BROWSER_HUMAN_INPUT: z.string().optional(),
});

/** What a supervisor decides for the browser service. */
export type BrowserServiceSettings = {
  /** The Unix socket the service listens on. */
  socket: string;
  /** The bearer token Runtime presents. */
  token: string;
  stateDirectory: string;
  webSandboxSocket: string;
  personalDataSocket: string;
  /** The token personal-data expects from Runtime; vault logins are read with it. */
  personalDataToken: string;
  /** A local OTLP collector for development traces; absent, no tracing. */
  traceEndpoint?: string;
  /** Human-like pointer and typing; absent or true, on. `false` turns it off for the service. */
  humanInput?: boolean;
};

/** The environment that starts the browser service with `settings`, checked by its schema. */
export function browserServiceEnvironmentFor(settings: BrowserServiceSettings) {
  const environment = {
    QUIET_BROWSER_SOCKET: settings.socket,
    QUIET_BROWSER_TOKEN: settings.token,
    QUIET_BROWSER_STATE: settings.stateDirectory,
    QUIET_WEB_SANDBOX_SOCKET: settings.webSandboxSocket,
    QUIET_PERSONAL_DATA_SOCKET: settings.personalDataSocket,
    QUIET_PERSONAL_DATA_RUNTIME_TOKEN: settings.personalDataToken,
    QUIET_LOCAL_TRACE_ENDPOINT: settings.traceEndpoint,
    QUIET_BROWSER_HUMAN_INPUT: settings.humanInput === false ? "0" : undefined,
  } satisfies z.input<typeof browserServiceEnvironment>;
  browserServiceEnvironment.parse(environment);
  return environment;
}
