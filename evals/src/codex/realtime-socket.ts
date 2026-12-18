import { isDeepStrictEqual } from "node:util";
import { CODEX_BASE_URL, sseFrame, type CodexCredential } from "./protocol";

/** One serialized benchmark session. Admission and usage settlement stay in the proxy. */
export async function connectRealtime(
  credential: CodexCredential,
  session: string,
  incremental = false,
) {
  // The DOM constructor type omits Bun's authenticated handshake overload.
  const Socket = WebSocket as typeof WebSocket & {
    new (url: string, options: Bun.WebSocketOptions): WebSocket;
  };
  const ws = new Socket(CODEX_BASE_URL.replace(/^https:/, "wss:") + "/responses", {
    headers: {
      authorization: "Bearer " + credential.access,
      "chatgpt-account-id": credential.accountId,
      originator: "quiet-benchmark",
      "OpenAI-Beta": "responses_websockets=2026-02-06",
      "session-id": session,
      "x-client-request-id": session,
    },
  });
  ws.binaryType = "arraybuffer";
  const opened = Promise.withResolvers<void>();
  const timer = setTimeout(() => {
    opened.reject(Error("Socket open timeout"));
    ws.close();
  }, 10000);
  ws.onopen = () => opened.resolve();
  ws.onerror = ws.onclose = () =>
    opened.reject(Error("Could not connect to Codex Responses socket"));
  try {
    await opened.promise;
  } finally {
    clearTimeout(timer);
  }
  return realtimeTransport(ws, incremental);
}

export type SocketTiming = { socketBytes: number; continuation: "full" | "delta" | "fallback" };

export function realtimeTransport(ws: WebSocket, incremental = false) {
  let previous: { id: string; model: string; history: unknown[] } | undefined;
  let busy = false;
  return {
    close: () => ws.close(),
    request(body: string, signal: AbortSignal, sent?: (timing: SocketTiming) => void) {
      signal.throwIfAborted();
      if (busy || ws.readyState !== WebSocket.OPEN) throw Error("Realtime socket unavailable");
      const encoder = new TextEncoder();
      const full = { ...JSON.parse(body), type: "response.create" };
      const prior = previous;
      previous = undefined;
      // The agent compacts old observations. Continuing across an edit would restore stale data.
      const delta =
        prior &&
        full.model === prior.model &&
        !full.previous_response_id &&
        Array.isArray(full.input) &&
        full.input.length > prior.history.length &&
        isDeepStrictEqual(full.input.slice(0, prior.history.length), prior.history)
          ? {
              ...full,
              previous_response_id: prior.id,
              input: full.input.slice(prior.history.length),
            }
          : undefined;
      let bytes = 0;
      function send(mode: SocketTiming["continuation"]) {
        const payload = JSON.stringify(mode === "delta" ? delta : full);
        ws.send(payload);
        bytes += Buffer.byteLength(payload);
        sent?.({ socketBytes: bytes, continuation: mode });
      }
      let canRetry = !!delta;
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            busy = true;
            function finish(error?: Error) {
              if (!busy) return;
              busy = false;
              signal.removeEventListener("abort", abort);
              ws.onclose = ws.onerror = ws.onmessage = null;
              if (error) {
                controller.error(error);
                ws.close();
              } else controller.close();
            }
            function abort() {
              finish(Error("Realtime request aborted"));
            }
            signal.addEventListener("abort", abort);
            ws.onerror = ws.onclose = () => finish(Error("Realtime socket disconnected"));
            ws.onmessage = ({ data }) => {
              try {
                const text = typeof data === "string" ? data : new TextDecoder().decode(data);
                const { type, response, error } = JSON.parse(text);
                // Only an explicit rejection before streaming can safely be replayed.
                if (
                  canRetry &&
                  type === "error" &&
                  (error?.code === "previous_response_not_found" ||
                    error?.param === "previous_response_id")
                ) {
                  canRetry = false;
                  send("fallback");
                  return;
                }
                canRetry = false;
                if (
                  incremental &&
                  type === "response.completed" &&
                  typeof response?.id === "string" &&
                  response.id &&
                  !full.previous_response_id &&
                  Array.isArray(full.input) &&
                  Array.isArray(response.output)
                ) {
                  // Pi replays completed function calls without the response-only status field.
                  const output = response.output.map((item: Record<string, unknown>) => {
                    if (item?.type !== "function_call" || item.status !== "completed") return item;
                    const { status: _, ...call } = item;
                    return call;
                  });
                  previous = {
                    id: response.id,
                    model: full.model,
                    history: [...full.input, ...output],
                  };
                }
                controller.enqueue(encoder.encode(sseFrame(text)));
                if (
                  [
                    "response.completed",
                    "response.failed",
                    "response.incomplete",
                    "error",
                  ].includes(type)
                )
                  finish();
              } catch {
                finish(Error("Invalid realtime event"));
              }
            };
            try {
              send(delta ? "delta" : "full");
            } catch {
              finish(Error("Realtime send failed"));
            }
          },
          cancel() {
            ws.close();
          },
        }),
      );
    },
  };
}
