import { expect, test } from "bun:test";
import { PersonalDataClient } from "./client.js";

test("email header requests forward the snapshot cursor and reject malformed response pages", async () => {
  let request: Request | undefined;
  const client = new PersonalDataClient({
    origin: "https://example.test",
    token: "runtime-token",
    // SAFETY: this fixture implements the fetch callable contract without network access.
    fetch: Object.assign(
      async (input: string | URL | Request, init?: RequestInit) => {
        request = new Request(input, init);
        return Response.json({ headers: [], nextCursor: null });
      },
      { preconnect: async () => {} },
    ) as typeof fetch,
  });
  const cursor = `${"a".repeat(64)}:100`;
  await expect(
    client.emailHeaders("account", { after: 0, before: 1000, cursor }),
  ).rejects.toThrow();
  expect(request?.url).toBe("https://example.test/v1/data/email/accounts/account/headers");
  expect(request?.headers.get("authorization")).toBe("Bearer runtime-token");
  expect(await request?.json()).toEqual({ after: 0, before: 1000, cursor, limit: 100 });
});
test("a census page is a bounded POST that rejects a malformed page", async () => {
  let request: Request | undefined;
  const pages = [
    { messages: [], nextAfter: 5_000, withheld: 1, truncated: 0 },
    { messages: [{ messageId: "m1" }], nextAfter: null, withheld: 0, truncated: 0 },
  ];
  const client = new PersonalDataClient({
    origin: "https://example.test",
    token: "runtime-token",
    // SAFETY: this fixture implements the fetch callable contract without network access.
    fetch: Object.assign(
      async (input: string | URL | Request, init?: RequestInit) => {
        request = new Request(input, init);
        return Response.json(pages.shift());
      },
      { preconnect: async () => {} },
    ) as typeof fetch,
  });
  expect((await client.emailCensus("account", { after: 0, before: 1000 })).nextAfter).toBe(5_000);
  expect(request?.url).toBe("https://example.test/v1/data/email/accounts/account/census");
  expect(await request?.json()).toEqual({ after: 0, before: 1000 });
  await expect(client.emailCensus("account", { after: 0, before: 1000 })).rejects.toThrow();
});
test("email arrival requests carry the cursor as a query and reject malformed pages", async () => {
  const urls: string[] = [];
  const page = { arrivals: [], cursor: 4, truncated: false };
  const bodies = [page, page, { arrivals: [{ seq: 5 }], cursor: 5, truncated: false }];
  const client = new PersonalDataClient({
    origin: "https://example.test",
    token: "runtime-token",
    // SAFETY: this fixture implements the fetch callable contract without network access.
    fetch: Object.assign(
      async (input: string | URL | Request) => {
        urls.push(String(input));
        return Response.json(bodies.shift());
      },
      { preconnect: async () => {} },
    ) as typeof fetch,
  });
  expect(await client.emailArrivals({})).toEqual({ arrivals: [], cursor: 4, truncated: false });
  await client.emailArrivals({ after: 3, limit: 10 });
  expect(urls).toEqual([
    "https://example.test/v1/data/email/arrivals?limit=100",
    "https://example.test/v1/data/email/arrivals?limit=10&after=3",
  ]);
  await expect(client.emailArrivals({ after: 4 })).rejects.toThrow();
});
test("accepts five MiB attachment and parses basename", async () => {
  const bytes = new Uint8Array(5 * 1024 * 1024);
  bytes[0] = 7;
  const client = new PersonalDataClient({
    origin: "https://example.test",
    // SAFETY: fixture implements the platform fetch callable contract.
    fetch: Object.assign(
      async () =>
        new Response(bytes, {
          headers: {
            "content-type": "application/octet-stream",
            "content-disposition": 'attachment; filename="report.bin"',
          },
        }),
      { preconnect: async () => {} },
    ) as typeof fetch,
  });
  const result = await client.emailAttachment("a", "m", "3");
  expect(result.bytes.length).toBe(bytes.length);
  expect(result.filename).toBe("report.bin");
});
test("aborted caller signal reaches fetch", async () => {
  const controller = new AbortController();
  let received: AbortSignal | null | undefined;
  const client = new PersonalDataClient({
    origin: "https://example.test",
    // SAFETY: fixture implements the platform fetch callable contract.
    fetch: Object.assign(
      async (_input: string | URL | Request, init?: RequestInit) => {
        received = init?.signal;
        return new Response(new Uint8Array([1]));
      },
      { preconnect: async () => {} },
    ) as typeof fetch,
  });
  controller.abort();
  await client.emailAttachment("a", "m", "3", controller.signal);
  expect(received?.aborted).toBe(true);
});
test("invalid calendar query inputs are rejected before fetch", async () => {
  let calls = 0;
  const client = new PersonalDataClient({
    origin: "https://example.test",
    // SAFETY: fixture implements the platform fetch callable contract.
    fetch: Object.assign(
      async () => {
        calls++;
        return Response.json({});
      },
      { preconnect: async () => {} },
    ) as typeof fetch,
  });
  // SAFETY: malformed values intentionally test the runtime input boundary.
  await expect(client.calendarQuery(null as never)).rejects.toThrow();
  await expect(
    // SAFETY: an unknown field intentionally tests the strict runtime input boundary.
    client.calendarQuery({ start: "2026-09-15", end: "2026-09-16", extra: true } as never),
  ).rejects.toThrow();
  expect(calls).toBe(0);
});

