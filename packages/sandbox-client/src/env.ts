import type { SpawnedProcess } from "./process-proof";
import { posix } from "node:path";
import type { Context } from "@earendil-works/chord/context";
import {
  type BinaryReader,
  type DirReader,
  err,
  ExecutionError,
  type ExecutionEnv,
  type ExecutionErrorCode,
  FileError,
  type FileErrorCode,
  type FileInfo,
  type FileKind,
  type FileWatcher,
  type LineScan,
  LineScanner,
  type Result,
  type ShellExecOptions,
  type ShellExecResult,
  type ShellSpillOptions,
  StreamDecoder,
  type TextLine,
  type TextLineReader,
  ok,
  toError,
} from "@earendil-works/pi-durable/env";
import { z } from "zod";
import {
  type AgentErrorCode,
  type AgentResult,
  type OutputListener,
  SandboxConnection,
} from "./client";
import type { FrameHeader } from "./frames";
import type { SandboxLease } from "./lifecycle";

/** Paths the agent may read and write. Every filesystem and exec request carries it. */
export type SandboxPolicy = { read: string[]; write: string[] };

/** Options for `SandboxExecutionEnv.spawn`. */
export interface SpawnOptions {
  cwd?: string;
  /** Replaces the environment's variables for this process. */
  env?: Record<string, string>;
  /** Gives the process a private scratch directory as `TMPDIR`, removed when it exits. */
  scratch?: boolean;
  /** Kills the process group and settles `exited` with `aborted`. */
  signal?: AbortSignal;
  /** Reports stdout and stderr separately, so `onOutput` receives which pipe each chunk came from. */
  split?: boolean;
  /** Receives output in arrival order. `stream` is set only when `split` is true. */
  onOutput?: (chunk: Uint8Array, stream?: "stdout" | "stderr") => void;
}

/** A process whose stdin stays open until it is closed. */
export interface SandboxProcess {
  /** Writes bytes to the process's stdin. Fails once the process has exited. */
  write(bytes: Uint8Array): Promise<Result<void, ExecutionError>>;
  /** Closes the process's stdin, so it sees end of input. */
  close(): Promise<Result<void, ExecutionError>>;
  /** Settles with the exit code once the process exits, or with the reason it did not run to completion. */
  exited: Promise<Result<{ exitCode: number }, ExecutionError>>;
}

export interface SandboxExecutionEnvOptions {
  /**
   * Runtime observes exact file requests. Every agent reply, `aborted` included, and every request
   * that never reached the agent confirms settlement; a lost reply alone never does.
   */
  requestAttempt?(operation: string):
    | {
        connected(connection: SandboxConnection): void;
        spawned?(record: SpawnedProcess): void | Promise<void>;
        confirmedSettled(): void;
        /** The connection observer ended, whether or not it obtained settlement evidence. */
        finished(): void;
      }
    | undefined;
  /**
   * Resolves once the process that served `connection` has exited, when that process runs `op` on
   * its own threads, so its exit proves the request has ended; undefined otherwise. Used only where
   * no lease attests termination.
   */
  terminated?(connection: SandboxConnection, op: string): Promise<void> | undefined;
  /**
   * The agent connection, or a function that yields it at each operation for the lease that
   * operation holds.
   */
  connection: SandboxConnection | ((lease?: SandboxLease) => Promise<SandboxConnection>);
  /**
   * Keeps the instance running through an operation, starting it when needed. Waiting is cancelled
   * by the signal. Absent, the agent is simply expected to run.
   */
  lease?: (signal?: AbortSignal) => Promise<SandboxLease>;
  /** Binds the operations in `work` to the instance `lease` pins, so they stay there or fail. */
  within?: <T>(lease: SandboxLease, work: () => Promise<T>) => Promise<T>;
  /** A lease on exactly `generation` if it still runs; undefined otherwise. Starts nothing. */
  join?: (generation: number, signal?: AbortSignal) => Promise<SandboxLease | undefined>;
  /** The file namespace of this environment; equal ids see the same files. */
  id: string;
  /** Absolute working directory for relative paths and commands. */
  cwd: string;
  /** The policy, or a function that yields it on first use; a throw fails that request. */
  policy: SandboxPolicy | (() => SandboxPolicy);
  /** Shell that runs commands as `shell -c <command>`. Default `/bin/bash`. */
  shell?: string;
  /** Environment for every command. A command's own `env` option overrides it. */
  env?: Record<string, string>;
}

type AgentFailure = Extract<AgentResult, { ok: false }>;
type Call<T> = { ok: true; value: T; body: Uint8Array } | AgentFailure;

const MAX_TIMEOUT_MS = 2_147_483_647;
const MAX_TIMEOUT_SECONDS = MAX_TIMEOUT_MS / 1000;
/** Bytes requested per ranged `read` by the line reader. */
const READ_CHUNK_BYTES = 64 * 1024;
/** Bytes requested per ranged `read` when a whole file is read. Each request is one frame, well under the 64 MiB limit. */
const WHOLE_FILE_CHUNK_BYTES = 4 * 1024 * 1024;
const SHELL_NAME = "bash";
const DEFAULT_SHELL = "/bin/bash";

const INSTANCE_REPLACED = "The sandbox instance of this operation has been replaced.";
const encoder = new TextEncoder();
const statValue = z.object({
  kind: z.enum(["file", "directory", "symlink", "other"]),
  size: z.number(),
  mtimeMs: z.number(),
});
const identityValue = z.object({
  device: z.string(),
  inode: z.string(),
  links: z.number().int().nonnegative(),
});
/** Which file a path leads to: its device and inode, and how many hard links name it. */
export type FileIdentity = z.infer<typeof identityValue>;
const scannedEntry = z.discriminatedUnion("kind", [
  z.object({ path: z.string(), kind: z.enum(["missing", "unreadable"]) }),
  z.object({
    path: z.string(),
    kind: z.enum(["file", "directory", "symlink", "other"]),
    size: z.number(),
    mode: z.number().int().nonnegative(),
    device: z.string(),
    inode: z.string(),
    links: z.number().int().nonnegative(),
    modified: z.string(),
    changed: z.string(),
    /** What a link names; null when that is not UTF-8. */
    target: z.string().nullable().optional(),
    resolved: z.string().optional(),
    /** False for a folder whose entries could not be listed. */
    listed: z.literal(false).optional(),
    /** True for a folder holding an entry whose name is not UTF-8, which is not reported. */
    unnamed: z.literal(true).optional(),
    /** A regular file's SHA-256, when the scan was asked to hash and could read it. */
    sha256: z
      .string()
      .regex(/^[0-9a-f]{64}$/u)
      .optional(),
  }),
]);
const scanValue = z.object({ entries: z.array(scannedEntry), truncated: z.boolean() });
/**
 * One entry of a `scanTree`: what is at `path`, links not followed, with what a link names and,
 * when it resolves inside `within`, where it leads; `missing` or `unreadable` when nothing can be
 * described.
 */
