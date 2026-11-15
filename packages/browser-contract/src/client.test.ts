import { expect, spyOn, test } from "bun:test";
import { BrowserServiceClient } from "./client";
import { z } from "zod";

const requestSchema = z.object({ input: z.object({ tab: z.string() }) });

test("an interrupted browser step says why, so the agent and the log can tell a slow page apart", async () => {
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    const fetcher: typeof fetch = Object.assign(
      async (url: URL | string | Request) => {
        if (new URL(String(url)).pathname === "/runs")
          return Response.json({
            id: "00000000-0000-4000-8000-000000000001",
            identities: ["temporary"],
          });
        throw new DOMException("The operation timed out.", "TimeoutError");
      },
      { preconnect: fetch.preconnect },
    );
    const browser = new BrowserServiceClient(
      "http://127.0.0.1:1",
      "t".repeat(32),
      fetcher,
    ).capability("session", "run");
    const result = await browser.execute("browser_observe", { tab: "tab" });
    expect(result).toMatchObject({
      status: "uncertain",
      message: expect.stringContaining("the browser did not answer within 45 seconds"),
    });
    expect(warn).toHaveBeenCalledWith(
      "Browser tool browser_observe was interrupted: the browser did not answer within 45 seconds.",
    );
  } finally {
    warn.mockRestore();
  }
});

for (const outcome of ["failed", "uncertain", "transport"] as const) {
  test(`an exact observation barrier settles a returned failure but retains ${outcome} uncertainty`, async () => {
    const receipts: { run: string; confirmed: boolean }[] = [];
    let first = true;
    const run = "00000000-0000-4000-8000-000000000001";
    const fetcher: typeof fetch = Object.assign(
      async (url: URL | string | Request, init?: RequestInit) => {
        if (new URL(String(url)).pathname === "/runs")
          return Response.json({ id: run, identities: ["temporary"] });
        const { input } = requestSchema.parse(JSON.parse(String(init?.body)));
        if (first) {
          first = false;
          if (outcome === "transport") return new Response(null, { status: 503 });
          return Response.json({ status: outcome, tab: input.tab, message: "The wait ended." });
        }
        return Response.json({
          status: "succeeded",
          tab: input.tab,
          observation: {
            id: "snapshot",
            url: "https://example.test",
            title: "Page",
            text: "",
            elements: [],
          },
        });
      },
      { preconnect: fetch.preconnect },
    );
    const browser = new BrowserServiceClient(
      "http://127.0.0.1:1",
      "t".repeat(32),
      fetcher,
    ).capability("session", "run", {
      toolAttempt(run) {
        const receipt = { run, confirmed: false };
        receipts.push(receipt);
        return {
          confirmedSettled: () => {
            receipt.confirmed = true;
          },
        };
      },
    });
    await browser.execute("browser_act", { tab: "k1", action: { type: "wait", text: "Ready" } });
    expect(receipts[0]).toEqual({ run, confirmed: false });
    await browser.execute("browser_observe", { tab: "k2" });
    expect(receipts[0]?.confirmed).toBe(false);
    await browser.execute("browser_observe", { tab: "k1" });
    expect(receipts[0]?.confirmed).toBe(outcome === "failed");
    expect(receipts.slice(1)).toEqual([
      { run, confirmed: true },
      { run, confirmed: true },
    ]);
  });
}

test("shutdown aborts active requests and gives every discard one shared deadline", async () => {
  const entered = Promise.withResolvers<void>();
  const discarded = Promise.withResolvers<void>();
  const run = "00000000-0000-4000-8000-000000000001";
  const client = new BrowserServiceClient(
    "http://browser",
    "t".repeat(32),
    Object.assign(
      async (url: string | URL | Request, init?: RequestInit) => {
        const path = new URL(String(url)).pathname;
        if (path === "/runs/lookup") return Response.json({ id: run, identities: ["temporary"] });
        const signal = init!.signal!;
        if (path.endsWith("/discard")) discarded.resolve();
        else entered.resolve();
        return new Promise<Response>((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
      },
      { preconnect: fetch.preconnect },
    ),
  );
  const browser = client.capability("session", "run");
  const reading = browser.liveTabs();
  const rejected = reading.catch((error) => z.instanceof(Error).parse(error));
  await entered.promise;
  const closing = browser.discard();
  const gaveUp = closing.catch((error) => z.instanceof(Error).parse(error));
  await discarded.promise;
  client.beginShutdown();
  expect(await rejected).toEqual(new Error("Runtime is stopping."));
  expect(await gaveUp).toEqual(new Error("Browser shutdown deadline."));
  // The deadline applies to subsequent namespaces too, rather than another 45 seconds each.
  await expect(client.capability("second", "second").discard()).rejects.toThrow(
    "Browser shutdown deadline",
  );
});

for (const reply of ["discarded", "unavailable"] as const) {
  test(`${reply === "discarded" ? "an acknowledged discard settles" : "an unavailable run leaves"} the run's aborted tool request`, async () => {
    const run = "00000000-0000-4000-8000-000000000001";
    const entered = Promise.withResolvers<void>();
    const receipts: { run: string; confirmed: boolean }[] = [];
    const fetcher: typeof fetch = Object.assign(
      async (url: URL | string | Request, init?: RequestInit) => {
        const path = new URL(String(url)).pathname;
        if (path === "/runs") return Response.json({ id: run, identities: ["temporary"] });
        if (path.endsWith("/discard"))
          return reply === "discarded"
            ? Response.json({ discarded: true })
            : Response.json({ error: "Run unavailable." }, { status: 404 });
        entered.resolve();
        const signal = init!.signal!;
        return new Promise<Response>((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
      },
      { preconnect: fetch.preconnect },
    );
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const browser = new BrowserServiceClient(
        "http://127.0.0.1:1",
        "t".repeat(32),
        fetcher,
      ).capability("session", "run", {
        toolAttempt(run) {
          const receipt = { run, confirmed: false };
          receipts.push(receipt);
          return {
            confirmedSettled: () => {
              receipt.confirmed = true;
            },
          };
        },
      });
      const stop = new AbortController();
      const acting = browser.execute("browser_tabs", {}, stop.signal);
      await entered.promise;
      stop.abort(new Error("Turn stopped."));
      expect(await acting).toMatchObject({ status: "uncertain" });
      expect(receipts).toEqual([{ run, confirmed: false }]);
      await browser.discard();
      // An unavailable run proves nothing about the aborted request; only an acknowledgment does.
      expect(receipts).toEqual([
        { run, confirmed: reply === "discarded" },
        { run, confirmed: true },
      ]);
    } finally {
      warn.mockRestore();
    }
  });
}