test("releaseGrants sends the field accepted by the personal-data release route", async () => {
  let request: Request | undefined;
  const client = new PersonalDataClient({
    origin: "https://example.test",
    // SAFETY: this fixture implements the fetch callable contract without network access.
    fetch: Object.assign(
      async (input: string | URL | Request, init?: RequestInit) => {
        request = new Request(input, init);
        return Response.json({ released: 1 });
      },
      { preconnect: async () => {} },
    ) as typeof fetch,
  });
  await client.releaseGrants("thread-1");
  expect(request?.url).toBe("https://example.test/v1/data/grants/release");
  expect(request?.method).toBe("POST");
  expect(await request?.json()).toEqual({ threadId: "thread-1" });
});
test("calendarStatus requests the runtime data-plane status route and parses the result", async () => {
  let requested: string | undefined;
  const client = new PersonalDataClient({
    origin: "https://example.test",
    // SAFETY: fixture implements the platform fetch callable contract.
    fetch: Object.assign(
      async (input: string | URL | Request) => {
        requested = new URL(String(input)).pathname;
        return Response.json({
          googleAvailable: true,
          accounts: [
            {
              id: "google",
              provider: "google",
              label: "richie@example.com",
              status: "reconnect_required",
              lastSyncedAt: null,
              error: "Connect the account again.",
              access: "read",
            },
          ],
        });
      },
      { preconnect: async () => {} },
    ) as typeof fetch,
  });
  const status = await client.calendarStatus();
  expect(requested).toBe("/v1/data/calendar/status");
  expect(status.accounts[0]).toMatchObject({ id: "google", status: "reconnect_required" });
});
test("streaming attachment overflow cancels its reader", async () => {
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      c.enqueue(new Uint8Array(26 * 1024 * 1024));
    },
    cancel() {
      cancelled = true;
    },
  });
  const client = new PersonalDataClient({
    origin: "https://example.test",
    // SAFETY: fixture implements the platform fetch callable contract.
    fetch: Object.assign(async () => new Response(stream), {
      preconnect: async () => {},
    }) as typeof fetch,
  });
  await expect(client.emailAttachment("a", "m", "3")).rejects.toThrow("too large");
  expect(cancelled).toBe(true);
});
test("surfaces a typed server error's message so the tool result can show the reason", async () => {
  const client = new PersonalDataClient({
    origin: "https://example.test",
    // SAFETY: fixture implements the platform fetch callable contract.
    fetch: Object.assign(
      async () =>
        Response.json(
          {
            error: "email_part_not_attachment",
            message: "Part 4 is a message body, not an attachment; read the message instead.",
          },
          { status: 422 },
        ),
      { preconnect: async () => {} },
    ) as typeof fetch,
  });
  await expect(client.emailRead("a", "m")).rejects.toThrow(
    "Personal data request failed (422): Part 4 is a message body, not an attachment; read the message instead.",
  );

  const bareStatus = new PersonalDataClient({
    origin: "https://example.test",
    // SAFETY: fixture implements the platform fetch callable contract.
    fetch: Object.assign(async () => new Response("not json", { status: 500 }), {
      preconnect: async () => {},
    }) as typeof fetch,
  });
  await expect(bareStatus.emailRead("a", "m")).rejects.toThrow(
    "Personal data request failed (500).",
  );
});
test("reads the service report, and null from a personal-data without one", async () => {
  const client = (route: (url: URL) => Response) =>
    new PersonalDataClient({
      origin: "https://example.test",
      token: "runtime-token",
      // SAFETY: fixture implements the platform fetch callable contract.
      fetch: Object.assign(
        async (input: string | URL | Request) =>
          route(new URL(input instanceof Request ? input.url : input)),
        { preconnect: async () => {} },
      ) as typeof fetch,
    });
  const current = client((url) =>
    url.pathname === "/v1/data/services"
      ? Response.json({ credentials: "waiting", mcpRunner: "unreachable" })
      : new Response(null, { status: 500 }),
  );
  expect(await current.services()).toEqual({ credentials: "waiting", mcpRunner: "unreachable" });
  const older = client(() => Response.json({ error: "not_found" }, { status: 404 }));
  expect(await older.services()).toBeNull();
});