export type ScannedEntry = z.infer<typeof scannedEntry>;
/** A scan's entries, and whether it stopped at its entry cap before describing everything. */
export type ScannedTree = z.infer<typeof scanValue>;
const listValue = z.object({
  entries: z.array(
    z.object({
      name: z.string(),
      kind: z.enum(["file", "directory", "symlink", "other"]),
      size: z.number(),
      mtimeMs: z.number(),
    }),
  ),
});
const readValue = z.object({ eof: z.boolean() });
const pathValue = z.object({ path: z.string() });
const execValue = z.object({ exitCode: z.number().int() });

/**
 * `ExecutionEnv` whose files and processes live in a `quiet-sandbox-daemon`. Every method is composed from the
 * agent's primitives, so Durable's semantics live here rather than in the agent.
 */
export class SandboxExecutionEnv implements ExecutionEnv {
  private readonly requestAttempt: SandboxExecutionEnvOptions["requestAttempt"];
  private readonly terminated: SandboxExecutionEnvOptions["terminated"];
  readonly id: string;
  cwd: string;
  private readonly connection: (lease?: SandboxLease) => Promise<SandboxConnection>;
  private readonly lease?: (signal?: AbortSignal) => Promise<SandboxLease>;
  private readonly within?: SandboxExecutionEnvOptions["within"];
  private readonly join?: SandboxExecutionEnvOptions["join"];
  private readonly policySource: SandboxPolicy | (() => SandboxPolicy);
  private policy?: SandboxPolicy;
  private readonly shell: string;
  private readonly env: Record<string, string>;
  private readonly activeExecs = new Set<AbortController>();

  constructor(options: SandboxExecutionEnvOptions) {
    this.requestAttempt = options.requestAttempt;
    this.terminated = options.terminated;
    if (!posix.isAbsolute(options.cwd))
      throw new Error(`Sandbox cwd must be absolute: ${options.cwd}`);
    const connection = options.connection;
    this.connection =
      connection instanceof SandboxConnection ? () => Promise.resolve(connection) : connection;
    this.lease = options.lease;
    this.within = options.within;
    this.join = options.join;
    this.id = options.id;
    this.cwd = options.cwd;
    this.policySource = options.policy;
    this.shell = options.shell ?? DEFAULT_SHELL;
    this.env = { ...options.env };
  }

  async absolutePath(path: string, _context: Context): Promise<Result<string, FileError>> {
    return ok(this.resolve(path));
  }

  async joinPath(parts: string[], _context: Context): Promise<Result<string, FileError>> {
    return ok(posix.join(...parts));
  }

