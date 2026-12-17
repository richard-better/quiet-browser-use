import { isDeepStrictEqual } from "node:util";
import type { AssistantMessage, ToolCall } from "@earendil-works/pi-ai";

/**
 * Only the first call can run against the page the model saw. Its read or check may
 * start at toolcall_end. Only pi's normal, validated dispatch releases the result.
 */
export class StreamedCall<T> {
  private readonly controller = new AbortController();
  private readonly dispatch = Promise.withResolvers<void>();
  readonly signal: AbortSignal;
  readonly result: Promise<T>;
  readonly started = performance.now();

  constructor(
    private readonly call: ToolCall,
    private readonly args: unknown,
    signal: AbortSignal,
    run: (signal: AbortSignal, confirmed: () => Promise<void>) => Promise<T>,
  ) {
    this.signal = AbortSignal.any([signal, this.controller.signal]);
    this.result = run(this.signal, async () => {
      await this.dispatch.promise;
      this.signal.throwIfAborted();
    });
    // The operation may fail before dispatch or be discarded without a consumer.
    void this.result.catch(() => {});
  }

  matches(message: AssistantMessage) {
    const first = message.content.find((part) => part.type === "toolCall");
    return (
      (message.stopReason === "toolUse" || message.stopReason === "stop") &&
      isDeepStrictEqual(first, this.call)
    );
  }

  take(name: string, id: string, args: unknown) {
    if (
      this.signal.aborted ||
      name !== this.call.name ||
      id !== this.call.id ||
      !isDeepStrictEqual(args, this.args)
    ) {
      this.cancel();
      return undefined;
    }
    this.dispatch.resolve();
    return this.result;
  }

  cancel() {
    this.controller.abort();
    this.dispatch.resolve();
  }
}

/** Action and program entries are flat objects. Stop at the first unquoted closing brace and
 * parse once, even when a field contains thousands of braces or escapes. */
export class FirstAction {
  constructor(private readonly field: "actions" | "steps" = "actions") {}
  private text = "";
  private quoted = false;
  private escaped = false;
  private done = false;

  append(chunk: string): unknown {
    if (this.done) return;
    const offset = this.text.length;
    this.text += chunk.slice(0, 16_384 - offset);
    for (let i = offset; i < this.text.length; i++) {
      const c = this.text[i];
      if (this.escaped) this.escaped = false;
      else if (this.quoted && c === "\\") this.escaped = true;
      else if (c === '"') this.quoted = !this.quoted;
      else if (!this.quoted && c === "}") {
        this.done = true;
        try {
          return JSON.parse(this.text.slice(0, i + 1) + "]}")[this.field]?.[0];
        } catch {
          return;
        }
      }
    }
    if (this.text.length === 16_384) this.done = true;
  }
}