test("reads egress placeholders and relays the Codex sign-in", async () => {
  const requests: string[] = [];
  const client = new PersonalDataClient({
    origin: "https://example.test",
    token: "runtime-token",
    // SAFETY: fixture implements the platform fetch callable contract.
    fetch: Object.assign(
      async (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(input instanceof Request ? input.url : input);
        requests.push(`${init?.method ?? "GET"} ${url.pathname}`);
        if (url.pathname === "/v1/data/egress/placeholders")
          return Response.json({
            certificate: "cert",
            placeholders: [{ id: "research", placeholder: "qcp_research" }],
          });
        if (url.pathname === "/v1/data/codex/start")
          return Response.json({
            session_id: "00000000-0000-4000-8000-00000000aaaa",
            user_code: "ABCD-EFGH",
            verification_url: "https://auth.openai.com/device",
            expires_in: 900,
          });
        if (url.pathname.endsWith("/00000000-0000-4000-8000-00000000aaaa"))
          return init?.method === "DELETE"
            ? new Response(null, { status: 204 })
            : Response.json({ status: "pending" });
        if (url.pathname.startsWith("/v1/data/codex/sessions/"))
          return Response.json({ error: "not_found" }, { status: 404 });
        return new Response(null, { status: 204 });
      },
      { preconnect: async () => {} },
    ) as typeof fetch,
  });
  expect(await client.egressPlaceholders()).toEqual({
    certificate: "cert",
    placeholders: [{ id: "research", placeholder: "qcp_research" }],
  });
  const session = await client.codexStart();
  expect(session.user_code).toBe("ABCD-EFGH");
  expect(await client.codexPoll(session.session_id)).toEqual({ status: "pending" });
  expect(await client.codexPoll("00000000-0000-4000-8000-00000000bbbb")).toBeNull();
  await client.codexCancel(session.session_id);
  await client.codexDisconnect();
  await expect(client.codexPoll("not-a-session")).rejects.toThrow();
  expect(requests).toEqual([
    "GET /v1/data/egress/placeholders",
    "POST /v1/data/codex/start",
    "GET /v1/data/codex/sessions/00000000-0000-4000-8000-00000000aaaa",
    "GET /v1/data/codex/sessions/00000000-0000-4000-8000-00000000bbbb",
    "DELETE /v1/data/codex/sessions/00000000-0000-4000-8000-00000000aaaa",
    "POST /v1/data/codex/disconnect",
  ]);
});