  async readTextFile(path: string, context: Context): Promise<Result<string, FileError>> {
    const bytes = await this.readAll(this.resolve(path), context);
    if (!bytes.ok) return bytes;
    return ok(new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes.value));
  }

  async openTextLineReader(
    path: string,
    context: Context,
  ): Promise<Result<TextLineReader, FileError>> {
    const resolved = this.resolve(path);
    const aborted = abortFailure(context, resolved);
    if (aborted) return err(aborted);
    return this.onOneInstance(resolved, context, async (generation) => {
      // Like opening a file, this fails for a missing path; a directory fails when it is first read.
      const info = await this.send(
        "stat",
        { path: resolved, follow: true },
        statValue,
        context.abortSignal,
      );
      if (!info.ok) return err(fileError(info, resolved));
      return ok(
        new SandboxTextLineReader(resolved, (offset, length, readContext) =>
          this.onGeneration(generation, resolved, readContext, () =>
            this.readRange(resolved, offset, length, readContext),
          ),
        ),
      );
    });
  }

  async readTextLines(
    path: string,
    options: { maxLines?: number } | undefined,
    context: Context,
  ): Promise<Result<string[], FileError>> {
    if (options?.maxLines !== undefined && options.maxLines <= 0) return ok([]);
    return this.onOneInstance(this.resolve(path), context, async () => {
      const opened = await this.openTextLineReader(path, context);
      if (!opened.ok) return opened;
      const lines: string[] = [];
      try {
        while (options?.maxLines === undefined || lines.length < options.maxLines) {
          const line = await opened.value.readLine(context);
          if (!line.ok) return line;
          if (line.value === undefined) break;
          lines.push(line.value.text);
        }
        return ok(lines);
      } finally {
        await opened.value.close(context);
      }
    });
  }

  async readBinaryFile(path: string, context: Context): Promise<Result<Uint8Array, FileError>> {
    return this.readAll(this.resolve(path), context);
  }

  /**
   * Ranged reads by path: the agent holds no open files, so a reader follows its path, and a file renamed
   * away while it is open is no longer the one it reads.
   */
  async openBinaryReader(
    path: string,
    options: { noFollow?: boolean } | undefined,
    context: Context,
  ): Promise<Result<BinaryReader, FileError>> {
    const resolved = this.resolve(path);
    const aborted = abortFailure(context, resolved);
    if (aborted) return err(aborted);
    return this.onOneInstance(resolved, context, async (generation) => {
      const info = await this.send(
        "stat",
        { path: resolved, follow: options?.noFollow !== true },
        statValue,
        context.abortSignal,
      );
      if (!info.ok) return err(fileError(info, resolved));
      if (info.value.kind === "directory")
        return err(
          new FileError("is_directory", "EISDIR: illegal operation on a directory", resolved),
        );
      if (info.value.kind !== "file")
        return err(new FileError("invalid", "Not a regular file", resolved));
      return ok(
        new SandboxBinaryReader(
          resolved,
          (readContext) =>
            this.onGeneration(generation, resolved, readContext, () =>
              this.targetInfo(resolved, readContext),
            ),
          (offset, length, readContext) =>
            this.onGeneration(generation, resolved, readContext, () =>
              this.readRange(resolved, offset, length, readContext),
            ),
        ),
      );
    });
  }

  async writeFile(
    path: string,
    content: string | Uint8Array,
    context: Context,
  ): Promise<Result<void, FileError>> {
    return this.writeBytes(path, toBytes(content), "truncate", context);
  }

  async appendFile(
    path: string,
    content: string | Uint8Array,
    context: Context,
  ): Promise<Result<void, FileError>> {
    return this.writeBytes(path, toBytes(content), "append", context);
  }

  async truncateFile(
    path: string,
    size: number,
    context: Context,
  ): Promise<Result<void, FileError>> {
    const resolved = this.resolve(path);
    if (!Number.isSafeInteger(size) || size < 0) {
      return err(
        new FileError("invalid", "File size must be a non-negative safe integer", resolved),
      );
    }
    const result = await this.send(
      "truncate",
      { path: resolved, size },
      z.unknown(),
      context.abortSignal,
    );
    return result.ok ? ok(undefined) : err(fileError(result, resolved));
  }

  async flushFile(path: string, context: Context): Promise<Result<void, FileError>> {
    const resolved = this.resolve(path);
    const result = await this.send("fsync", { path: resolved }, z.unknown(), context.abortSignal);
    return result.ok ? ok(undefined) : err(fileError(result, resolved));
  }

  async renameFile(
    sourcePath: string,
    destinationPath: string,
    context: Context,
  ): Promise<Result<void, FileError>> {
    const source = this.resolve(sourcePath);
    const destination = this.resolve(destinationPath);
    const result = await this.send(
      "rename",
      { from: source, to: destination },
      z.unknown(),
      context.abortSignal,
    );
    return result.ok ? ok(undefined) : err(fileError(result, source));
  }

  async fileInfo(path: string, context: Context): Promise<Result<FileInfo, FileError>> {
    const resolved = this.resolve(path);
    const result = await this.send(
      "stat",
      { path: resolved, follow: false },
      statValue,
      context.abortSignal,
    );
    if (!result.ok) return err(fileError(result, resolved));
    return toFileInfo(resolved, result.value);
  }

  /** Like `fileInfo`, but describes what a symbolic link points to. */
  async targetInfo(path: string, context: Context): Promise<Result<FileInfo, FileError>> {
    const resolved = this.resolve(path);
    const result = await this.send(
      "stat",
      { path: resolved, follow: true },
      statValue,
      context.abortSignal,
    );
    if (!result.ok) return err(fileError(result, resolved));
    return toFileInfo(resolved, result.value);
  }

  /** The device, inode and link count of what `path` leads to, links followed. */
  async fileIdentity(path: string, context: Context): Promise<Result<FileIdentity, FileError>> {
    const resolved = this.resolve(path);
    const result = await this.send(
      "stat",
      { path: resolved, follow: true },
      identityValue,
      context.abortSignal,
    );
    return result.ok ? ok(result.value) : err(fileError(result, resolved));
  }

  /**
   * Every entry under `paths` in one request, including what each link leads to, so a caller can
   * compare a protected tree before and after a command cheaply.
   */
  async scanTree(
    paths: readonly string[],
    context: Context,
    options: { within?: string; describe?: readonly string[]; hash?: boolean } = {},
  ): Promise<Result<ScannedTree, FileError>> {
    const resolved = paths.map((path) => this.resolve(path));
    const result = await this.send(
      "scan",
      {
        paths: resolved,
        ...(options.within && { within: this.resolve(options.within) }),
        ...(options.describe && { describe: options.describe.map((path) => this.resolve(path)) }),
        ...(options.hash && { hash: true }),
      },
      scanValue,
      context.abortSignal,
    );
    return result.ok ? ok(result.value) : err(fileError(result, resolved[0] ?? "/"));
  }

  async listDir(path: string, context: Context): Promise<Result<FileInfo[], FileError>> {
    const resolved = this.resolve(path);
    const result = await this.send("list", { path: resolved }, listValue, context.abortSignal);
    if (!result.ok) return err(fileError(result, resolved));
    const infos: FileInfo[] = [];
    for (const entry of result.value.entries) {
      if (entry.kind === "other") continue;
      infos.push({
        name: entry.name,
        path: posix.resolve(resolved, entry.name),
        kind: entry.kind,
        size: entry.size,
        mtimeMs: entry.mtimeMs,
      });
    }
    return ok(infos);
  }

  /**
   * Pages of one listing, which the agent sends in one reply. Each page reads its entries' metadata again, so
   * an entry removed after the listing is skipped.
   */
  async openDirReader(path: string, context: Context): Promise<Result<DirReader, FileError>> {
    const resolved = this.resolve(path);
    const aborted = abortFailure(context, resolved);
    if (aborted) return err(aborted);
    return this.onOneInstance(resolved, context, async (generation) => {
      const listed = await this.listDir(resolved, context);
      if (!listed.ok) return listed;
      return ok(
        new ListedDirReader(
          resolved,
          listed.value.map((entry) => entry.path),
          (entry, readContext) =>
            this.onGeneration(generation, resolved, readContext, () =>
              this.fileInfo(entry, readContext),
            ),
        ),
      );
    });
  }

  /** The agent does not report file changes. */
  async watch(): Promise<Result<FileWatcher, FileError>> {
    return err(new FileError("not_supported", "The sandbox does not report file changes"));
  }

  async canonicalPath(path: string, context: Context): Promise<Result<string, FileError>> {
    const resolved = this.resolve(path);
    const result = await this.send("realpath", { path: resolved }, pathValue, context.abortSignal);
    return result.ok ? ok(result.value.path) : err(fileError(result, resolved));
  }

  async exists(path: string, context: Context): Promise<Result<boolean, FileError>> {
    const info = await this.fileInfo(path, context);
    if (info.ok) return ok(true);
    if (info.error.code === "not_found") return ok(false);
    return err(info.error);
  }

  async createDir(
    path: string,
    options: { recursive?: boolean } | undefined,
    context: Context,
  ): Promise<Result<void, FileError>> {
    const resolved = this.resolve(path);
    const result = await this.send(
      "mkdir",
      { path: resolved, recursive: options?.recursive ?? true },
      z.unknown(),
      context.abortSignal,
    );
    return result.ok ? ok(undefined) : err(fileError(result, resolved));
  }

  async remove(
    path: string,
    options: { recursive?: boolean; force?: boolean } | undefined,
    context: Context,
  ): Promise<Result<void, FileError>> {
    const resolved = this.resolve(path);
    const result = await this.send(
      "remove",
      { path: resolved, recursive: options?.recursive ?? false, force: options?.force ?? false },
      z.unknown(),
      context.abortSignal,
    );
    return result.ok ? ok(undefined) : err(fileError(result, resolved));
  }

  async createTempDir(
    prefix: string | undefined,
    context: Context,
  ): Promise<Result<string, FileError>> {
    const result = await this.send(
      "mkdtemp",
      { prefix: prefix ?? "tmp-" },
      pathValue,
      context.abortSignal,
    );
    return result.ok ? ok(result.value.path) : err(fileError(result, undefined));
  }

  async createTempFile(
    options: { prefix?: string; suffix?: string } | undefined,
    context: Context,
  ): Promise<Result<string, FileError>> {
    const result = await this.send(
      "mktemp",
      { prefix: options?.prefix ?? "", suffix: options?.suffix ?? "" },
      pathValue,
      context.abortSignal,
    );
    return result.ok ? ok(result.value.path) : err(fileError(result, undefined));
  }

  /** Aborts every command this environment is still running. */
  async cleanup(_context: Context): Promise<void> {
    for (const controller of this.activeExecs) controller.abort();
    this.activeExecs.clear();
  }

  async exec(
    command: string | readonly string[],
    options: ShellExecOptions | undefined,
    context: Context,
  ): Promise<Result<ShellExecResult, ExecutionError>> {
    const signal = context.abortSignal;
    if (signal?.aborted) return err(new ExecutionError("aborted", "aborted"));
    const timeoutMs = resolveTimeoutMs(options?.timeout);
    if (!timeoutMs.ok) return err(timeoutMs.error);
    const cwd = options?.cwd ? this.resolve(options.cwd) : this.cwd;

    if (isArgv(command) && command.length === 0)
      return err(new ExecutionError("spawn_error", "Cannot execute an empty argv"));

    // The instance stays up from the directory check until the output is safe, and the command's
    // timeout does not count the wait for an instance to start.
    let lease: SandboxLease | undefined;
    try {
      lease = await this.lease?.(signal);
    } catch (error) {
      if (signal?.aborted) return err(new ExecutionError("aborted", "aborted"));
      return err(new ExecutionError("unknown", toError(error).message));
    }
    const start = () => this.startExec(command, cwd, options, timeoutMs.value, context);
    try {
      return lease && this.within ? await this.within(lease, start) : await start();
    } finally {
      lease?.release();
    }
  }

  private async startExec(
    command: string | readonly string[],
    cwd: string,
    options: ShellExecOptions | undefined,
    timeoutMs: number | undefined,
    context: Context,
  ): Promise<Result<ShellExecResult, ExecutionError>> {
    const signal = context.abortSignal;
    const directory = await this.send("stat", { path: cwd, follow: true }, statValue, signal);
    if (!directory.ok) {
      if (signal?.aborted) return err(new ExecutionError("aborted", "aborted"));
      const program = isArgv(command) ? command[0] : `${SHELL_NAME} commands`;
      return err(
        new ExecutionError(
          "spawn_error",
          `Working directory does not exist: ${cwd}\nCannot execute ${program}.`,
        ),
      );
    }

    const env =
      options?.inheritEnv === false ? { ...options.env } : { ...this.env, ...options?.env };
    const argv = isArgv(command) ? [...command] : [this.shell, "-c", command];
    return this.runExec(argv, cwd, env, options, timeoutMs, context);
  }

  /**
   * Starts `argv` with stdin open, for interactive processes such as MCP stdio servers. The handle is returned at
   * once; writes wait until the agent has started the process. Output is merged unless `split` is set.
   */
  spawn(argv: string[], options: SpawnOptions = {}): SandboxProcess {
    const controller = new AbortController();
    const onCallerAbort = () => controller.abort();
    options.signal?.addEventListener("abort", onCallerAbort, { once: true });
    this.activeExecs.add(controller);

    type Started = { id: number; connection: SandboxConnection };
    let resolveStarted!: (started: Started | undefined) => void;
    const started = new Promise<Started | undefined>((resolve) => {
      resolveStarted = resolve;
    });
    const onOutput = options.onOutput;
    const params: FrameHeader = {
      argv,
      cwd: options.cwd ? this.resolve(options.cwd) : this.cwd,
      env: options.env ?? this.env,
      scratch: options.scratch ?? false,
      stdin: "stream",
    };
    if (options.split) params.split = true;
    const reply = this.send(
      "exec",
      params,
      execValue,
      controller.signal,
      undefined,
      (chunk, header) => {
        const stream =
          header.stream === "stdout" || header.stream === "stderr" ? header.stream : undefined;
        onOutput?.(chunk, stream);
      },
      (id, connection) => resolveStarted({ id, connection }),
    );
    const exited: Promise<Result<{ exitCode: number }, ExecutionError>> = reply.then((result) => {
      resolveStarted(undefined);
      options.signal?.removeEventListener("abort", onCallerAbort);
      this.activeExecs.delete(controller);
      if (result.ok) return ok({ exitCode: result.value.exitCode });
      if (result.code === "aborted") return err(new ExecutionError("aborted", "aborted"));
      return err(new ExecutionError(execErrorCode(result.code), result.message));
    });

    const stdin = async (
      op: "stdin" | "stdin-close",
      body?: Uint8Array,
    ): Promise<Result<void, ExecutionError>> => {
      const target = await started;
      if (target === undefined) {
        return err(new ExecutionError("unknown", "the process did not start"));
      }
      // Its own connection, under the lease the process holds: writing to a process that has gone
      // must fail, not start a new instance that never heard of it.
      const result = await target.connection.request(op, { target: target.id }, { body });
      return result.ok
        ? ok(undefined)
        : err(new ExecutionError(execErrorCode(result.code), result.message));
    };
    return {
      write: (bytes) => stdin("stdin", bytes),
      close: () => stdin("stdin-close"),
      exited,
    };
  }

  /**
   * Runs `argv` and streams its raw combined output. Unlike `exec` it takes no shell, may feed
   * stdin, and may give the process a private scratch directory as `TMPDIR`. Abort kills the
   * process group and settles with `aborted`.
   */
  async run(
    argv: string[],
    options: {
      cwd?: string;
      env?: Record<string, string>;
      /** The whole of stdin; it travels in the request body, so it may be large. */
      stdin?: string | Uint8Array;
      scratch?: boolean;
      onOutput?: (chunk: Uint8Array) => void;
      signal?: AbortSignal;
      /**
       * Called once the agent's side of the run has ended: it replied (`aborted` included, which
       * it sends only after killing the process group and draining its output), or the request
       * never reached it. A lost reply never calls it, and nor does the caller's own abort alone.
       */
      onSettled?: () => void;
    } = {},
  ): Promise<Result<{ exitCode: number }, ExecutionError>> {
    const params: FrameHeader = {
      argv,
      cwd: options.cwd ? this.resolve(options.cwd) : this.cwd,
      env: options.env ?? this.env,
      scratch: options.scratch ?? false,
    };
    if (options.stdin !== undefined) params.stdin = "body";
    const reply = await this.send(
      "exec",
      params,
      execValue,
      options.signal,
      options.stdin === undefined ? undefined : toBytes(options.stdin),
      options.onOutput,
    );
    if (reply.ok || !reply.unanswered) options.onSettled?.();
    if (reply.ok) return ok({ exitCode: reply.value.exitCode });
    if (reply.code === "aborted") return err(new ExecutionError("aborted", "aborted"));
    return err(new ExecutionError(execErrorCode(reply.code), reply.message));
  }

  private async runExec(
    argv: string[],
    cwd: string,
    env: Record<string, string>,
    options: ShellExecOptions | undefined,
    timeoutMs: number | undefined,
    context: Context,
  ): Promise<Result<ShellExecResult, ExecutionError>> {
    // One controller stops the command for every reason: the caller's signal, the timeout, a callback failure, cleanup.
    const controller = new AbortController();
    const onCallerAbort = () => controller.abort();
    context.abortSignal?.addEventListener("abort", onCallerAbort, { once: true });
    this.activeExecs.add(controller);

    let timedOut = false;
    let callbackError: ExecutionError | undefined;
    const timer =
      timeoutMs === undefined
        ? undefined
        : setTimeout(() => {
            timedOut = true;
            controller.abort();
          }, timeoutMs);

    // Each stream is decoded on its own, so a character split across one stream's chunks survives.
    const decoders = { stdout: new StreamDecoder(), stderr: new StreamDecoder() };
    const emit = (text: string, stream: "stdout" | "stderr") => {
      if (text === "" || options?.onOutput === undefined || callbackError !== undefined) return;
      try {
        options.onOutput(text, context, { stream });
      } catch (error) {
        callbackError = new ExecutionError(
          "callback_error",
          toError(error).message,
          toError(error),
        );
        controller.abort();
      }
    };
    const spill =
      options?.spill === undefined
        ? undefined
        : new OutputSpill(
            options.spill,
            () => this.createTempFile({ prefix: "pi-output-", suffix: ".log" }, context),
            (path, bytes) => this.appendBytes(path, bytes, context),
          );

    const reply = await this.send(
      "exec",
      { argv, cwd, env, scratch: false, split: true },
      execValue,
      controller.signal,
      undefined,
      (chunk, header) => {
        const stream = header.stream === "stderr" ? "stderr" : "stdout";
        emit(decoders[stream].decode(chunk), stream);
        spill?.write(chunk);
      },
    );

    if (timer !== undefined) clearTimeout(timer);
    context.abortSignal?.removeEventListener("abort", onCallerAbort);
    this.activeExecs.delete(controller);
    const spillOutcome =
      spill === undefined ? { path: undefined, failure: undefined } : await spill.finish();
    emit(decoders.stdout.decode(), "stdout");
    emit(decoders.stderr.decode(), "stderr");

    const withSpill = (error: ExecutionError) => {
      if (spillOutcome.path !== undefined) error.spillPath = spillOutcome.path;
      return err<ShellExecResult, ExecutionError>(error);
    };
    if (callbackError !== undefined) return err(callbackError);
    if (timedOut) return withSpill(new ExecutionError("timeout", `timeout:${options?.timeout}`));
    if (controller.signal.aborted) return withSpill(new ExecutionError("aborted", "aborted"));
    if (spillOutcome.failure !== undefined) {
      return err(
        new ExecutionError(
          "unknown",
          `Failed to preserve complete shell output: ${spillOutcome.failure}`,
        ),
      );
    }
    if (!reply.ok) {
      if (reply.code === "aborted") return withSpill(new ExecutionError("aborted", "aborted"));
      return err(new ExecutionError(execErrorCode(reply.code), reply.message));
    }
    const result: ShellExecResult = { exitCode: reply.value.exitCode };
    if (spillOutcome.path !== undefined) result.spillPath = spillOutcome.path;
    return ok(result);
  }

  /**
   * Keeps one instance running through `work`, which spans several operations or sets a deadline
   * that should not count the wait for an instance to start. Its operations stay on that instance,
   * and fail once it has gone. Throws when no instance can start.
   */
  async hold<T>(signal: AbortSignal | undefined, work: () => Promise<T>): Promise<T> {
    const lease = await this.lease?.(signal);
    try {
      return lease && this.within ? await this.within(lease, work) : await work();
    } finally {
      lease?.release();
    }
  }

  /**
   * Runs one file operation of several requests on one instance, which is what makes it one
   * operation: each request stays there or fails, so its result never joins what two generations
   * hold. Hands `work` the generation, which a reader it returns stays on through `onGeneration`.
   */
  private async onOneInstance<T>(
    path: string,
    context: Context,
    work: (generation: number | undefined) => Promise<Result<T, FileError>>,
  ): Promise<Result<T, FileError>> {
    let lease: SandboxLease | undefined;
    try {
      lease = await this.lease?.(context.abortSignal);
    } catch (error) {
      return err(leaseFailure(toError(error), path, context));
    }
    const pinned = lease;
    try {
      return pinned && this.within
        ? await this.within(pinned, () => work(pinned.generation))
        : await work(pinned?.generation);
    } finally {
      pinned?.release();
    }
  }

  /**
   * Runs a later request of a reader on the generation it was opened on, or fails once that is gone.
   * A reader holds no lease between requests, so an abandoned one pins nothing.
   */
  private async onGeneration<T>(
    generation: number | undefined,
    path: string,
    context: Context,
    work: () => Promise<Result<T, FileError>>,
  ): Promise<Result<T, FileError>> {
    if (generation === undefined || !this.join) return work();
    let lease: SandboxLease | undefined;
    try {
      lease = await this.join(generation, context.abortSignal);
    } catch (error) {
      return err(leaseFailure(toError(error), path, context));
    }
    if (!lease) return err(new FileError("unknown", INSTANCE_REPLACED, path));
    try {
      return this.within ? await this.within(lease, work) : await work();
    } finally {
      lease.release();
    }
  }

  /** The first `length` bytes of a regular file, or fewer when it is shorter. */
  async readHead(
    path: string,
    length: number,
    context: Context,
  ): Promise<Result<Uint8Array, FileError>> {
    const range = await this.readRange(this.resolve(path), 0, length, context);
    return range.ok ? ok(range.value.bytes) : range;
  }

  /** Reads a whole regular file through ranged reads. */
  private async readAll(path: string, context: Context): Promise<Result<Uint8Array, FileError>> {
    const aborted = abortFailure(context, path);
    if (aborted) return err(aborted);
    return this.onOneInstance(path, context, async () => {
      const chunks: Uint8Array[] = [];
      let offset = 0;
      for (;;) {
        const range = await this.readRange(path, offset, WHOLE_FILE_CHUNK_BYTES, context);
        if (!range.ok) return range;
        chunks.push(range.value.bytes);
        offset += range.value.bytes.length;
        if (range.value.eof || range.value.bytes.length === 0) break;
      }
      return ok(concat(chunks));
    });
  }

  /**
   * Up to `length` bytes of a regular file from `offset`, with `eof` set once the file ends inside
   * the range. Reads at or past the end return no bytes.
   */
  async readRange(
    path: string,
    offset: number,
    length: number,
    context: Context,
  ): Promise<Result<{ bytes: Uint8Array; eof: boolean }, FileError>> {
    const resolved = this.resolve(path);
    return this.onOneInstance(resolved, context, async () => {
      const result = await this.send(
        "read",
        { path: resolved, offset, length },
        readValue,
        context.abortSignal,
      );
      if (result.ok) return ok({ bytes: result.body, eof: result.value.eof });
      if (result.code === "not_supported") {
        // The agent reads regular files only; a directory is the case Durable reports as EISDIR.
        const info = await this.send(
          "stat",
          { path: resolved, follow: true },
          statValue,
          context.abortSignal,
        );
        if (info.ok && info.value.kind === "directory") {
          return err(
            new FileError(
              "is_directory",
              `EISDIR: illegal operation on a directory, read`,
              resolved,
            ),
          );
        }
      }
      return err(fileError(result, resolved));
    });
  }

  private async writeBytes(
    path: string,
    bytes: Uint8Array,
    mode: "truncate" | "append",
    context: Context,
  ): Promise<Result<void, FileError>> {
    const resolved = this.resolve(path);
    const aborted = abortFailure(context, resolved);
    if (aborted) return err(aborted);
    return this.onOneInstance(resolved, context, async () => {
      // Like Durable's Node environment, writing creates missing parent directories.
      const parent = await this.send(
        "mkdir",
        { path: posix.dirname(resolved), recursive: true },
        z.unknown(),
        context.abortSignal,
      );
      if (!parent.ok) return err(fileError(parent, resolved));
      const result = await this.send(
        "write",
        { path: resolved, mode },
        z.unknown(),
        context.abortSignal,
        bytes,
      );
      return result.ok ? ok(undefined) : err(fileError(result, resolved));
    });
  }

  private async appendBytes(
    path: string,
    bytes: Uint8Array,
    context: Context,
  ): Promise<Result<void, FileError>> {
    const result = await this.send(
      "write",
      { path, mode: "append" },
      z.unknown(),
      context.abortSignal,
      bytes,
    );
    return result.ok ? ok(undefined) : err(fileError(result, path));
  }

  private resolve(path: string): string {
    return posix.resolve(this.cwd, path);
  }

  /** One agent request, with the policy attached and the reply checked against the expected shape. */
  private async send<S extends z.ZodType>(
    op: string,
    params: FrameHeader,
    schema: S,
    signal: AbortSignal | undefined,
    body?: Uint8Array,
    onOutput?: OutputListener,
    onStart?: (id: number, connection: SandboxConnection) => void,
  ): Promise<Call<z.output<S>>> {
    const attempt = this.requestAttempt?.(op);
    let observation: Promise<void> | undefined;
    try {
      return await this.observedSend(
        op,
        params,
        schema,
        signal,
        body,
        onOutput,
        onStart,
        attempt,
        (until) => {
          observation = until;
        },
      );
    } finally {
      // A lost request the agent's exit will settle stays observed until then, so a waiter sees
      // its claim running rather than retained.
      if (observation) void observation.finally(() => attempt?.finished());
      else attempt?.finished();
    }
  }

  private async observedSend<S extends z.ZodType>(
    op: string,
    params: FrameHeader,
    schema: S,
    signal: AbortSignal | undefined,
    body: Uint8Array | undefined,
    onOutput: OutputListener | undefined,
    onStart: ((id: number, connection: SandboxConnection) => void) | undefined,
    attempt: ReturnType<NonNullable<SandboxExecutionEnvOptions["requestAttempt"]>>,
    observeUntil: (settled: Promise<void>) => void,
  ): Promise<Call<z.output<S>>> {
    let connection: SandboxConnection;
    let lease: SandboxLease | undefined;
    try {
      if (this.policy === undefined) {
        const source = this.policySource;
        const policy = source instanceof Function ? source() : source;
        this.policy = { read: [...policy.read], write: [...policy.write] };
      }
      lease = await this.lease?.(signal);
      connection = await this.connection(lease);
      attempt?.connected(connection);
    } catch (error) {
      lease?.release();
      attempt?.confirmedSettled();
      if (signal?.aborted) return { ok: false, code: "aborted", message: "aborted" };
      return { ok: false, code: "unknown", message: toError(error).message };
    }
    // The agent replies once a process has exited, its output has drained and a cancel has taken
    // effect, so the lease covers all of them.
    const request: FrameHeader = { ...params, policy: this.policy };
    if (op === "exec" && attempt?.spawned) request.barrier = true;
    const result = await connection
      .request(op, request, {
        body,
        signal,
        onOutput,
        onStart: onStart && ((id) => onStart(id, connection)),
        onSpawn: attempt?.spawned,
      })
      .finally(() => lease?.release());
    if (!result.ok) {
      if (!result.unanswered) attempt?.confirmedSettled();
      else if (attempt && lease?.terminated)
        void lease
          .terminated()
          .then(() => attempt.confirmedSettled())
          .catch(() => {
            // Keep the physical claim when the supervisor cannot attest this exact instance.
          });
      else if (attempt && !lease) {
        // An unmanaged agent's exit ends only the requests it runs on its own threads; its
        // commands' process groups can outlive it.
        const exited = this.terminated?.(connection, op);
        if (exited)
          observeUntil(
            exited.then(
              () => attempt.confirmedSettled(),
              () => {
                // Keep the physical claim when the exit of this exact process is not confirmed.
              },
            ),
          );
      }
      return result;
    }
    attempt?.confirmedSettled();
    const parsed = schema.safeParse(result.value);
    if (!parsed.success) {
      return { ok: false, code: "unknown", message: `agent sent an unexpected reply to ${op}` };
    }
    return { ok: true, value: parsed.data, body: result.body };
  }
}

