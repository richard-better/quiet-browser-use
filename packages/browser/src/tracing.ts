/**
 * The spans the browser reports, for a host that traces its work. Without a tracer the browser
 * records no spans; each result's `timing` still lists its stages.
 *
 * The browser starts a `browser.tool` span around each tool call, with the attribute `operation`
 * (the tool's name), and a `browser.stage` span around each stage of it (`stage`: acquisition,
 * navigation, observation and so on), started inside the tool span's `with`. A failed span gets a
 * fixed `browser.error.kind` label; page addresses and content never reach an attribute.
 */
export type TraceOutcome = "ok" | "error" | "cancelled";
export type TraceAttributes = Readonly<Record<string, string | number | boolean>>;

export type TraceSpan = {
  /** Runs `operation` with this span as the parent of the spans started inside it. */
  with<T>(operation: () => T): T;
  attributes(attributes: TraceAttributes): void;
  end(outcome: TraceOutcome): void;
};

export type Tracer = {
  /** Starts a span under the current parent: the enclosing span's `with`, or a remote parent. */
  start(name: string, attributes?: TraceAttributes): TraceSpan;
  /**
   * Runs `operation` with the W3C `traceparent` an authenticated request carried as its parent,
   * so the browser's spans join the caller's trace.
   */
  withRemoteParent<T>(traceparent: string, operation: () => T): T;
};
