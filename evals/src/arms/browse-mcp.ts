/** Browse's newline-delimited stdio MCP, with cancellation and no inherited owner credentials. */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";
import type { Writable } from "node:stream";
import { z } from "zod";

export const mcpTool = z
  .object({
    name: z.string(),
    description: z.string(),
    inputSchema: z.record(z.string(), z.unknown()),
  })
  .loose();
export const mcpResult = z.object({
  content: z.array(
    z.discriminatedUnion("type", [
      z.object({ type: z.literal("text"), text: z.string() }),
      z.object({ type: z.literal("image"), mimeType: z.string(), data: z.string() }),
    ]),
  ),
  isError: z.boolean().optional(),
  structuredContent: z.unknown().optional(),
});
export type McpResult = z.infer<typeof mcpResult>;

export class BrowseMcp {
  readonly child: ChildProcessWithoutNullStreams;
  #id = 0;
  #failure: Error | undefined;
  readonly #pending = new Map<
    number,
    { resolve(value: unknown): void; reject(error: Error): void }
  >();
  constructor(binary: string, env: NodeJS.ProcessEnv, log: Writable) {
    this.child = spawn(binary, ["mcp"], { env, stdio: "pipe" });
    this.child.stderr.pipe(log, { end: false });
    this.child.stdin.on("error", (error) => this.#fail(error));
    const lines = createInterface({ input: this.child.stdout });
    lines.on("line", (line) => {
      try {
        const message = z
          .object({
            id: z.number().optional(),
            result: z.unknown().optional(),
            error: z.object({ message: z.string() }).optional(),
          })
          .parse(JSON.parse(line));
        if (message.id === undefined) return;
        const pending = this.#pending.get(message.id);
        if (message.error) pending?.reject(new Error(message.error.message));
        else pending?.resolve(message.result);
      } catch (error) {
        this.#fail(error);
      }
    });
    this.child.on("error", (error) => this.#fail(error));
    this.child.on("exit", (code, signal) =>
      this.#fail(new Error(`Browse MCP exited: ${code ?? signal}`)),
    );
  }
  #fail(error: unknown) {
    this.#failure ??= error instanceof Error ? error : new Error(String(error));
    for (const pending of this.#pending.values()) pending.reject(this.#failure);
  }
  async request(method: string, params: unknown, signal: AbortSignal): Promise<unknown> {
    signal.throwIfAborted();
    if (this.#failure) throw this.#failure;
    const id = ++this.#id;
    let abort: () => void = () => {};
    try {
      return await new Promise((resolve, reject) => {
        abort = () => {
          this.child.stdin.write(
            JSON.stringify({
              jsonrpc: "2.0",
              method: "notifications/cancelled",
              params: { requestId: id },
            }) + "\n",
          );
          reject(signal.reason);
        };
        this.#pending.set(id, { resolve, reject });
        signal.addEventListener("abort", abort, { once: true });
        this.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      });
    } finally {
      signal.removeEventListener("abort", abort);
      this.#pending.delete(id);
    }
  }
  notify(method: string, params: unknown = {}) {
    this.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
  }
  async call(name: string, input: unknown, signal: AbortSignal) {
    return mcpResult.parse(await this.request("tools/call", { name, arguments: input }, signal));
  }
  close() {
    this.child.stdin.end();
    this.child.kill("SIGTERM");
  }
}
