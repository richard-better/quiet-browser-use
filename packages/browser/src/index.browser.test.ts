import assert from "node:assert/strict";
import { createServer } from "node:http";
import { after, before, test } from "node:test";
import { z } from "zod";
import { startBrowser, type BrowserService, type Scrubber, type Tracer } from "./index";

/**
 * The package's entry point as a host meets it: `startBrowser` with no options, and with the
 * host's own scrubber and tracer in place of the defaults.
 */

/** A path segment shaped like a token, which the default scrubber redacts. */
const token = "AbCdEf0123456789GhIjKlMnOp";
const server = createServer((request, response) => {
  if (request.url?.startsWith("/v1/")) {
    response.statusCode = 502;
    response.end("{}");
    return;
  }
  response.setHeader("content-type", "text/html; charset=utf-8");
  response.end(
    `<!doctype html><title>Listings</title><h1>Listings</h1><script>fetch("/v1/${token}/items")</script>`,
  );
});
let origin = "";
before(async () => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = z.object({ port: z.number() }).parse(server.address());
  origin = `http://127.0.0.1:${port}`;
});
after(async () => {
  await new Promise((resolve) => server.close(resolve));
});

const toolResult = z.object({
  status: z.string(),
  message: z.string().optional(),
  observation: z
    .object({ text: z.string(), failedRequests: z.array(z.string()).optional() })
    .optional(),
});

function send(
  service: BrowserService,
  path: string,
  body: Record<string, unknown>,
  headers: Record<string, string> = {},
) {
  return service.fetch(
    new Request(new URL(path, "http://browser.invalid"), {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
    }),
  );
}

/** Opens the fixture page in a new run and observes it until the failed backend request shows. */
async function failedRequestsOf(service: BrowserService, headers: Record<string, string> = {}) {
  const sessionId = crypto.randomUUID();
  const admitted = await send(service, "/runs", { sessionId, runId: "run" });
  assert.equal(admitted.status, 200);
  const { id } = z.object({ id: z.string() }).parse(await admitted.json());
  const tool = async (name: string, input: Record<string, unknown>) => {
    const response = await send(service, `/runs/${id}/tools`, { sessionId, name, input }, headers);
    return toolResult.parse(await response.json());
  };
  const opened = await tool("browser_open", { identity: "temporary", url: `${origin}/` });
  assert.equal(opened.status, "succeeded", opened.message);
  assert.match(opened.observation?.text ?? "", /Listings/u);
  let failed = opened.observation?.failedRequests;
  for (let attempt = 0; !failed && attempt < 20; attempt++)
    failed = (await tool("browser_observe", {})).observation?.failedRequests;
  return failed;
}

test("startBrowser works with no options, scrubbing with the default scrubber", async () => {
  const service = await startBrowser();
  try {
    assert.deepEqual(await failedRequestsOf(service), [
      `GET ${origin}/v1/[redacted]/items: HTTP 502`,
    ]);
  } finally {
    await service.stop();
  }
});

test("a host's scrubber and tracer replace the defaults", async () => {
  const scrubbed: string[] = [];
  const scrubber: Scrubber = {
    scrubUrl(url) {
      scrubbed.push(url);
      return url.replace(token, "[host-scrubbed]");
    },
    scrubText: (text) => text,
  };
  const spans: { name: string; attributes: Record<string, unknown>; outcome?: string }[] = [];
  const remoteParents: string[] = [];
  const tracer: Tracer = {
    start(name, attributes = {}) {
      const span: (typeof spans)[number] = { name, attributes: { ...attributes } };
      spans.push(span);
      return {
        with: (operation) => operation(),
        attributes: (next) => Object.assign(span.attributes, next),
        end: (outcome) => {
          span.outcome = outcome;
        },
      };
    },
    withRemoteParent(traceparent, operation) {
      remoteParents.push(traceparent);
      return operation();
    },
  };
  const traceparent = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01";
  const service = await startBrowser({ scrubber, tracer });
  try {
    assert.deepEqual(await failedRequestsOf(service, { traceparent }), [
      `GET ${origin}/v1/[host-scrubbed]/items: HTTP 502`,
    ]);
    assert.ok(scrubbed.includes(`${origin}/v1/${token}/items`));
    assert.ok(remoteParents.length > 0);
    assert.ok(remoteParents.every((parent) => parent === traceparent));
    const opened = spans.find((span) => span.name === "browser.tool");
    assert.deepEqual(opened?.attributes, { operation: "browser_open" });
    assert.equal(opened?.outcome, "ok");
    assert.ok(spans.some((span) => span.name === "browser.stage"));
  } finally {
    await service.stop();
  }
});
