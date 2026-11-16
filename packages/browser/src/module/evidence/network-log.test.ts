import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import type { Page, Request } from "patchright";
import {
  NetworkLog,
  isSensitiveHeader,
  redactHeaderValue,
  redactUrl,
  secretForms,
} from "./network-log";
import { defaultScrubber } from "../../scrubber";

type Timing = ReturnType<Request["timing"]>;
type FakeResponse = ReturnType<typeof fakeResponse>;
/** The log's running byte total, which the cap test reads before an export trims the log. */
type RetainedBytes = { bytes: number };

function timing(startTime: number): Timing {
  return {
    startTime,
    domainLookupStart: 0,
    domainLookupEnd: 2,
    connectStart: 2,
    secureConnectionStart: 4,
    connectEnd: 6,
    requestStart: 7,
    responseStart: 12,
    responseEnd: 15,
  };
}

interface FakeRequest {
  url(): string;
  method(): string;
  redirectedFrom(): FakeRequest | null;
  resourceType(): string;
  allHeaders(): Promise<Record<string, string>>;
  timing(): Timing;
  sizes(): Promise<{ responseBodySize: number }>;
  failure(): { errorText: string } | null;
}

function fakeRequest(
  url: string,
  headers: Record<string, string> = {},
  startTime = 0,
): FakeRequest {
  return {
    url: () => url,
    method: () => "GET",
    redirectedFrom: () => null,
    resourceType: () => "document",
    allHeaders: async () => headers,
    timing: () => timing(startTime),
    sizes: async () => ({ responseBodySize: 42 }),
    failure: () => null,
  };
}

function fakeResponse(request: FakeRequest, status: number, headers: Record<string, string>) {
  return {
    request: () => request,
    status: () => status,
    statusText: () => (status === 302 ? "Found" : "OK"),
    allHeaders: async () => headers,
  };
}

type FakeEvent = "request" | "response" | "requestfinished" | "requestfailed";

/** A page stand-in: the four events the log subscribes to, emitted by the test. */
function fakePage() {
  const emitter = new EventEmitter();
  // SAFETY: attach calls only on and off, which EventEmitter provides; no other Page member is read.
  // oxlint-disable-next-line anti-slop/no-chained-type-assertions -- EventEmitter stands in for Page.
  const page = emitter as unknown as Page;
  const emit = (event: FakeEvent, value: FakeRequest | FakeResponse) => {
    emitter.emit(event, value);
  };
  return { page, emit };
}

