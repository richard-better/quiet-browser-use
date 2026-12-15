import type { Page, Request, Response } from "patchright";
import type { Scrubber } from "../../scrubber";

/*
 * The network half of failure evidence: a rolling record of one tab's requests. Every retained
 * string is sanitized when its event is handled, so a saved HAR never holds a credential the
 * page or the agent already had, and never holds the raw Request or Response objects.
 */

const WINDOW_MS = 60_000;
const MAX_ENTRIES = 2_000;
const MAX_BYTES = 2 * 1024 * 1024;
const MAX_HEADER_VALUE = 4_096;
const MAX_URL_LENGTH = 8_192;
const MIN_SECRET_LENGTH = 4;
const REDACTED = "[redacted]";

const SENSITIVE_HEADERS = new Set([
  "authorization",
  "proxy-authorization",
  "cookie",
  "set-cookie",
  "x-api-key",
  "x-csrf-token",
  "x-xsrf-token",
]);
const SENSITIVE_HEADER_PARTS = ["token", "secret", "auth", "session", "key"];
const URL_HEADERS = new Set([
  "location",
  "referer",
  "origin",
  "content-location",
  "refresh",
  "link",
]);

type Timing = ReturnType<Request["timing"]>;

export interface HarHeader {
  name: string;
  value: string;
}

interface Entry {
  /** The epoch function the page was attached with; read again at completion and export. */
  epochOf: () => number;
  epoch: number;
  startedAt: number;
  method: string;
  url: string;
  resourceType: string;
  requestHeaders: HarHeader[];
  status: number;
  statusText: string;
  responseHeaders: HarHeader[];
  timing?: Timing;
  bodySize: number;
  failure?: string;
  completed: boolean;
  dropped: boolean;
  size: number;
}

/**
 * The Request is a key only while it is in flight. The value holds sanitized data alone, and
 * `work` runs each event's sanitizing step in event order.
 */
interface Pending {
  entry: Entry;
  work: Promise<void>;
}

/** Whether a header's value is a credential whatever it contains. */
export function isSensitiveHeader(name: string): boolean {
  const lower = name.toLowerCase();
  return (
    SENSITIVE_HEADERS.has(lower) || SENSITIVE_HEADER_PARTS.some((part) => lower.includes(part))
  );
}

/**
 * Every form a known secret can take inside a URL or header: raw, base64 (standard and URL-safe),
 * and each percent-encoding a page or form might choose, in upper and lower-case hex. Shorter
 * secrets are not used: they match too much text. Longer forms come first so a raw match is
 * replaced before a shorter form inside it. Decoded URL pieces are checked separately.
 */
