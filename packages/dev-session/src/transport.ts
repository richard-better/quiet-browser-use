import { evidenceBody } from "./response";

export type QuietRequest = {
  method: "GET" | "POST" | "PUT" | "DELETE";
  /** An absolute path with its query, such as `/v1/commands`. */
  path: string;
  firstFrame?: boolean;
  headers?: Record<string, string>;
  body?: Uint8Array<ArrayBuffer>;
};
type QuietResponse = { status: number; body: Uint8Array };

/** Carries one authenticated request to a Quiet Runtime and brings its response back. */
export interface QuietTransport {
  send(request: QuietRequest, signal?: AbortSignal): Promise<QuietResponse>;
  close(): void;
}

const REQUEST_TIMEOUT_MS = 60_000;

/** Talks to a runtime whose HTTP port this process can reach, with its bearer token. */
export function directTransport(origin: string, token: string): QuietTransport {
  return httpTransport(origin, { token });
}

/**
 * Talks to a runtime's HTTP socket on this machine, such as the installation's `runtime.sock`.
 * Commands need the installation's dataset epoch, which every request carries.
 */
export function socketTransport(
  socket: string,
  token: string,
  datasetEpoch: string,
): QuietTransport {
  return httpTransport("http://runtime/", { token, datasetEpoch, unix: socket });
}

type HttpTarget = { token: string; datasetEpoch?: string; unix?: string };

function httpTransport(origin: string, target: HttpTarget): QuietTransport {
  const base = new URL(origin);
  return {
    async send(request, signal) {
      try {
        const headers = new Headers(request.headers);
        headers.set("authorization", `Bearer ${target.token}`);
        if (target.datasetEpoch) headers.set("x-quiet-dataset-epoch", target.datasetEpoch);
        const init: RequestInit & { unix?: string } = {
          method: request.method,
          headers,
          body: request.body,
          signal: signal
            ? AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)])
            : AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        };
        if (target.unix) init.unix = target.unix;
        const response = await fetch(new URL(request.path, base), init);
        return {
          status: response.status,
          body: request.firstFrame
            ? new TextEncoder().encode(JSON.stringify(await evidenceBody(response, true)))
            : new Uint8Array(await response.arrayBuffer()),
        };
      } catch (error) {
        signal?.throwIfAborted();
        throw error;
      }
    },
    close() {},
  };
}
