import { createServer, type IncomingMessage } from "node:http";
import { z } from "zod";
import type { BrowserIdentity } from "@quietlabs/browser-contract";
import type { LocalTracing } from "@quietlabs/telemetry/local-tracing";
import { authorizedRequest } from "../service";
import { createBrowserRoutes } from "../service/routes";
import type { BrowserModule } from "../module";

/** Streams a Node request body as a Web stream so `readJson` can stop at its size limit. */
function requestBody(request: IncomingMessage) {
  const chunks: AsyncIterator<Buffer> = request[Symbol.asyncIterator]();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const chunk = await chunks.next();
      if (chunk.done) controller.close();
      else controller.enqueue(chunk.value);
    },
    async cancel() {
      await chunks.return?.();
    },
  });
}

/**
 * A standalone listener for tests and evals: bearer authentication and the health check, then
 * the Web handler.
 */
export async function createBrowserHost(options: {
  module: BrowserModule;
  token: string;
  identities(sessionId: string): readonly BrowserIdentity[];
  port?: number;
  localTracing?: LocalTracing;
}) {
  if (options.token.length < 32) throw new Error("Browser host token is invalid.");
  const routes = createBrowserRoutes({
    module: options.module,
    identities: options.identities,
    localTracing: options.localTracing,
  });
  const server = createServer(async (request, response) => {
    if (request.method === "GET" && request.url === "/healthz") {
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ status: "ok" }));
      return;
    }
    const controller = new AbortController();
    const disconnected = () => {
      if (!response.writableFinished) controller.abort();
    };
    response.once("close", disconnected);
    try {
      const headers = new Headers();
      // Repeated headers arrive as arrays; the routes read none of them.
      for (const [name, value] of Object.entries(request.headers))
        if (value !== undefined && !Array.isArray(value)) headers.set(name, value);
      const init: RequestInit & { duplex?: "half" } = {
        method: request.method,
        headers,
        signal: controller.signal,
      };
      if (request.method !== "GET" && request.method !== "HEAD") {
        init.body = requestBody(request);
        init.duplex = "half";
      }
      const webRequest = new Request(new URL(request.url ?? "/", "http://localhost"), init);
      if (!authorizedRequest(webRequest, options.token)) {
        response
          .writeHead(401, { "content-type": "application/json" })
          .end(JSON.stringify({ error: "Unauthorized." }));
        return;
      }
      const result = await routes.handle(webRequest, controller.signal);
      response.writeHead(result.status, { "content-type": "application/json" });
      response.end(Buffer.from(await result.arrayBuffer()));
    } finally {
      response.off("close", disconnected);
    }
  });
  server.requestTimeout = 60_000;
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port ?? 0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  const listeningPort = z.object({ port: z.number() }).parse(server.address()).port;
  return {
    origin: `http://127.0.0.1:${listeningPort}`,
    async close() {
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    },
  };
}