export function secretForms(secrets: Iterable<string | RegExp>): (string | RegExp)[] {
  const forms = new Set<string>();
  const patterns: RegExp[] = [];
  for (const secret of secrets) {
    if (secret instanceof RegExp) {
      patterns.push(secret);
      continue;
    }
    if (secret.length < MIN_SECRET_LENGTH) continue;
    const base64 = Buffer.from(secret, "utf8").toString("base64");
    forms.add(secret);
    forms.add(base64);
    forms.add(base64.replace(/\+/gu, "-").replace(/\//gu, "_").replace(/=+$/u, ""));
    addEncodings(forms, base64);
    try {
      addEncodings(forms, secret);
    } catch {
      // A lone surrogate cannot be percent-encoded; the raw and base64 forms still apply.
    }
  }
  return [...[...forms].sort((left, right) => right.length - left.length), ...patterns];
}

/** The encodings of `text` a URL or form body can carry, each also with lower-case hex. */
function addEncodings(forms: Set<string>, text: string): void {
  const component = encodeURIComponent(text);
  const encodings = [
    component,
    component.replace(/%20/gu, "+"),
    strictEncode(text),
    strictEncode(text).replace(/~/gu, "%7E").replace(/%20/gu, "+"),
    encodeURI(text),
  ];
  for (const encoding of encodings) {
    forms.add(encoding);
    forms.add(encoding.replace(/%[0-9A-F]{2}/gu, (escape) => escape.toLowerCase()));
  }
}

/** RFC 3986 percent-encoding: `!'()*` are escaped too, which encodeURIComponent leaves alone. */
function strictEncode(text: string): string {
  return encodeURIComponent(text).replace(
    /[!'()*]/gu,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

/** The text with every known secret form replaced. */
export function redactKnownValues(text: string, forms: readonly (string | RegExp)[]): string {
  let result = text;
  for (const form of forms)
    result =
      form instanceof RegExp
        ? result.replace(new RegExp(form, "gu"), REDACTED)
        : result.split(form).join(REDACTED);
  return result;
}

/**
 * An absolute, sanitized URL. A relative value is resolved against the request URL first. Every
 * known value is redacted on the whole URL before it is cut, so a secret across the cut leaves no
 * prefix behind.
 */
export function redactUrl(
  value: string,
  requestUrl: string,
  forms: readonly (string | RegExp)[],
  scrubber: Scrubber,
): string {
  let absolute: string;
  try {
    absolute = new URL(value, requestUrl).href;
  } catch {
    // A value that does not parse may still carry a code, so it is redacted whole.
    return REDACTED;
  }
  return bounded(redactAddress(scrubber.scrubUrl(absolute), forms), MAX_URL_LENGTH);
}

/**
 * Text that names a request's address, such as a failed request's endpoint, with every known
 * secret replaced in whatever encoding the page wrote it into the address.
 */
export function redactAddress(text: string, forms: readonly (string | RegExp)[]): string {
  return redactEncodedPieces(redactKnownValues(text, forms), forms);
}

/**
 * Replaces each piece of a URL whose decoded text holds a known value. A secret can reach the URL
 * in any encoding a page chose, mixed or not, so the decoded text is checked as well as the raw
 * text. A piece is the text between the delimiters `/ ? # & = ;`, which an encoded secret never
 * contains raw.
 */
function redactEncodedPieces(url: string, forms: readonly (string | RegExp)[]): string {
  return url.replace(/[^/?#&=;]+/gu, (piece) => {
    const decoded = decodePiece(piece);
    return redactKnownValues(decoded, forms) === decoded ? piece : REDACTED;
  });
}

/** Decodes the percent-escapes of one piece, reading `+` as a space. A malformed escape stays as it is. */
function decodePiece(piece: string): string {
  return piece.replace(/\+/gu, " ").replace(/(?:%[0-9a-f]{2})+/giu, (run) => {
    try {
      return decodeURIComponent(run);
    } catch {
      return run;
    }
  });
}

/** One header value, sanitized: credential names first, then URLs, then text patterns, then known values. */
export function redactHeaderValue(
  name: string,
  value: string,
  requestUrl: string,
  forms: readonly (string | RegExp)[],
  scrubber: Scrubber,
): string {
  if (isSensitiveHeader(name)) return REDACTED;
  const lower = name.toLowerCase();
  const text = URL_HEADERS.has(lower)
    ? redactUrlHeader(lower, value, requestUrl, forms, scrubber)
    : value;
  return bounded(redactKnownValues(scrubber.scrubText(text), forms), MAX_HEADER_VALUE);
}

function redactUrlHeader(
  lower: string,
  value: string,
  requestUrl: string,
  forms: readonly (string | RegExp)[],
  scrubber: Scrubber,
): string {
  switch (lower) {
    case "refresh": {
      // `5; url=/next` carries a URL after the delay, with any spacing, case or quotes around it.
      const match = /^([^;]*;\s*url\s*=\s*)(['"]?)(.*?)\2$/iu.exec(value);
      if (match && match[3]) {
        return `${match[1]}${match[2]}${redactUrl(match[3], requestUrl, forms, scrubber)}${match[2]}`;
      }
      // A bare delay has nothing to redact; any other value that looks like a URL is redacted whole.
      return /[=/?:]/u.test(value) ? REDACTED : value;
    }
    case "link":
      return value.replace(/<([^<>]*)>/gu, (_, target: string) => {
        return `<${redactUrl(target, requestUrl, forms, scrubber)}>`;
      });
    case "origin":
      // An origin is absolute or the word `null`; resolving `null` would invent a path.
      return value === "null" ? value : redactUrl(value, value, forms, scrubber);
    default:
      return redactUrl(value, requestUrl, forms, scrubber);
  }
}

function sanitizeHeaders(
  headers: Record<string, string>,
  requestUrl: string,
  forms: readonly (string | RegExp)[],
  scrubber: Scrubber,
): HarHeader[] {
  return Object.entries(headers).map(([name, value]) => ({
    name: name.toLowerCase(),
    value: redactHeaderValue(name, value, requestUrl, forms, scrubber),
  }));
}

function bounded(value: string, limit: number): string {
  return value.length > limit ? `${value.slice(0, limit)}[truncated]` : value;
}

function sanitizeText(
  text: string,
  forms: readonly (string | RegExp)[],
  scrubber: Scrubber,
): string {
  return bounded(redactKnownValues(scrubber.scrubText(text), forms), MAX_HEADER_VALUE);
}

function sizeOf(entry: Entry): number {
  let total =
    entry.url.length +
    entry.method.length +
    entry.resourceType.length +
    entry.statusText.length +
    (entry.failure?.length ?? 0);
  for (const header of [...entry.requestHeaders, ...entry.responseHeaders]) {
    total += header.name.length + header.value.length;
  }
  return total;
}

/**
 * Playwright's timings are milliseconds from the request start, -1 when unknown. HAR wants
 * blocked, dns, connect and ssl as -1 when not applicable and send, wait and receive as numbers.
 */
function harTimings(timing: Timing | undefined) {
  if (!timing) return { blocked: -1, dns: -1, connect: -1, ssl: -1, send: 0, wait: 0, receive: 0 };
  const span = (from: number, to: number) => (from >= 0 && to >= from ? to - from : -1);
  const nonNegative = (value: number) => Math.max(0, value);
  const sendStart = Math.max(timing.connectEnd, timing.domainLookupEnd, 0);
  return {
    blocked: -1,
    dns: span(timing.domainLookupStart, timing.domainLookupEnd),
    connect: span(timing.connectStart, timing.connectEnd),
    ssl: span(timing.secureConnectionStart, timing.connectEnd),
    send: nonNegative(span(sendStart, timing.requestStart)),
    wait: nonNegative(span(timing.requestStart, timing.responseStart)),
    receive: nonNegative(span(timing.responseStart, timing.responseEnd)),
  };
}

function queryString(url: string): HarHeader[] {
  try {
    return [...new URL(url).searchParams].map(([name, value]) => ({ name, value }));
  } catch {
    return [];
  }
}

function toHarEntry(entry: Entry): HarEntry {
  const timings = harTimings(entry.timing);
  const time = Object.values(timings).reduce((sum, value) => sum + Math.max(0, value), 0);
  const mimeType =
    entry.responseHeaders.find((header) => header.name === "content-type")?.value ?? "x-unknown";
  const location = entry.responseHeaders.find((header) => header.name === "location");
  const har: HarEntry = {
    startedDateTime: new Date(entry.startedAt).toISOString(),
    time,
    request: {
      method: entry.method,
      url: entry.url,
      httpVersion: "unknown",
      cookies: [],
      headers: entry.requestHeaders,
      queryString: queryString(entry.url),
      headersSize: -1,
      bodySize: -1,
    },
    response: {
      status: entry.status,
      statusText: entry.statusText,
      httpVersion: "unknown",
      cookies: [],
      headers: entry.responseHeaders,
      content: { size: Math.max(0, entry.bodySize), mimeType },
      redirectURL: location?.value ?? "",
      headersSize: -1,
      bodySize: entry.bodySize,
    },
    cache: {},
    timings,
    _resourceType: entry.resourceType,
  };
  if (entry.failure !== undefined) har._error = entry.failure;
  if (!entry.completed) har._pending = true;
  return har;
}

export interface HarEntry {
  startedDateTime: string;
  time: number;
  request: {
    method: string;
    url: string;
    httpVersion: string;
    cookies: [];
    headers: HarHeader[];
    queryString: HarHeader[];
    headersSize: number;
    bodySize: number;
  };
  response: {
    status: number;
    statusText: string;
    httpVersion: string;
    cookies: [];
    headers: HarHeader[];
    content: { size: number; mimeType: string };
    redirectURL: string;
    headersSize: number;
    bodySize: number;
  };
  cache: Record<string, never>;
  timings: ReturnType<typeof harTimings>;
  _resourceType: string;
  _error?: string;
  _pending?: true;
}

export interface HarFile {
  log: {
    version: "1.2";
    creator: { name: "Quiet"; version: "1" };
    pages: [];
    entries: HarEntry[];
    comment: string;
  };
}

/**
 * One log per tab, holding the last 60 s of its requests as sanitized entries.
 *
 * Epochs belong to the caller. `attach` takes a function that returns the tab's current epoch;
 * the recorder increments its counter whenever it pauses or clears (credential entry, owner
 * control). An entry records the epoch it started under and is discarded if it completes or is
 * exported under another one, so nothing from before a pause lands in a later export. `clear`
 * drops everything at once.
 */
export class NetworkLog {
  private readonly secrets: () => Iterable<string | RegExp>;
  private readonly now: () => number;
  private readonly scrubber: Scrubber;
  private readonly entries: Entry[] = [];
  private readonly pending = new Map<Request, Pending>();
  /**
   * The epoch each request started under. It lives on the Request, not in the log's entries, so
   * `clear` does not forget it: a redirect of a request that started before a pause still has it.
   */
  private readonly startEpochs = new WeakMap<Request, number>();
  private limitDrops: number[] = [];
  private bytes = 0;

  constructor(
    secrets: () => Iterable<string | RegExp>,
    options: { scrubber: Scrubber; now?: () => number },
  ) {
    this.secrets = secrets;
    this.scrubber = options.scrubber;
    this.now = options.now ?? Date.now;
  }

  /** Records the page's requests until the returned function is called. */
  attach(page: Page, epoch: () => number): () => void {
    const onRequest = (request: Request) => this.start(request, epoch);
    const onResponse = (response: Response) => this.respond(response);
    const onFinished = (request: Request) => this.finish(request);
    const onFailed = (request: Request) => this.fail(request);
    page.on("request", onRequest);
    page.on("response", onResponse);
    page.on("requestfinished", onFinished);
    page.on("requestfailed", onFailed);
    return () => {
      page.off("request", onRequest);
      page.off("response", onResponse);
      page.off("requestfinished", onFinished);
      page.off("requestfailed", onFailed);
    };
  }

  /** Drops every entry; requests still in flight are not recorded when they finish. */
  clear(): void {
    for (const entry of this.entries) entry.dropped = true;
    this.entries.length = 0;
    this.pending.clear();
    this.limitDrops = [];
    this.bytes = 0;
  }

  /**
   * A HAR 1.2 file of the last 60 s under the current epoch. Requests still in flight appear
   * with `_pending`. Exporting prunes stale and expired entries, so it changes the log.
   */
  toHar(now: number = this.now()): HarFile {
    for (const entry of this.entries.slice()) {
      if (entry.epoch !== entry.epochOf()) this.discard(entry);
    }
    this.trim(now);
    const dropped = this.limitDrops.length;
    return {
      log: {
        version: "1.2",
        creator: { name: "Quiet", version: "1" },
        pages: [],
        entries: this.entries.map(toHarEntry),
        comment: `Requests from the last 60 s; ${dropped} dropped by the entry or size limits.`,
      },
    };
  }

  private forms(): (string | RegExp)[] {
    return secretForms(this.secrets());
  }

  private start(request: Request, epoch: () => number): void {
    const requestUrl = request.url();
    const entry: Entry = {
      epochOf: epoch,
      epoch: this.startEpochOf(request, epoch),
      startedAt: this.now(),
      method: request.method(),
      url: redactUrl(requestUrl, requestUrl, this.forms(), this.scrubber),
      resourceType: request.resourceType(),
      requestHeaders: [],
      status: 0,
      statusText: "",
      responseHeaders: [],
      bodySize: -1,
      completed: false,
      dropped: false,
      size: 0,
    };
    const headers = request.allHeaders().catch((): Record<string, string> => ({}));
    const record: Pending = { entry, work: Promise.resolve() };
    this.pending.set(request, record);
    this.entries.push(entry);
    this.measure(entry);
    this.enqueue(record, async () => {
      entry.requestHeaders = sanitizeHeaders(
        await headers,
        requestUrl,
        this.forms(),
        this.scrubber,
      );
      this.measure(entry);
    });
    this.trim(entry.startedAt);
  }

  /** A redirect belongs to the chain it came from, so it takes the epoch of the chain's first request. */
  private startEpochOf(request: Request, epoch: () => number): number {
    let first = request;
    for (let previous = first.redirectedFrom(); previous; previous = first.redirectedFrom()) {
      first = previous;
    }
    const startEpoch = this.startEpochs.get(first) ?? epoch();
    this.startEpochs.set(request, startEpoch);
    return startEpoch;
  }

  private respond(response: Response): void {
    const request = response.request();
    const record = this.pending.get(request);
    if (!record) return;
    const requestUrl = request.url();
    const status = response.status();
    const statusText = response.statusText();
    const headers = response.allHeaders().catch((): Record<string, string> => ({}));
    this.enqueue(record, async () => {
      const { entry } = record;
      const forms = this.forms();
      entry.status = status;
      entry.statusText = sanitizeText(statusText, forms, this.scrubber);
      entry.responseHeaders = sanitizeHeaders(await headers, requestUrl, forms, this.scrubber);
      this.measure(entry);
    });
  }

  private finish(request: Request): void {
    const record = this.pending.get(request);
    if (!record) return;
    this.pending.delete(request);
    const timing = request.timing();
    const body = request.sizes().then(
      (sizes) => sizes.responseBodySize,
      () => -1,
    );
    this.enqueue(record, async () => {
      record.entry.bodySize = await body;
      this.complete(record.entry, timing);
    });
  }

  private fail(request: Request): void {
    const record = this.pending.get(request);
    if (!record) return;
    this.pending.delete(request);
    const timing = request.timing();
    const failure = request.failure()?.errorText ?? "request failed";
    this.enqueue(record, async () => {
      record.entry.failure = sanitizeText(failure, this.forms(), this.scrubber);
      this.complete(record.entry, timing);
    });
  }

  private complete(entry: Entry, timing: Timing): void {
    if (entry.dropped) return;
    if (entry.epoch !== entry.epochOf()) {
      this.discard(entry);
      return;
    }
    entry.completed = true;
    entry.timing = timing;
    this.measure(entry);
    this.trim(this.now());
  }

  /** Runs one event's step after the previous step of the same request. Evidence never fails a page. */
  private enqueue(record: Pending, step: () => Promise<void>): void {
    record.work = record.work.then(step).catch(() => undefined);
  }

  /** Counts the entry's size. Headers arrive after the request, so every update checks the caps. */
  private measure(entry: Entry): void {
    if (entry.dropped) return;
    const size = sizeOf(entry);
    this.bytes += size - entry.size;
    entry.size = size;
    if (this.bytes > MAX_BYTES || this.entries.length > MAX_ENTRIES) this.trim(this.now());
  }

  private discard(entry: Entry): void {
    if (entry.dropped) return;
    entry.dropped = true;
    this.bytes -= entry.size;
    const index = this.entries.indexOf(entry);
    if (index >= 0) this.entries.splice(index, 1);
  }

  /** Drops the oldest entries past the window or over a limit, and drop records past the window. */
  private trim(now: number): void {
    const cutoff = now - WINDOW_MS;
    this.limitDrops = this.limitDrops.filter((at) => at >= cutoff);
    while (this.entries.length > 0) {
      const oldest = this.entries[0];
      if (!oldest) break;
      const expired = oldest.startedAt < cutoff;
      const overLimit = this.entries.length > MAX_ENTRIES || this.bytes > MAX_BYTES;
      if (!expired && !overLimit) break;
      this.discard(oldest);
      if (!expired) this.limitDrops.push(oldest.startedAt);
    }
    for (const [request, record] of this.pending) {
      if (record.entry.dropped) this.pending.delete(request);
    }
    // Requests that never finish would otherwise pin their Request objects for the tab's life.
    for (const request of this.pending.keys()) {
      if (this.pending.size <= MAX_ENTRIES) break;
      this.pending.delete(request);
    }
  }
}
