import type { Context } from "@earendil-works/chord/context";
import type {
  EditOperations,
  FindOperations,
  LsOperations,
  ReadOperations,
  WriteOperations,
} from "@earendil-works/pi-coding-agent";
import type {
  ExecutionEnv,
  FileError,
  FileErrorCode,
  Result,
} from "@earendil-works/pi-durable/env";
import { SandboxExecutionEnv } from "./env";
import { detectSupportedImageMimeType, IMAGE_TYPE_SNIFF_BYTES } from "./image-type";

/** Node errno codes for Durable file errors, so pi tools that read `error.code` behave as they do locally. */
const ERRNO = {
  aborted: "ABORT_ERR",
  not_found: "ENOENT",
  permission_denied: "EACCES",
  not_directory: "ENOTDIR",
  is_directory: "EISDIR",
  invalid: "EINVAL",
  not_supported: "ENOTSUP",
  unknown: undefined,
} satisfies Record<FileErrorCode, string | undefined>;

/** Unwraps a Durable result into its value, or throws a Node-style error the way pi's local operations do. */
function valueOrThrow<T>(result: Result<T, FileError>): T {
  if (result.ok) return result.value;
  throw Object.assign(new Error(result.error.message), {
    code: ERRNO[result.error.code],
    path: result.error.path,
  });
}

/**
 * pi-coding-agent operations for the read tool, reading through `env`.
 * With a `SandboxExecutionEnv` it also recognises images from a file's first bytes.
 */
export function createSandboxReadOperations(env: ExecutionEnv, context: Context): ReadOperations {
  const operations: ReadOperations = {
    readFile: async (absolutePath) =>
      Buffer.from(valueOrThrow(await env.readBinaryFile(absolutePath, context))),
    access: async (absolutePath) => {
      valueOrThrow(await env.fileInfo(absolutePath, context));
    },
  };
  if (env instanceof SandboxExecutionEnv)
    operations.detectImageMimeType = async (absolutePath: string) =>
      detectSupportedImageMimeType(
        valueOrThrow(await env.readHead(absolutePath, IMAGE_TYPE_SNIFF_BYTES, context)),
      );
  return operations;
}

/** pi-coding-agent operations for the write tool. */
export function createSandboxWriteOperations(env: ExecutionEnv, context: Context): WriteOperations {
  return {
    writeFile: async (absolutePath, content) => {
      valueOrThrow(await env.writeFile(absolutePath, content, context));
    },
    mkdir: async (dir) => {
      valueOrThrow(await env.createDir(dir, { recursive: true }, context));
    },
  };
}

/** pi-coding-agent operations for the edit tool. */
export function createSandboxEditOperations(env: ExecutionEnv, context: Context): EditOperations {
  return {
    readFile: async (absolutePath) =>
      Buffer.from(valueOrThrow(await env.readBinaryFile(absolutePath, context))),
    writeFile: async (absolutePath, content) => {
      valueOrThrow(await env.writeFile(absolutePath, content, context));
    },
    access: async (absolutePath) => {
      valueOrThrow(await env.fileInfo(absolutePath, context));
    },
  };
}

/**
 * pi-coding-agent operations for the ls tool. `stat` describes symlinks rather than their targets, because
 * the environment's `fileInfo` does not follow links.
 */
export function createSandboxLsOperations(env: ExecutionEnv, context: Context): LsOperations {
  return {
    exists: async (absolutePath) => valueOrThrow(await env.exists(absolutePath, context)),
    stat: async (absolutePath) => {
      const info = valueOrThrow(await env.fileInfo(absolutePath, context));
      return { isDirectory: () => info.kind === "directory" };
    },
    readdir: async (absolutePath) =>
      valueOrThrow(await env.listDir(absolutePath, context)).map((entry) => entry.name),
  };
}

/**
 * pi-coding-agent operations for the find tool. `glob` runs `fd` through the environment's shell, with the same
 * arguments pi's local find uses; stderr is discarded because the shell merges it into the output.
 */
export function createSandboxFindOperations(env: ExecutionEnv, context: Context): FindOperations {
  return {
    exists: async (absolutePath) => valueOrThrow(await env.exists(absolutePath, context)),
    glob: async (pattern, cwd, options) => {
      const args = ["fd", "--glob", "--color=never", "--hidden", "--no-require-git"];
      for (const ignore of options.ignore) args.push("--exclude", ignore);
      args.push("--max-results", String(options.limit));
      let effectivePattern = pattern;
      if (pattern.includes("/")) {
        // fd matches full paths only with --full-path, and then a relative pattern needs a leading **/.
        args.push("--full-path");
        if (!pattern.startsWith("/") && !pattern.startsWith("**/") && pattern !== "**") {
          effectivePattern = `**/${pattern}`;
        }
      }
      args.push("--", effectivePattern, cwd);
      const command = `${shellJoin(args)} 2>/dev/null`;

      let output = "";
      const result = await env.exec(
        command,
        { cwd, onOutput: (text) => (output += text) },
        context,
      );
      if (!result.ok) throw new Error(result.error.message);
      const lines = output
        .split("\n")
        .map((line) => line.replace(/\r$/, "").trim())
        .filter((line) => line !== "");
      if (result.value.exitCode !== 0 && lines.length === 0) {
        throw new Error(`fd exited with code ${result.value.exitCode}`);
      }
      return lines;
    },
  };
}

/** Quotes each argument for `sh -c`, so the joined command runs exactly these arguments. */
export function shellJoin(args: string[]): string {
  return args.map((arg) => `'${arg.replaceAll("'", `'\\''`)}'`).join(" ");
}