/** Line reader over ranged reads, with the same semantics as Durable's Node reader. */
class SandboxTextLineReader implements TextLineReader {
  private readonly decoder = new TextDecoder();
  private offset = 0;
  private buffered = "";
  private ended = false;
  private closed = false;

  constructor(
    private readonly path: string,
    private readonly readChunk: (
      offset: number,
      length: number,
      context: Context,
    ) => Promise<Result<{ bytes: Uint8Array; eof: boolean }, FileError>>,
  ) {}

  async readLine(context: Context): Promise<Result<TextLine | undefined, FileError>> {
    const aborted = abortFailure(context, this.path);
    if (aborted) return err(aborted);
    if (this.closed) return err(new FileError("invalid", "Text line reader is closed", this.path));
    for (;;) {
      const newline = this.buffered.indexOf("\n");
      if (newline !== -1) {
        const text = this.buffered.slice(0, newline);
        this.buffered = this.buffered.slice(newline + 1);
        return ok({ text, terminated: true });
      }
      if (this.ended) {
        if (this.buffered.length === 0) return ok(undefined);
        const text = this.buffered;
        this.buffered = "";
        return ok({ text, terminated: false });
      }
      const chunk = await this.readChunk(this.offset, READ_CHUNK_BYTES, context);
      if (!chunk.ok) return err(chunk.error);
      this.offset += chunk.value.bytes.length;
      this.buffered += this.decoder.decode(chunk.value.bytes, { stream: true });
      if (chunk.value.eof || chunk.value.bytes.length === 0) {
        this.buffered += this.decoder.decode();
        this.ended = true;
      }
    }
  }

