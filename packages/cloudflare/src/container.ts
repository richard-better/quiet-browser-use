/** Native Durable Object Container API, with bounded stream consumption instead of output(). */
export interface CloudflareContainer {
  readonly running: boolean;
  start(options: { entrypoint: string[]; enableInternet: boolean }): void;
  exec(
    argv: string[],
    options: {
      cwd?: string;
      env?: Record<string, string>;
      stdout?: "pipe" | "ignore";
      stderr?: "combined" | "ignore" | "pipe";
      stdin?: ReadableStream<Uint8Array>;
      user?: string;
      signal?: AbortSignal;
    },
  ): Promise<{
    stdout: ReadableStream<Uint8Array> | null | undefined;
    stderr?: ReadableStream<Uint8Array> | null;
    exitCode: Promise<number>;
  }>;
  destroy(reason?: string): Promise<void>;
  setInactivityTimeout(durationMs: number): Promise<void>;
  interceptOutboundHttps?(
    hostname: string,
    binding: { fetch(request: Request): Promise<Response> },
  ): Promise<void>;
}
