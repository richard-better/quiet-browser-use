import { CODEX_BASE_URL, sseFrame, type CodexCredential } from "./protocol";

/** One serialized benchmark session. Admission and usage settlement stay in the proxy. */
export async function connectRealtime(credential: CodexCredential, session: string) {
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
  return realtimeTransport(ws);
}

export function realtimeTransport(ws: WebSocket) {
  let busy = false;
  return {
    close: () => ws.close(),
    request(body: string, signal: AbortSignal) {
      signal.throwIfAborted();
      if (busy || ws.readyState !== WebSocket.OPEN) throw Error("Realtime socket unavailable");
      const encoder = new TextEncoder();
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
                const { type } = JSON.parse(text);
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
              ws.send(JSON.stringify({ ...JSON.parse(body), type: "response.create" }));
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
