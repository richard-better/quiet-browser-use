import assert from "node:assert/strict";
import { after as afterAll, before as beforeAll, test } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type Browser } from "patchright";
import {
  currentLocalTraceparent,
  withLocalTraceparent,
  type LocalTraceOutcome,
  type LocalTracing,
} from "@quietlabs/telemetry/local-tracing";
import { BrowserServiceClient } from "@quietlabs/browser-contract/client";
import { BrowserModule } from "../module";
import { createBrowserHost } from "../testing/http-host";
import { createBrowserFixture } from "../testing/fixture";
import { testSessions } from "../testing/sessions";

const parentTraceparent = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01";
const token = "synthetic-browser-tracing-token-1234567890";
let browser: Browser;

beforeAll(async () => {
  browser = await chromium.launch({
    channel: "chromium",
    headless: process.env.QUIET_TEST_HEADED !== "1",
    executablePath: process.env.QUIET_TEST_CHROME,
  });
});

afterAll(async () => {
  await browser.close();
});

type RecordedSpan = {
  name: string;
  attributes: Record<string, string | number | boolean>;
  traceparent: string;
  parentSpanId?: string;
  outcome?: LocalTraceOutcome;
};

function recordingTracing() {
  const spans: RecordedSpan[] = [];
  let nextSpanId = 1;
  const tracing: LocalTracing = {
    start(name, attributes = {}, explicitParent) {
      const parent = explicitParent ?? currentLocalTraceparent();
      const traceId = parent?.slice(3, 35) ?? "8".repeat(32);
      const spanId = nextSpanId.toString(16).padStart(16, "0");
      nextSpanId++;
      const traceparent = `00-${traceId}-${spanId}-01`;
      const record: RecordedSpan = {
        name,
        attributes: { ...attributes },
        traceparent,
        parentSpanId: parent?.slice(36, 52),
      };
      spans.push(record);
      return {
        traceparent,
        with: <T>(operation: () => T) => withLocalTraceparent(traceparent, operation),
        attributes: (next) => Object.assign(record.attributes, next),
        end: (outcome = "ok") => {
          record.outcome = outcome;
        },
      };
    },
    flush: async () => {},
    shutdown: async () => {},
  };
  return { tracing, spans };
}

test("browser HTTP calls carry an authenticated local parent through a real navigation", async () => {
  const fixture = await createBrowserFixture();
  const directory = await mkdtemp(join(tmpdir(), "quiet-browser-tracing-"));
  const context = await browser.newContext();
  const { tracing, spans } = recordingTracing();
  const module = new BrowserModule({
    sessions: testSessions({
      contexts: { agent: context },
      temporaryContext: () => browser.newContext(),
    }),
    credentials: fixture.credentials,
    artifactDirectory: directory,
    onHandoff: async () => {},
    localTracing: tracing,
  });
  const host = await createBrowserHost({
    module,
    token,
    identities: () => ["agent"],
    localTracing: tracing,
  });

  try {
    const denied = await fetch(`${host.origin}/runs`, {
      method: "POST",
      headers: { "content-type": "application/json", traceparent: parentTraceparent },
      body: JSON.stringify({ sessionId: "unauthorized", runId: "request" }),
    });
    assert.equal(denied.status, 401);
    assert.equal(spans.length, 0, "unauthenticated trace context must not create browser spans");

    const capability = new BrowserServiceClient(host.origin, token).capability("session", "run");
    const result = await withLocalTraceparent(parentTraceparent, () =>
      capability.execute("browser_open", {
        identity: "agent",
        url: `${fixture.origin}/article`,
      }),
    );

    assert.equal(result.status, "succeeded", result.message);
    const toolSpan = spans.find((span) => span.name === "browser.tool");
    assert.ok(toolSpan);
    assert.equal(toolSpan.attributes.operation, "browser_open");
    assert.equal(toolSpan.parentSpanId, parentTraceparent.slice(36, 52));
    const stages = spans.filter((span) => span.name === "browser.stage");
    assert.ok(stages.some((span) => span.attributes.stage === "navigation"));
    assert.ok(stages.some((span) => span.attributes.stage === "observation"));
    assert.ok(stages.every((span) => span.parentSpanId === toolSpan.traceparent.slice(36, 52)));
    assert.ok(spans.every((span) => span.outcome !== undefined));
    assert.ok(result.timing?.spans.some((span) => span.stage === "navigation"));
    assert.ok(
      spans.every((span) => !Object.values(span.attributes).includes(fixture.origin)),
      "trace attributes contain only bounded operation and stage labels",
    );
  } finally {
    await host.close();
    await module.close();
    await context.close();
    await fixture.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("browser operation and stage spans close as failed or cancelled", async () => {
  for (const cancelled of [false, true]) {
    const { tracing, spans } = recordingTracing();
    const controller = new AbortController();
    const directory = await mkdtemp(join(tmpdir(), "quiet-browser-tracing-failure-"));
    const context = await browser.newContext();
    context.newPage = async () => {
      if (cancelled) controller.abort();
      throw new Error("private fixture failure");
    };
    const browserModule = new BrowserModule({
      sessions: testSessions({ temporaryContext: async () => context }),
      credentials: {
        list: async () => [],
        read: async () => {
          throw new Error("No credential is expected.");
        },
      },
      artifactDirectory: directory,
      onHandoff: async () => {},
      localTracing: tracing,
    });

    try {
      const capability = browserModule.bind(`task-${cancelled}`, ["temporary"]);
      const result = await withLocalTraceparent(parentTraceparent, () =>
        capability.execute(
          "browser_open",
          { identity: "temporary", url: "http://127.0.0.1:8096/article" },
          controller.signal,
        ),
      );

      assert.equal(result.status, "failed");
      assert.equal(JSON.stringify(spans).includes("private fixture failure"), false);
      const operationSpan = spans.find((span) => span.name === "browser.tool");
      const acquisitionSpan = spans
        .filter((span) => span.name === "browser.stage" && span.attributes.stage === "acquisition")
        .at(-1);
      const expected = cancelled ? "cancelled" : "error";
      assert.equal(operationSpan?.outcome, expected);
      assert.equal(acquisitionSpan?.outcome, expected);
      if (!cancelled) {
        assert.equal(operationSpan?.attributes["browser.error.kind"], "unexpected");
        assert.equal(acquisitionSpan?.attributes["browser.error.kind"], "unexpected");
      }
    } finally {
      await browserModule.close();
      await rm(directory, { recursive: true, force: true });
    }
  }
});
