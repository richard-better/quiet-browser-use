import { posix } from "node:path";
import type { Context } from "@earendil-works/chord/context";
import type { AgentTool, AgentToolResult } from "@earendil-works/pi-agent-core";
import {
  DEFAULT_MAX_BYTES,
  type GrepToolDetails,
  formatSize,
  truncateHead,
  truncateLine,
} from "@earendil-works/pi-coding-agent";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import type { Static } from "typebox";
import { grepSchema } from "./grep-contract";
import { z } from "zod";
import { contextWithSignal } from "./context";
import { shellJoin } from "./pi-operations";

const DEFAULT_LIMIT = 100;
/** Matches pi-coding-agent's GREP_MAX_LINE_LENGTH, which the package does not export. */
const GREP_MAX_LINE_LENGTH = 500;

type GrepParams = Static<typeof grepSchema>;

// The parts of rg's JSON events this tool reads. Other event types and fields are ignored.
const rgEnvelope = z.object({ type: z.string() });
const rgMatch = z.object({
  data: z.object({
    path: z.object({ text: z.string() }).optional(),
    line_number: z.number(),
    lines: z.object({ text: z.string() }).optional(),
  }),
});

interface Match {
  filePath: string;
  lineNumber: number;
  lineText: string | undefined;
}

/**
 * The grep tool with pi-coding-agent's parameters and output format, running `rg --json` through `env`.
 * pi's own grep always spawns ripgrep on the host, so it cannot search a sandbox.
 */
export function createSandboxGrepTool(
  cwd: string,
  env: ExecutionEnv,
): AgentTool<typeof grepSchema, GrepToolDetails | undefined> {
  return {
    name: "grep",
    label: "grep",
    description: `Search file contents for a pattern. Returns matching lines with file paths and line numbers. Respects .gitignore. Output is truncated to ${DEFAULT_LIMIT} matches or ${DEFAULT_MAX_BYTES / 1024}KB (whichever is hit first). Long lines are truncated to ${GREP_MAX_LINE_LENGTH} chars.`,
    parameters: grepSchema,
    execute: (_toolCallId, params, signal) => grep(cwd, env, params, signal),
  };
}

