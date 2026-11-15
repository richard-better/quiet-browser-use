import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "@quietlabs/development-support/settled-test";
import { link, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Context } from "@earendil-works/chord/context";
import {
  type ExecutionEnv,
  type Result,
  type ShellExecOptions,
  FileError,
  ExecutionError,
} from "@earendil-works/pi-durable/env";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { type SandboxConnection } from "./client";
import { contextWithSignal } from "./context";
import { SandboxExecutionEnv } from "./env";
import { startSandboxAgent, TEMP } from "./testing";

const context: Context = contextWithSignal(undefined);

/** Asserts a successful result and returns its value. */
function valueOf<T, E>(result: Result<T, E>): T {
  if (!result.ok) throw new Error(`expected ok, got ${JSON.stringify(result.error)}`);
  return result.value;
}

function errorOf<T, E extends Error>(result: Result<T, E>): E {
  if (result.ok) throw new Error(`expected an error, got ${JSON.stringify(result.value)}`);
  return result.error;
}

/** Runs a command and collects its output text. */
async function run(
  env: ExecutionEnv,
  command: string,
  options?: ShellExecOptions,
  signal?: AbortSignal,
) {
  let output = "";
  const result = await env.exec(
    command,
    { ...options, onOutput: (text) => (output += text) },
    contextWithSignal(signal),
  );
  return { result, output };
}