test("email submission transports the stable operation and preserves ambiguous delivery outcomes", async () => {
  const input = {
    accountId: "ec045ca1-24af-41d4-9f82-0169019fe142",
    idempotencyKey: "80d54f32-45d8-49f0-8944-b530319e4156",
    from: "owner@example.com",
    to: ["recipient@example.com"],
    subject: "Booking",
    body: "Please confirm.",
    replyToMessageId: "original@example.com",
  };
  let received: Request | undefined;
  const client = new PersonalDataClient({
    origin: "https://example.test",
    token: "runtime-token",
    // SAFETY: fixture implements the platform fetch callable contract.
    fetch: Object.assign(
      async (url: string | URL | Request, init?: RequestInit) => {
        received = new Request(url, init);
        return Response.json({
          status: "unknown",
          messageId: "outbound@example.com",
          accepted: [],
          rejected: [],
          sentCopy: "unknown",
        });
      },
      { preconnect: async () => {} },
    ) as typeof fetch,
  });
  const result = await client.emailSend(input);
  expect(received!.url).toBe(`https://example.test/v1/data/email/accounts/${input.accountId}/send`);
  expect(received!.method).toBe("POST");
  expect(received!.headers.get("authorization")).toBe("Bearer runtime-token");
  expect(await received!.json()).toEqual(input);
  expect(result.status).toBe("unknown");
  expect(result.sentCopy).toBe("unknown");
});

test("Fastmail account discovery preserves provider identities and wildcard domains", async () => {
  const account = {
    id: "ec045ca1-24af-41d4-9f82-0169019fe142",
    provider: "fastmail",
    connection: "jmap",
    email: "mailbox-login@example.com",
    role: "user",
    sendingIdentities: ["sender@other.example", "*@example.org"],
    status: "ready",
    lastSyncedAt: null,
    messageCount: 0,
    error: null,
  };
  const client = new PersonalDataClient({
    origin: "https://personal-data.test",
    // SAFETY: fixture implements fetch at the personal-data HTTP boundary.
    fetch: Object.assign(async () => Response.json({ available: true, accounts: [account] }), {
      preconnect: async () => {},
    }) as typeof fetch,
  });
  const result = await client.emailAccounts();
  expect(result.accounts[0]).toMatchObject({
    connection: "jmap",
    sendingIdentities: ["sender@other.example", "*@example.org"],
  });
  expect(result.accounts[0]!.sendingIdentities).not.toContain(account.email);
});
test("reads the connected personal repository and rejects malformed answers", async () => {
  let request: Request | undefined;
  const bodies: unknown[] = [
    { connected: false },
    { connected: true, owner: "richard", name: "quiet-assistant" },
    { connected: true, owner: "richard" },
  ];
  const client = new PersonalDataClient({
    origin: "https://example.test",
    token: "runtime-token",
    // SAFETY: this fixture implements the fetch callable contract without network access.
    fetch: Object.assign(
      async (input: string | URL | Request, init?: RequestInit) => {
        request = new Request(input, init);
        return Response.json(bodies.shift());
      },
      { preconnect: async () => {} },
    ) as typeof fetch,
  });
  expect(await client.githubPersonalRepository()).toEqual({ connected: false });
  expect(request?.url).toBe("https://example.test/v1/data/github/personal-repository");
  expect(request?.headers.get("authorization")).toBe("Bearer runtime-token");
  expect(await client.githubPersonalRepository()).toEqual({
    connected: true,
    owner: "richard",
    name: "quiet-assistant",
  });
  await expect(client.githubPersonalRepository()).rejects.toThrow();
});

test("browser login calls use the runtime token and never ask for a password listing", async () => {
  const seen: { url: string; authorization: string | null }[] = [];
  const client = new PersonalDataClient({
    origin: "https://example.test",
    token: "runtime-token",
    // SAFETY: this fixture implements the fetch callable contract without network access.
    fetch: Object.assign(
      async (input: string | URL | Request, init?: RequestInit) => {
        const request = new Request(input, init);
        seen.push({ url: request.url, authorization: request.headers.get("authorization") });
        if (request.url.endsWith("/password")) return Response.json({ password: "pw" });
        return Response.json({ logins: [] });
      },
      { preconnect: async () => {} },
    ) as typeof fetch,
  });
  expect(await client.browserLogins()).toEqual([]);
  expect(await client.browserLoginPassword("login-1", "rev-1")).toBe("pw");
  expect(seen).toEqual([
    { url: "https://example.test/v1/data/browser-logins", authorization: "Bearer runtime-token" },
    {
      url: "https://example.test/v1/data/browser-logins/login-1/revisions/rev-1/password",
      authorization: "Bearer runtime-token",
    },
  ]);
});