async function grep(
  cwd: string,
  env: ExecutionEnv,
  params: GrepParams,
  signal: AbortSignal | undefined,
): Promise<AgentToolResult<GrepToolDetails | undefined>> {
  if (signal?.aborted) throw new Error("Operation aborted");
  const context = contextWithSignal(signal);
  const searchPath = posix.resolve(cwd, params.path || ".");
  const isDirectory = await isDirectoryPath(env, searchPath, context);
  if (isDirectory === undefined) throw new Error(`Path not found: ${searchPath}`);

  const contextValue = params.context && params.context > 0 ? params.context : 0;
  const effectiveLimit = Math.max(1, params.limit ?? DEFAULT_LIMIT);
  const formatPath = (filePath: string): string => {
    if (isDirectory) {
      const relative = posix.relative(searchPath, filePath);
      if (relative && !relative.startsWith("..")) return relative;
    }
    return posix.basename(filePath);
  };

  const args = ["--json", "--line-number", "--color=never", "--hidden"];
  if (params.ignoreCase) args.push("--ignore-case");
  if (params.literal) args.push("--fixed-strings");
  if (params.glob) args.push("--glob", params.glob);
  args.push("--", params.pattern, searchPath);

  // Matches arrive as rg's JSON lines. Anything else is stderr, which the shell merges into the same stream.
  const matches: Match[] = [];
  const stderrLines: string[] = [];
  let matchCount = 0;
  let matchLimitReached = false;
  let linesTruncated = false;
  let aborted = false;
  let killedDueToLimit = false;
  const stop = new AbortController();
  const onCallerAbort = () => {
    aborted = true;
    stop.abort();
  };
  signal?.addEventListener("abort", onCallerAbort, { once: true });

  const handleLine = (line: string) => {
    if (!line.trim() || matchCount >= effectiveLimit) return;
    let json: unknown;
    try {
      json = JSON.parse(line);
    } catch {
      stderrLines.push(line);
      return;
    }
    const envelope = rgEnvelope.safeParse(json);
    if (!envelope.success) {
      stderrLines.push(line);
      return;
    }
    if (envelope.data.type !== "match") return;
    matchCount++;
    const match = rgMatch.safeParse(json);
    if (match.success && match.data.data.path !== undefined) {
      const { path, line_number: lineNumber, lines } = match.data.data;
      matches.push({ filePath: path.text, lineNumber, lineText: lines?.text });
    }
    if (matchCount >= effectiveLimit) {
      matchLimitReached = true;
      killedDueToLimit = true;
      stop.abort();
    }
  };

  let pending = "";
  const onOutput = (text: string) => {
    pending += text;
    for (let newline = pending.indexOf("\n"); newline !== -1; newline = pending.indexOf("\n")) {
      const line = pending.slice(0, newline);
      pending = pending.slice(newline + 1);
      handleLine(line);
    }
  };

  const result = await env.exec(
    shellJoin(["rg", ...args]),
    { onOutput },
    contextWithSignal(stop.signal, context),
  );
  signal?.removeEventListener("abort", onCallerAbort);
  if (pending !== "") handleLine(pending);

  if (aborted) throw new Error("Operation aborted");
  if (!result.ok) {
    if (result.error.code === "aborted" && killedDueToLimit) {
      // The match limit stopped rg on purpose.
    } else if (result.error.code === "spawn_error") {
      throw new Error(`Failed to run ripgrep: ${result.error.message}`);
    } else {
      throw new Error(result.error.message);
    }
  }
  const exitCode = result.ok ? result.value.exitCode : undefined;
  if (!killedDueToLimit && exitCode !== undefined && exitCode !== 0 && exitCode !== 1) {
    throw new Error(stderrLines.join("\n").trim() || `ripgrep exited with code ${exitCode}`);
  }
  if (matchCount === 0) {
    return { content: [{ type: "text", text: "No matches found" }], details: undefined };
  }

  const fileCache = new Map<string, string[]>();
  const getFileLines = async (filePath: string): Promise<string[]> => {
    const cached = fileCache.get(filePath);
    if (cached !== undefined) return cached;
    let lines: string[] = [];
    const content = await env.readTextFile(filePath, context);
    if (content.ok) lines = content.value.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
    fileCache.set(filePath, lines);
    return lines;
  };

  const outputLines: string[] = [];
  for (const match of matches) {
    if (contextValue === 0 && match.lineText !== undefined) {
      const relativePath = formatPath(match.filePath);
      const sanitized = match.lineText.replace(/\r\n/g, "\n").replace(/\r/g, "").replace(/\n$/, "");
      const truncated = truncateLine(sanitized);
      if (truncated.wasTruncated) linesTruncated = true;
      outputLines.push(`${relativePath}:${match.lineNumber}: ${truncated.text}`);
    } else {
      const block = await formatBlock(match, contextValue, formatPath, getFileLines);
      if (block.truncated) linesTruncated = true;
      outputLines.push(...block.lines);
    }
  }

  const truncation = truncateHead(outputLines.join("\n"), { maxLines: Number.MAX_SAFE_INTEGER });
  let output = truncation.content;
  const details: GrepToolDetails = {};
  const notices: string[] = [];
  if (matchLimitReached) {
    notices.push(
      `${effectiveLimit} matches limit reached. Use limit=${effectiveLimit * 2} for more, or refine pattern`,
    );
    details.matchLimitReached = effectiveLimit;
  }
  if (truncation.truncated) {
    notices.push(`${formatSize(DEFAULT_MAX_BYTES)} limit reached`);
    details.truncation = truncation;
  }
  if (linesTruncated) {
    notices.push(
      `Some lines truncated to ${GREP_MAX_LINE_LENGTH} chars. Use read tool to see full lines`,
    );
    details.linesTruncated = true;
  }
  if (notices.length > 0) output += `\n\n[${notices.join(". ")}]`;
  return {
    content: [{ type: "text", text: output }],
    details: Object.keys(details).length > 0 ? details : undefined,
  };
}

/** Whether the path is a directory, following one symlink. Undefined when the path does not exist. */
async function isDirectoryPath(
  env: ExecutionEnv,
  path: string,
  context: Context,
): Promise<boolean | undefined> {
  const info = await env.fileInfo(path, context);
  if (!info.ok) return undefined;
  if (info.value.kind !== "symlink") return info.value.kind === "directory";
  const target = await env.canonicalPath(path, context);
  if (!target.ok) return undefined;
  const resolved = await env.fileInfo(target.value, context);
  return resolved.ok && resolved.value.kind === "directory";
}

/** The match line with its context lines, marked `:` for the match and `-` for context, as pi formats them. */
async function formatBlock(
  match: Match,
  contextValue: number,
  formatPath: (filePath: string) => string,
  getFileLines: (filePath: string) => Promise<string[]>,
): Promise<{ lines: string[]; truncated: boolean }> {
  const relativePath = formatPath(match.filePath);
  const lines = await getFileLines(match.filePath);
  if (lines.length === 0)
    return {
      lines: [`${relativePath}:${match.lineNumber}: (unable to read file)`],
      truncated: false,
    };
  const start = contextValue > 0 ? Math.max(1, match.lineNumber - contextValue) : match.lineNumber;
  const end =
    contextValue > 0 ? Math.min(lines.length, match.lineNumber + contextValue) : match.lineNumber;
  const block: string[] = [];
  let truncated = false;
  for (let current = start; current <= end; current++) {
    const sanitized = (lines[current - 1] ?? "").replace(/\r/g, "");
    const { text, wasTruncated } = truncateLine(sanitized);
    if (wasTruncated) truncated = true;
    block.push(
      current === match.lineNumber
        ? `${relativePath}:${current}: ${text}`
        : `${relativePath}-${current}- ${text}`,
    );
  }
  return { lines: block, truncated };
}