  async close(_context: Context): Promise<void> {
    this.closed = true;
    this.buffered = "";
  }
}

/** Positional reads over the agent's ranged reads of one path. */
class SandboxBinaryReader implements BinaryReader {
  private closed = false;

  constructor(
    private readonly path: string,
    private readonly stat: (context: Context) => Promise<Result<FileInfo, FileError>>,
    private readonly readChunk: (
      offset: number,
      length: number,
      context: Context,
    ) => Promise<Result<{ bytes: Uint8Array; eof: boolean }, FileError>>,
  ) {}

  async info(context: Context): Promise<Result<FileInfo, FileError>> {
    const usable = this.usable(context);
    return usable.ok ? this.stat(context) : usable;
  }

  async read(
    offset: number,
    length: number,
    context: Context,
  ): Promise<Result<Uint8Array, FileError>> {
    const usable = this.usable(context);
    if (!usable.ok) return usable;
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length) || length < 0)
      return err(
        new FileError("invalid", "Offset and length must be non-negative integers", this.path),
      );
    const chunks: Uint8Array[] = [];
    let read = 0;
    while (read < length) {
      const range = await this.readChunk(
        offset + read,
        Math.min(length - read, WHOLE_FILE_CHUNK_BYTES),
        context,
      );
      if (!range.ok) return range;
      chunks.push(range.value.bytes);
      read += range.value.bytes.length;
      if (range.value.eof || range.value.bytes.length === 0) break;
    }
    return ok(concat(chunks));
  }

  async scanLines(
    options: { startLine: number; endLine?: number },
    context: Context,
  ): Promise<Result<LineScan, FileError>> {
    const usable = this.usable(context);
    if (!usable.ok) return usable;
    let scanner: LineScanner;
    try {
      scanner = new LineScanner(options.startLine, options.endLine);
    } catch (error) {
      return err(new FileError("invalid", toError(error).message, this.path));
    }
    for (let offset = 0; ;) {
      const range = await this.readChunk(offset, READ_CHUNK_BYTES, context);
      if (!range.ok) return range;
      scanner.push(range.value.bytes);
      offset += range.value.bytes.length;
      if (range.value.eof || range.value.bytes.length === 0) return ok(scanner.finish());
    }
  }

  async close(_context: Context): Promise<void> {
    this.closed = true;
  }

  private usable(context: Context): Result<void, FileError> {
    const aborted = abortFailure(context, this.path);
    if (aborted) return err(aborted);
    if (this.closed) return err(new FileError("invalid", "Binary reader is closed", this.path));
    return ok(undefined);
  }
}