/** The shared behaviour every `ExecutionEnv` must have. `make` builds an environment rooted at `root`. */
function contractSuite(make: (root: string) => ExecutionEnv) {
  let root: string;
  let env: ExecutionEnv;

  beforeEach(async () => {
    root = await mkdtemp(join(TEMP, "sandbox-contract-"));
    env = make(root);
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  describe("files", () => {
    test("reads text and reports not_found for a missing file", async () => {
      await writeFile(join(root, "a.txt"), "hello\nworld");
      expect(valueOf(await env.readTextFile("a.txt", context))).toBe("hello\nworld");
      const missing = errorOf(await env.readTextFile("missing.txt", context));
      expect(missing).toBeInstanceOf(FileError);
      expect(missing.code).toBe("not_found");
    });

    test("reports is_directory when reading a directory", async () => {
      await mkdir(join(root, "dir"));
      expect(errorOf(await env.readTextFile("dir", context)).code).toBe("is_directory");
      expect(errorOf(await env.readBinaryFile("dir", context)).code).toBe("is_directory");
    });

    test("reads binary content byte for byte", async () => {
      const bytes = Uint8Array.from([0, 1, 2, 255, 254]);
      await writeFile(join(root, "b.bin"), bytes);
      expect(Array.from(valueOf(await env.readBinaryFile("b.bin", context)))).toEqual(
        Array.from(bytes),
      );
    });

    test("writes text, creating missing parent directories", async () => {
      valueOf(await env.writeFile("deep/er/file.txt", "content", context));
      expect(await readFile(join(root, "deep/er/file.txt"), "utf8")).toBe("content");
    });

    test("overwrites on write and extends on append", async () => {
      valueOf(await env.writeFile("f.txt", "first", context));
      valueOf(await env.writeFile("f.txt", "second", context));
      valueOf(await env.appendFile("f.txt", "+more", context));
      expect(await readFile(join(root, "f.txt"), "utf8")).toBe("second+more");
    });

    test("reads multi-byte text across read chunk boundaries", async () => {
      const text = "é€😀".repeat(60_000);
      await writeFile(join(root, "big.txt"), text);
      expect(valueOf(await env.readTextFile("big.txt", context))).toBe(text);
    });

    test("reads lines with and without a final newline", async () => {
      await writeFile(join(root, "lines.txt"), "a\nb\r\nc");
      expect(valueOf(await env.readTextLines("lines.txt", undefined, context))).toEqual([
        "a",
        "b\r",
        "c",
      ]);
      expect(valueOf(await env.readTextLines("lines.txt", { maxLines: 2 }, context))).toEqual([
        "a",
        "b\r",
      ]);
      expect(valueOf(await env.readTextLines("lines.txt", { maxLines: 0 }, context))).toEqual([]);
    });

    test("line reader reports termination and returns undefined at the end", async () => {
      const line = "x".repeat(1000) + "é\n";
      await writeFile(join(root, "reader.txt"), line.repeat(200) + "tail");
      const reader = valueOf(await env.openTextLineReader("reader.txt", context));
      let count = 0;
      for (;;) {
        const next = valueOf(await reader.readLine(context));
        if (next === undefined) break;
        count++;
        if (count <= 200) expect(next).toEqual({ text: line.slice(0, -1), terminated: true });
        else expect(next).toEqual({ text: "tail", terminated: false });
      }
      expect(count).toBe(201);
      await reader.close(context);
    });

    test("opening a missing file fails with not_found", async () => {
      expect(errorOf(await env.openTextLineReader("nope.txt", context)).code).toBe("not_found");
    });

    test("truncates and extends a file", async () => {
      await writeFile(join(root, "t.txt"), "abcdef");
      valueOf(await env.truncateFile("t.txt", 3, context));
      expect(await readFile(join(root, "t.txt"), "utf8")).toBe("abc");
      valueOf(await env.truncateFile("t.txt", 5, context));
      expect((await readFile(join(root, "t.txt"))).length).toBe(5);
      expect(errorOf(await env.truncateFile("t.txt", -1, context)).code).toBe("invalid");
      expect(errorOf(await env.truncateFile("nope.txt", 0, context)).code).toBe("not_found");
    });

    test("flushes an existing file and reports not_found otherwise", async () => {
      await writeFile(join(root, "flush.txt"), "x");
      valueOf(await env.flushFile("flush.txt", context));
      expect(errorOf(await env.flushFile("nope.txt", context)).code).toBe("not_found");
    });

    test("renames a file and reports not_found for a missing source", async () => {
      await writeFile(join(root, "from.txt"), "moved");
      valueOf(await env.renameFile("from.txt", "to.txt", context));
      expect(await readFile(join(root, "to.txt"), "utf8")).toBe("moved");
      expect(errorOf(await env.renameFile("from.txt", "again.txt", context)).code).toBe(
        "not_found",
      );
    });

    test("describes files, directories and symlinks without following links", async () => {
      await writeFile(join(root, "file.txt"), "12345");
      await mkdir(join(root, "dir"));
      await symlink(join(root, "file.txt"), join(root, "link"));
      const file = valueOf(await env.fileInfo("file.txt", context));
      expect(file).toMatchObject({
        name: "file.txt",
        path: join(root, "file.txt"),
        kind: "file",
        size: 5,
      });
      expect(valueOf(await env.fileInfo("dir", context)).kind).toBe("directory");
      expect(valueOf(await env.fileInfo("link", context)).kind).toBe("symlink");
      expect(errorOf(await env.fileInfo("nope", context)).code).toBe("not_found");
    });

    test("lists directory entries by name", async () => {
      await writeFile(join(root, "b.txt"), "b");
      await mkdir(join(root, "a"));
      const entries = valueOf(await env.listDir(root, context));
      expect(entries.map((entry) => [entry.name, entry.kind]).sort()).toEqual([
        ["a", "directory"],
        ["b.txt", "file"],
      ]);
      expect(entries.find((entry) => entry.name === "b.txt")?.path).toBe(join(root, "b.txt"));
    });

    test("canonicalises symlinks and reports exists", async () => {
      await writeFile(join(root, "real.txt"), "r");
      await symlink(join(root, "real.txt"), join(root, "alias"));
      expect(valueOf(await env.canonicalPath("alias", context))).toBe(join(root, "real.txt"));
      expect(valueOf(await env.exists("real.txt", context))).toBe(true);
      expect(valueOf(await env.exists("missing.txt", context))).toBe(false);
    });

    test("creates directories and removes them with the documented options", async () => {
      valueOf(await env.createDir("x/y/z", undefined, context));
      expect(valueOf(await env.fileInfo("x/y/z", context)).kind).toBe("directory");
      await writeFile(join(root, "x/y/z/f.txt"), "f");
      expect(errorOf(await env.remove("x", undefined, context)).code).toBeDefined();
      valueOf(await env.remove("x", { recursive: true }, context));
      expect(valueOf(await env.exists("x", context))).toBe(false);
      valueOf(await env.remove("never-existed", { force: true }, context));
      expect(errorOf(await env.remove("never-existed", undefined, context)).code).toBe("not_found");
    });

    test("creates temporary directories and files that exist", async () => {
      const dir = valueOf(await env.createTempDir("scratch-", context));
      expect(valueOf(await env.fileInfo(dir, context)).kind).toBe("directory");
      const file = valueOf(await env.createTempFile({ prefix: "p-", suffix: ".log" }, context));
      expect(file.endsWith(".log")).toBe(true);
      expect(valueOf(await env.fileInfo(file, context)).size).toBe(0);
    });

    test("resolves relative paths against cwd and joins parts", async () => {
      expect(valueOf(await env.absolutePath("a/../b.txt", context))).toBe(join(root, "b.txt"));
      expect(valueOf(await env.absolutePath("/abs/x", context))).toBe("/abs/x");
      expect(valueOf(await env.joinPath(["a", "b", "c.txt"], context))).toBe("a/b/c.txt");
    });
  });

  describe("exec", () => {
    test("reports the exit code and streams output", async () => {
      const { result, output } = await run(env, "echo hi; exit 0");
      expect(valueOf(result)).toEqual({ exitCode: 0 });
      expect(output).toBe("hi\n");
    });

    test("reports a non-zero exit code as a value", async () => {
      expect(valueOf((await run(env, "exit 3")).result)).toEqual({ exitCode: 3 });
    });

    test("merges stderr into the output", async () => {
      const { output } = await run(env, "echo out; echo err >&2");
      expect(output).toContain("out\n");
      expect(output).toContain("err\n");
    });

    test("runs in cwd or in the option's directory", async () => {
      await mkdir(join(root, "sub"));
      expect((await run(env, "pwd")).output.trim()).toBe(root);
      expect((await run(env, "pwd", { cwd: "sub" })).output.trim()).toBe(join(root, "sub"));
    });

    test("passes the env option to the command", async () => {
      const { output } = await run(env, "echo $SANDBOX_TEST_VALUE", {
        env: { SANDBOX_TEST_VALUE: "value" },
      });
      expect(output).toBe("value\n");
    });

    test("fails with spawn_error for a missing working directory", async () => {
      const failure = errorOf((await run(env, "true", { cwd: "missing-dir" })).result);
      expect(failure).toBeInstanceOf(ExecutionError);
      expect(failure.code).toBe("spawn_error");
    });

    test("decodes multi-byte output split across chunks", async () => {
      const text = "é€😀".repeat(40_000);
      await writeFile(join(root, "wide.txt"), text);
      const { result, output } = await run(env, "cat wide.txt");
      expect(valueOf(result)).toEqual({ exitCode: 0 });
      expect(output).toBe(text);
    });

    test("stops a command after its timeout", async () => {
      const started = Date.now();
      const failure = errorOf((await run(env, "sleep 5", { timeout: 0.2 })).result);
      expect(failure.code).toBe("timeout");
      expect(failure.message).toBe("timeout:0.2");
      expect(Date.now() - started).toBeLessThan(4000);
    });

    test("rejects an invalid timeout", async () => {
      expect(errorOf((await run(env, "true", { timeout: 0 })).result).code).toBe("timeout");
    });

    test("stops a command when its signal aborts", async () => {
      const controller = new AbortController();
      setTimeout(() => controller.abort(), 100);
      const failure = errorOf((await run(env, "sleep 5", undefined, controller.signal)).result);
      expect(failure.code).toBe("aborted");
    });

    test("fails with callback_error when the output callback throws", async () => {
      const result = await env.exec(
        "echo boom",
        {
          onOutput: () => {
            throw new Error("callback broke");
          },
        },
        context,
      );
      const failure = errorOf(result);
      expect(failure.code).toBe("callback_error");
      expect(failure.message).toBe("callback broke");
    });

    test("writes the complete output to a spill file once the thresholds are exceeded", async () => {
      const { result, output } = await run(env, "seq 1 20000", {
        spill: { afterBytes: 1000, afterLines: 100 },
      });
      const value = valueOf(result);
      expect(value.exitCode).toBe(0);
      expect(value.spillPath).toBeDefined();
      expect(await readFile(value.spillPath ?? "", "utf8")).toBe(output);
    });

    test("keeps small output in memory", async () => {
      const value = valueOf(
        (await run(env, "echo small", { spill: { afterBytes: 1000, afterLines: 100 } })).result,
      );
      expect(value.spillPath).toBeUndefined();
    });
  });
}

describe("NodeExecutionEnv contract", () => {
  contractSuite((root) => new NodeExecutionEnv({ cwd: root }));
});

describe("SandboxExecutionEnv contract", () => {
  let agent: { connection: SandboxConnection; close: () => void } | undefined;

  beforeAll(async () => {
    agent = await startSandboxAgent();
  });

  afterAll(() => {
    agent?.close();
  });

  contractSuite(
    (root) =>
      new SandboxExecutionEnv({
        // SAFETY: beforeAll starts the agent before any test body builds an environment.
        connection: (agent as { connection: SandboxConnection }).connection,
        id: "sandbox-contract",
        cwd: root,
        policy: { read: [root, TEMP], write: [root, TEMP] },
        env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
      }),
  );
});

describe("SandboxExecutionEnv run", () => {
  let agent: Awaited<ReturnType<typeof startSandboxAgent>> | undefined;
  let root: string;
  let env: SandboxExecutionEnv;

  beforeAll(async () => {
    agent = await startSandboxAgent();
  });
  afterAll(() => agent?.close());
  beforeEach(async () => {
    if (!agent) throw new Error("The sandbox agent did not start.");
    root = await mkdtemp(join(TEMP, "sandbox-run-"));
    env = new SandboxExecutionEnv({
      connection: agent.connection,
      id: "sandbox-run",
      cwd: root,
      policy: { read: [root, TEMP], write: [root, TEMP] },
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
    });
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  test("tells a hard link and a symbolic link to a file from a copy of it", async () => {
    await writeFile(join(root, "file"), "same");
    await writeFile(join(root, "copy"), "same");
    await link(join(root, "file"), join(root, "hard"));
    await symlink(join(root, "file"), join(root, "soft"));
    const identity = async (name: string) => valueOf(await env.fileIdentity(name, context));
    const file = await identity("file");
    expect(file.links).toBe(2);
    expect(await identity("hard")).toEqual(file);
    expect(await identity("soft")).toEqual(file);
    expect((await identity("copy")).inode).not.toBe(file.inode);
    expect((await env.fileIdentity("missing", context)).ok).toBe(false);
  });

  test("scans a tree in one request, with where its links lead", async () => {
    await mkdir(join(root, "tree/inner"), { recursive: true });
    await writeFile(join(root, "tree/inner/file"), "content");
    await symlink(join(root, "tree/inner"), join(root, "tree/link"));
    const { entries } = valueOf(await env.scanTree(["tree", "absent"], context, { within: root }));
    const at = (path: string) => entries.find((entry) => entry.path === join(root, path));
    expect(at("tree/inner/file")).toMatchObject({ kind: "file", size: 7, links: 1 });
    expect(at("tree/link")).toMatchObject({
      kind: "symlink",
      target: join(root, "tree/inner"),
      resolved: join(root, "tree/inner"),
    });
    expect(at("absent")).toEqual({ path: join(root, "absent"), kind: "missing" });
  });

  test("streams raw bytes and feeds stdin", async () => {
    const chunks: Uint8Array[] = [];
    const result = await env.run(["/bin/sh", "-c", "cat; printf '\\377'"], {
      stdin: "from stdin",
      onOutput: (chunk) => chunks.push(chunk),
    });
    expect(valueOf(result).exitCode).toBe(0);
    expect(Buffer.concat(chunks)).toEqual(Buffer.from([...Buffer.from("from stdin"), 0xff]));
  });

  test("feeds a stdin larger than the frame header limit", async () => {
    const stdin = "x".repeat(3 * 1024 * 1024);
    let output = "";
    const result = await env.run(["/bin/sh", "-c", "wc -c"], {
      stdin,
      onOutput: (chunk) => (output += new TextDecoder().decode(chunk)),
    });
    expect(valueOf(result).exitCode).toBe(0);
    expect(output.trim()).toBe(String(stdin.length));
  });

  test("gives a scratch TMPDIR that is removed afterwards", async () => {
    let output = "";
    const result = await env.run(["/bin/sh", "-c", 'touch "$TMPDIR/x" && printf %s "$TMPDIR"'], {
      scratch: true,
      onOutput: (chunk) => (output += new TextDecoder().decode(chunk)),
    });
    expect(valueOf(result).exitCode).toBe(0);
    expect(output.length).toBeGreaterThan(0);
    expect(await Bun.file(join(output, "x")).exists()).toBe(false);
  });

  test("aborts with the process group", async () => {
    const controller = new AbortController();
    const running = env.run(["/bin/sh", "-c", "sleep 30"], { signal: controller.signal });
    setTimeout(() => controller.abort(), 50);
    expect(errorOf(await running).code).toBe("aborted");
  });
  test("reads ranges of a regular file with eof at the end", async () => {
    await writeFile(join(root, "range.txt"), "0123456789");
    const middle = valueOf(await env.readRange("range.txt", 2, 3, context));
    expect(new TextDecoder().decode(middle.bytes)).toBe("234");
    expect(middle.eof).toBe(false);
    const tail = valueOf(await env.readRange(join(root, "range.txt"), 8, 10, context));
    expect(new TextDecoder().decode(tail.bytes)).toBe("89");
    expect(tail.eof).toBe(true);
    const past = valueOf(await env.readRange("range.txt", 50, 4, context));
    expect(past.bytes.length).toBe(0);
    expect(past.eof).toBe(true);
  });

  test("reports is_directory for a range of a directory", async () => {
    await mkdir(join(root, "ranged-dir"));
    expect(errorOf(await env.readRange("ranged-dir", 0, 4, context)).code).toBe("is_directory");
  });
});