/** Lets the sanitizing steps queued by the emitted events run. */
function settle(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

test("authorization and cookie headers are redacted by name", () => {
  const forms: string[] = [];
  assert.equal(
    redactHeaderValue(
      "Authorization",
      "Bearer abcdefghijklmnop",
      "https://a.example/",
      forms,
      defaultScrubber,
    ),
    "[redacted]",
  );
  assert.equal(
    redactHeaderValue("Cookie", "sid=s3cret", "https://a.example/", forms, defaultScrubber),
    "[redacted]",
  );
  assert.equal(
    redactHeaderValue(
      "Set-Cookie",
      "sid=s3cret; Path=/",
      "https://a.example/",
      forms,
      defaultScrubber,
    ),
    "[redacted]",
  );
  assert.equal(
    redactHeaderValue("X-Api-Key", "plain", "https://a.example/", forms, defaultScrubber),
    "[redacted]",
  );
  assert.equal(
    redactHeaderValue("X-Session-Id", "plain", "https://a.example/", forms, defaultScrubber),
    "[redacted]",
  );
  assert.equal(
    redactHeaderValue("Accept", "text/html", "https://a.example/", forms, defaultScrubber),
    "text/html",
  );
});

test("sensitive header names match by part as well as by exact name", () => {
  for (const name of [
    "x-auth-user",
    "x-access-token",
    "client-secret",
    "x-session",
    "idempotency-key",
  ]) {
    assert.equal(isSensitiveHeader(name), true, name);
  }
  assert.equal(isSensitiveHeader("content-type"), false);
  assert.equal(isSensitiveHeader("location"), false);
});

test("a relative location is resolved against the request, then its code is redacted", () => {
  const value = redactHeaderValue(
    "Location",
    "/callback?code=abc123",
    "https://app.example/start",
    [],
    defaultScrubber,
  );
  assert.equal(value, "https://app.example/callback?code=[redacted]");
  assert.equal(
    redactHeaderValue(
      "refresh",
      "5; url=/next?token=tok_abcdefghijklmnopqrstuv",
      "https://app.example/x",
      [],
      defaultScrubber,
    ),
    "5; url=https://app.example/next?token=[redacted]",
  );
  assert.equal(
    redactHeaderValue(
      "link",
      "</n?code=abc123>; rel=next",
      "https://app.example/x",
      [],
      defaultScrubber,
    ),
    "<https://app.example/n?code=[redacted]>; rel=next",
  );
  assert.equal(
    redactHeaderValue("origin", "null", "https://app.example/x", [], defaultScrubber),
    "null",
  );
});

test("a known password in an innocuous query parameter is redacted in every encoded form", () => {
  const secret = "p@ss word!";
  const forms = secretForms([secret]);
  const base64 = Buffer.from(secret).toString("base64");
  const base64Url = base64.replace(/\+/gu, "-").replace(/\//gu, "_").replace(/=+$/u, "");
  const variants = [
    secret,
    encodeURIComponent(secret),
    encodeURI(secret),
    encodeURIComponent(secret).replace(/%20/gu, "+"),
    base64,
    base64Url,
  ];
  for (const variant of variants) {
    const url = redactUrl(
      `https://search.example/find?q=${variant}&page=2`,
      "https://search.example/",
      forms,
      defaultScrubber,
    );
    assert.equal(url.includes(variant), false, `${variant} leaked in ${url}`);
    assert.ok(url.includes("page=2"), url);
  }
});

test("a known secret is redacted in the strict and form encodings a page may use", () => {
  // `!'()*` stay raw in encodeURIComponent, and URLSearchParams writes a space as `+`.
  for (const secret of ["Hunter2!(x)", "it's mine"]) {
    const forms = secretForms([secret]);
    const encodings = [
      encodeURIComponent(secret).replace(
        /[!'()*]/gu,
        (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
      ),
      new URLSearchParams({ v: secret }).toString().replace(/^v=/u, ""),
      encodeURIComponent(secret),
      encodeURIComponent(secret).replace(/%[0-9A-F]{2}/gu, (escape) => escape.toLowerCase()),
      encodeURIComponent(secret).replace(/%20/gu, "+"),
    ];
    for (const encoding of encodings) {
      const url = redactUrl(
        `https://search.example/find?q=${encoding}&page=2`,
        "https://a/",
        forms,
        defaultScrubber,
      );
      assert.equal(url.includes(encoding), false, `${encoding} leaked in ${url}`);
      assert.ok(url.includes("page=2"), url);
    }
  }
  assert.ok(secretForms(["Hunter2!(x)"]).includes("Hunter2%21%28x%29"));
  assert.ok(secretForms(["it's mine"]).includes("it%27s+mine"));
  assert.ok(secretForms(["it's mine"]).includes("it%27s%20mine"));
});

test("a known secret mixed across encodings in one piece is redacted by decoding it", () => {
  const forms = secretForms(["Hunter2!(x)"]);
  assert.equal(
    redactUrl("https://a.example/p?q=Hunter2%21(x)", "https://a.example/", forms, defaultScrubber),
    "https://a.example/p?q=[redacted]",
  );
  assert.equal(
    redactUrl(
      "https://a.example/Hunter2%21%28x%29/next",
      "https://a.example/",
      forms,
      defaultScrubber,
    ),
    "https://a.example/[redacted]/next",
  );
});

test("a known secret in a referer header is redacted in the encoded forms", () => {
  const forms = secretForms(["Hunter2!(x)", "it's mine"]);
  assert.equal(
    redactHeaderValue(
      "referer",
      "https://search.example/find?q=Hunter2%21%28x%29&t=it%27s+mine",
      "https://search.example/",
      forms,
      defaultScrubber,
    ),
    "https://search.example/find?q=[redacted]&t=[redacted]",
  );
});

test("a known secret that straddles the header cut leaves no prefix behind", () => {
  const forms = secretForms(["hunter2-pass"]);
  const value = redactHeaderValue(
    "x-trace",
    `${"a".repeat(4_090)}hunter2-pass`,
    "https://a.example/",
    forms,
    defaultScrubber,
  );
  assert.ok(value.endsWith("[truncated]"));
  assert.equal(value.includes("hunte"), false, "a secret prefix survived the cut");
});

test("a known secret that straddles the URL cut leaves no prefix behind", () => {
  const forms = secretForms(["hunter2-pass"]);
  // The pad is a path, which the scrubber leaves alone. The secret starts at character 8,190, so the
  // old cut at 8,192 kept its first two characters.
  const url = redactUrl(
    `https://app.example/${"ab/".repeat(2_723)}ahunter2-pass`,
    "https://app.example/",
    forms,
    defaultScrubber,
  );
  assert.ok(url.endsWith("[truncated]"));
  assert.equal(url.includes("hu"), false, "a secret prefix survived the cut");
});

test("a known secret shorter than four characters is not used", () => {
  assert.deepEqual(secretForms(["abc"]), []);
});

test("a non-URL header's known secret is redacted, base64 included", () => {
  const forms = secretForms(["hunter2-pass"]);
  const encoded = Buffer.from("hunter2-pass").toString("base64");
  assert.equal(
    redactHeaderValue(
      "x-trace",
      `user=hunter2-pass;b=${encoded}`,
      "https://a.example/",
      forms,
      defaultScrubber,
    ),
    "user=[redacted];b=[redacted]",
  );
});

test("the log keeps no cookie or secret text in its HAR", async () => {
  const log = new NetworkLog(() => ["hunter2-pass"], { scrubber: defaultScrubber });
  const { page, emit } = fakePage();
  log.attach(page, () => 0);
  const request = fakeRequest("https://app.example/start?q=hunter2-pass", {
    authorization: "Bearer abcdefghijklmnop",
    cookie: "sid=s3cret",
    accept: "text/html",
  });
  emit("request", request);
  emit(
    "response",
    fakeResponse(request, 302, {
      location: "/callback?code=abc123",
      "set-cookie": "sid=s3cret; Path=/",
    }),
  );
  emit("requestfinished", request);
  await settle();

  const text = JSON.stringify(log.toHar().log.entries);
  for (const leaked of ["abc123", "s3cret", "hunter2-pass", "abcdefghijklmnop"]) {
    assert.equal(text.includes(leaked), false, `${leaked} leaked`);
  }
  const [entry] = log.toHar().log.entries;
  assert.ok(entry);
  assert.equal(entry.request.url, "https://app.example/start?q=[redacted]");
  assert.deepEqual(entry.request.queryString, [{ name: "q", value: "[redacted]" }]);
  assert.equal(entry.response.redirectURL, "https://app.example/callback?code=[redacted]");
  assert.deepEqual(
    entry.request.headers.find((header) => header.name === "authorization"),
    { name: "authorization", value: "[redacted]" },
  );
});

test("a failure text carrying a known secret is redacted", async () => {
  const log = new NetworkLog(() => ["hunter2-pass"], { scrubber: defaultScrubber });
  const { page, emit } = fakePage();
  log.attach(page, () => 0);
  const request = {
    ...fakeRequest("https://app.example/x"),
    failure: () => ({ errorText: "net::ERR_FAILED for hunter2-pass" }),
  };
  emit("request", request);
  emit("requestfailed", request);
  await settle();
  const [entry] = log.toHar().log.entries;
  assert.equal(entry?._error, "net::ERR_FAILED for [redacted]");
});

test("the HAR has the 1.2 envelope, timings, empty cookies and no bodies", async () => {
  const log = new NetworkLog(() => [], { scrubber: defaultScrubber, now: () => 1_000 });
  const { page, emit } = fakePage();
  log.attach(page, () => 0);
  const request = fakeRequest("https://app.example/page?n=1", {}, 1_000);
  emit("request", request);
  emit("response", fakeResponse(request, 200, { "content-type": "text/html" }));
  emit("requestfinished", request);
  await settle();

  const har = log.toHar(1_000);
  assert.equal(har.log.version, "1.2");
  assert.deepEqual(har.log.creator, { name: "Quiet", version: "1" });
  assert.deepEqual(har.log.pages, []);
  assert.match(har.log.comment, /0 dropped/u);
  const [entry] = har.log.entries;
  assert.ok(entry);
  assert.equal(entry.startedDateTime, new Date(1_000).toISOString());
  assert.deepEqual(entry.request.cookies, []);
  assert.deepEqual(entry.response.cookies, []);
  assert.equal("postData" in entry.request, false);
  assert.equal("text" in entry.response.content, false);
  assert.deepEqual(entry.timings, {
    blocked: -1,
    dns: 2,
    connect: 4,
    ssl: 2,
    send: 1,
    wait: 5,
    receive: 3,
  });
  assert.equal(entry.time, 17);
  assert.equal(entry.response.status, 200);
  assert.equal(entry.response.content.mimeType, "text/html");
  assert.equal(entry.response.bodySize, 42);
  assert.equal("_pending" in entry, false);
});

test("requests still in flight appear marked pending", async () => {
  const log = new NetworkLog(() => [], { scrubber: defaultScrubber });
  const { page, emit } = fakePage();
  log.attach(page, () => 0);
  emit("request", fakeRequest("https://app.example/slow"));
  await settle();
  const [entry] = log.toHar().log.entries;
  assert.equal(entry?._pending, true);
  assert.equal(entry?.response.status, 0);
});

test("entries older than 60 s are not exported", async () => {
  let clock = 0;
  const log = new NetworkLog(() => [], { scrubber: defaultScrubber, now: () => clock });
  const { page, emit } = fakePage();
  log.attach(page, () => 0);
  const old = fakeRequest("https://app.example/old");
  emit("request", old);
  emit("requestfinished", old);
  await settle();
  clock = 40_000;
  const recent = fakeRequest("https://app.example/recent");
  emit("request", recent);
  emit("requestfinished", recent);
  await settle();

  const urls = (now: number) => log.toHar(now).log.entries.map((entry) => entry.request.url);
  assert.deepEqual(urls(59_999), ["https://app.example/old", "https://app.example/recent"]);
  assert.deepEqual(urls(60_001), ["https://app.example/recent"]);
  assert.deepEqual(urls(100_001), []);
});

test("the entry cap drops the oldest entries and says so in the comment", () => {
  const log = new NetworkLog(() => [], { scrubber: defaultScrubber });
  const { page, emit } = fakePage();
  log.attach(page, () => 0);
  for (let index = 0; index < 2_003; index += 1) {
    emit("request", fakeRequest(`https://app.example/${index}`));
  }
  const har = log.toHar();
  assert.equal(har.log.entries.length, 2_000);
  assert.equal(har.log.entries[0]?.request.url, "https://app.example/3");
  assert.match(har.log.comment, /3 dropped/u);
});

test("the byte cap keeps the retained text under 2 MiB", () => {
  const log = new NetworkLog(() => [], { scrubber: defaultScrubber });
  const { page, emit } = fakePage();
  log.attach(page, () => 0);
  // Slashes keep each URL under the 8 KiB input bound while 400 of them exceed the 2 MiB cap.
  const padding = "ab/".repeat(2_700);
  for (let index = 0; index < 400; index += 1) {
    emit("request", fakeRequest(`https://app.example/${index}?x=${padding}`));
  }
  const har = log.toHar();
  const entries = har.log.entries;
  assert.ok(entries.length < 400 && entries.length > 0, `kept ${entries.length}`);
  const bytes = entries.reduce((sum, entry) => sum + entry.request.url.length, 0);
  assert.ok(bytes <= 2 * 1024 * 1024, `kept ${bytes} bytes`);
  assert.match(har.log.comment, new RegExp(`${400 - entries.length} dropped`, "u"));
});

test("header values are truncated to 4 KiB after redaction", async () => {
  const log = new NetworkLog(() => [], { scrubber: defaultScrubber });
  const { page, emit } = fakePage();
  log.attach(page, () => 0);
  const request = fakeRequest("https://app.example/x", { "x-big": "a1".repeat(5_000) });
  emit("request", request);
  emit("requestfinished", request);
  await settle();
  const [entry] = log.toHar().log.entries;
  const value = entry?.request.headers.find((header) => header.name === "x-big")?.value ?? "";
  assert.ok(value.startsWith("a1a1"));
  assert.ok(value.length <= 4_096 + "[truncated]".length);
  assert.ok(value.endsWith("[truncated]"));
});

test("an entry started under an old epoch is discarded when it completes", async () => {
  let epoch = 1;
  const log = new NetworkLog(() => [], { scrubber: defaultScrubber });
  const { page, emit } = fakePage();
  log.attach(page, () => epoch);
  const stale = fakeRequest("https://app.example/stale");
  emit("request", stale);
  epoch = 2;
  emit("requestfinished", stale);
  const fresh = fakeRequest("https://app.example/fresh");
  emit("request", fresh);
  emit("requestfinished", fresh);
  await settle();
  assert.deepEqual(
    log.toHar().log.entries.map((entry) => entry.request.url),
    ["https://app.example/fresh"],
  );
});

test("a completed entry is not exported once its epoch has moved on", async () => {
  let epoch = 1;
  const log = new NetworkLog(() => [], { scrubber: defaultScrubber });
  const { page, emit } = fakePage();
  log.attach(page, () => epoch);
  const request = fakeRequest("https://app.example/done");
  emit("request", request);
  emit("requestfinished", request);
  await settle();
  assert.equal(log.toHar().log.entries.length, 1);
  epoch = 2;
  assert.deepEqual(log.toHar().log.entries, []);
});

test("clear drops the log and events after detach are not recorded", async () => {
  const log = new NetworkLog(() => [], { scrubber: defaultScrubber });
  const { page, emit } = fakePage();
  const detach = log.attach(page, () => 0);
  const request = fakeRequest("https://app.example/one");
  emit("request", request);
  emit("requestfinished", request);
  await settle();
  log.clear();
  assert.deepEqual(log.toHar().log.entries, []);

  detach();
  emit("request", fakeRequest("https://app.example/two"));
  assert.deepEqual(log.toHar().log.entries, []);
});

test("a redirect of a request started under an old epoch is not exported", async () => {
  let epoch = 1;
  const log = new NetworkLog(() => [], { scrubber: defaultScrubber });
  const { page, emit } = fakePage();
  log.attach(page, () => epoch);
  const first = fakeRequest("https://app.example/start");
  emit("request", first);
  // Owner control or credential entry clears the log while the request is still in flight.
  epoch = 2;
  log.clear();
  const redirect = {
    ...fakeRequest("https://app.example/callback?code=abc123"),
    redirectedFrom: () => first,
  };
  emit("request", redirect);
  emit("requestfinished", redirect);
  await settle();
  assert.deepEqual(log.toHar().log.entries, []);
});
test("a refresh header with spaces, upper case and quotes around its URL is redacted", () => {
  const origin = "https://app.example/x";
  assert.equal(
    redactHeaderValue("refresh", "0; URL = /next?code=short-secret", origin, [], defaultScrubber),
    "0; URL = https://app.example/next?code=[redacted]",
  );
  assert.equal(
    redactHeaderValue("Refresh", "0; url='/next?code=short-secret'", origin, [], defaultScrubber),
    "0; url='https://app.example/next?code=[redacted]'",
  );
  assert.equal(
    redactHeaderValue("refresh", '0;url = "/next?code=short-secret"', origin, [], defaultScrubber),
    '0;url = "https://app.example/next?code=[redacted]"',
  );
});

test("a URL-bearing header or link target that cannot be parsed is redacted whole", () => {
  const origin = "https://app.example/x";
  assert.equal(
    redactHeaderValue("location", "http://[bad?code=short", origin, [], defaultScrubber),
    "[redacted]",
  );
  assert.equal(
    redactHeaderValue("link", "<http://[bad?code=short>; rel=next", origin, [], defaultScrubber),
    "<[redacted]>; rel=next",
  );
  assert.equal(
    redactHeaderValue("refresh", "0; url=http://[bad?code=short", origin, [], defaultScrubber),
    "0; url=[redacted]",
  );
});
test("the request log's byte cap holds when headers arrive after the request", async () => {
  const log = new NetworkLog(() => [], { scrubber: defaultScrubber });
  const { page, emit } = fakePage();
  log.attach(page, () => 0);
  // Each request is small when it starts; its large headers arrive later, asynchronously.
  for (let index = 0; index < 600; index += 1) {
    const request = fakeRequest(`https://app.example/${index}`, { "x-big": "a".repeat(8_000) });
    emit("request", request);
    emit("response", fakeResponse(request, 200, { "x-big": "b".repeat(8_000) }));
  }
  await settle();
  // Read before any export: an export trims, which would hide memory held between exports.
  // SAFETY: the log keeps `bytes` as its running total, so the cast reads that field alone.
  // oxlint-disable-next-line anti-slop/no-chained-type-assertions -- reads the private byte total.
  const { bytes } = log as unknown as RetainedBytes;
  assert.ok(bytes <= 2 * 1024 * 1024, `retained ${bytes} bytes`);
});