/** A directory listing handed out in pages. */
class ListedDirReader implements DirReader {
  private position = 0;
  private closed = false;

  constructor(
    private readonly path: string,
    private readonly entries: string[],
    private readonly stat: (path: string, context: Context) => Promise<Result<FileInfo, FileError>>,
  ) {}

  async next(
    maxEntries: number,
    context: Context,
  ): Promise<Result<{ entries: FileInfo[]; done: boolean }, FileError>> {
    const aborted = abortFailure(context, this.path);
    if (aborted) return err(aborted);
    if (this.closed) return err(new FileError("invalid", "Directory reader is closed", this.path));
    if (!Number.isSafeInteger(maxEntries) || maxEntries <= 0)
      return err(new FileError("invalid", "maxEntries must be a positive integer", this.path));
    const entries: FileInfo[] = [];
    for (const path of this.entries.slice(this.position, this.position + maxEntries)) {
      const info = await this.stat(path, context);
      this.position++;
      if (info.ok) entries.push(info.value);
      // Gone since the listing, or of a kind a listing leaves out.
      else if (info.error.code !== "not_found" && info.error.code !== "invalid") return info;
    }
    return ok({ entries, done: this.position >= this.entries.length });
  }

  async close(_context: Context): Promise<void> {
    this.closed = true;
  }
}

/**
 * Keeps the complete raw output of a command in a temporary file once its output crosses the thresholds.
 * Writes are serialised: the spill file receives chunks in arrival order.
 */
class OutputSpill {
  private seenBytes = 0;
  private seenNewlines = 0;
  private prefix: Uint8Array[] = [];
  private started = false;
  private path: string | undefined;
  private failure: string | undefined;
  private queue: Promise<void> = Promise.resolve();

  constructor(
    private readonly thresholds: ShellSpillOptions,
    private readonly create: () => Promise<Result<string, FileError>>,
    private readonly append: (path: string, bytes: Uint8Array) => Promise<Result<void, FileError>>,
  ) {}

  write(chunk: Uint8Array): void {
    if (chunk.length === 0) return;
    if (this.started) {
      this.enqueue(() => this.appendChunk(chunk));
      return;
    }
    this.seenBytes += chunk.length;
    for (let index = chunk.indexOf(0x0a); index !== -1; index = chunk.indexOf(0x0a, index + 1))
      this.seenNewlines++;
    const lines = this.seenNewlines + (chunk[chunk.length - 1] === 0x0a ? 0 : 1);
    if (this.seenBytes <= this.thresholds.afterBytes && lines <= this.thresholds.afterLines) {
      this.prefix.push(chunk);
      return;
    }
    this.started = true;
    this.enqueue(async () => {
      const created = await this.create();
      if (!created.ok) throw created.error;
      this.path = created.value;
    });
    for (const earlier of this.prefix) this.enqueue(() => this.appendChunk(earlier));
    this.prefix = [];
    this.enqueue(() => this.appendChunk(chunk));
  }

  /** Waits for every queued write and reports the spill file, if one was started. */
  async finish(): Promise<{ path: string | undefined; failure: string | undefined }> {
    await this.queue;
    return { path: this.path, failure: this.failure };
  }

  private async appendChunk(chunk: Uint8Array): Promise<void> {
    if (this.path === undefined) return;
    const written = await this.append(this.path, chunk);
    if (!written.ok) throw written.error;
  }

  private enqueue(task: () => Promise<void>): void {
    this.queue = this.queue.then(async () => {
      if (this.failure !== undefined) return;
      try {
        await task();
      } catch (error) {
        this.failure = toError(error).message;
      }
    });
  }
}

/** An argv runs its program directly; a string runs through the shell. */
function isArgv(command: string | readonly string[]): command is readonly string[] {
  return Array.isArray(command);
}

function toBytes(content: string | Uint8Array): Uint8Array {
  return content instanceof Uint8Array ? content : encoder.encode(content);
}

function concat(chunks: Uint8Array[]): Uint8Array {
  const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return bytes;
}

function leaseFailure(error: Error, path: string, context: Context) {
  return abortFailure(context, path) ?? new FileError("unknown", error.message, path, error);
}

function abortFailure(context: Context, path: string): FileError | undefined {
  return context.abortSignal?.aborted ? new FileError("aborted", "aborted", path) : undefined;
}

/** Maps an agent error to Durable's file error. Process-only codes have no file meaning and become `unknown`. */
function fileError(failure: AgentFailure, path: string | undefined): FileError {
  const code: FileErrorCode = failure.code === "spawn_error" ? "unknown" : failure.code;
  return new FileError(code, failure.message, path);
}

function execErrorCode(code: AgentErrorCode): ExecutionErrorCode {
  return code === "spawn_error" ? "spawn_error" : "unknown";
}

function toFileInfo(path: string, value: z.infer<typeof statValue>): Result<FileInfo, FileError> {
  if (value.kind === "other") return err(new FileError("invalid", "Unsupported file type", path));
  const kind: FileKind = value.kind;
  return ok({ name: posix.basename(path), path, kind, size: value.size, mtimeMs: value.mtimeMs });
}

function resolveTimeoutMs(timeout: number | undefined): Result<number | undefined, ExecutionError> {
  if (timeout === undefined) return ok(undefined);
  if (!Number.isFinite(timeout) || timeout <= 0) {
    return err(
      new ExecutionError("timeout", "Invalid timeout: must be a finite number of seconds"),
    );
  }
  const timeoutMs = timeout * 1000;
  if (timeoutMs > MAX_TIMEOUT_MS) {
    return err(
      new ExecutionError("timeout", `Invalid timeout: maximum is ${MAX_TIMEOUT_SECONDS} seconds`),
    );
  }
  return ok(timeoutMs);
}
