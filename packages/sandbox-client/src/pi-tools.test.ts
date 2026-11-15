import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "@quietlabs/development-support/settled-test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Context } from "@earendil-works/chord/context";
import { createReadTool } from "@earendil-works/pi-coding-agent";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { type SandboxConnection } from "./client";
import { contextWithSignal } from "./context";
import { SandboxExecutionEnv } from "./env";
import { createSandboxGrepTool } from "./grep-tool";
import {
  createSandboxEditOperations,
  createSandboxFindOperations,
  createSandboxLsOperations,
  createSandboxReadOperations,
  createSandboxWriteOperations,
} from "./pi-operations";
import { startSandboxAgent, TEMP } from "./testing";

const context: Context = contextWithSignal(undefined);

/** Expects a promise to reject with an error carrying the given errno code. */
async function expectCode(promise: Promise<unknown>, code: string): Promise<void> {
  const error = await promise.then(
    () => undefined,
    (caught: NodeJS.ErrnoException) => caught,
  );
  expect(error?.code).toBe(code);
}

/** pi tool operations and the grep tool, run against an environment rooted at `root`. */
function piToolSuite(make: (root: string) => ExecutionEnv) {
  let root: string;
  let env: ExecutionEnv;

  beforeEach(async () => {
    root = await mkdtemp(join(TEMP, "sandbox-pi-"));
    env = make(root);
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  describe("read, write and edit operations", () => {
    test("read returns the bytes and access rejects missing paths with ENOENT", async () => {
      await writeFile(join(root, "a.txt"), "content");
      const read = createSandboxReadOperations(env, context);
      expect((await read.readFile(join(root, "a.txt"))).toString()).toBe("content");
      await read.access(join(root, "a.txt"));
      await expectCode(read.access(join(root, "missing.txt")), "ENOENT");
    });

    test("read rejects a directory with EISDIR", async () => {
      await mkdir(join(root, "dir"));
      await expectCode(
        createSandboxReadOperations(env, context).readFile(join(root, "dir")),
        "EISDIR",
      );
    });

    test("write creates directories and writes the content", async () => {
      const write = createSandboxWriteOperations(env, context);
      await write.mkdir(join(root, "x/y"));
      await write.writeFile(join(root, "x/y/z.txt"), "written");
      expect(await readFile(join(root, "x/y/z.txt"), "utf8")).toBe("written");
    });

    test("edit reads, writes and checks access", async () => {
      await writeFile(join(root, "e.txt"), "before");
      const edit = createSandboxEditOperations(env, context);
      await edit.access(join(root, "e.txt"));
      expect((await edit.readFile(join(root, "e.txt"))).toString()).toBe("before");
      await edit.writeFile(join(root, "e.txt"), "after");
      expect(await readFile(join(root, "e.txt"), "utf8")).toBe("after");
      await expectCode(edit.access(join(root, "missing.txt")), "ENOENT");
    });
  });

  describe("ls operations", () => {
    test("lists names and tells directories from files", async () => {
      await writeFile(join(root, "f.txt"), "f");
      await mkdir(join(root, "d"));
      const ls = createSandboxLsOperations(env, context);
      expect(await ls.exists(join(root, "f.txt"))).toBe(true);
      expect(await ls.exists(join(root, "nope"))).toBe(false);
      expect((await ls.stat(join(root, "d"))).isDirectory()).toBe(true);
      expect((await ls.stat(join(root, "f.txt"))).isDirectory()).toBe(false);
      expect([...(await ls.readdir(root))].sort()).toEqual(["d", "f.txt"]);
    });
  });

  describe("find operations", () => {
    test("globs files, honouring ignores and the result limit", async () => {
      await mkdir(join(root, "src/nested"), { recursive: true });
      await mkdir(join(root, "node_modules/pkg"), { recursive: true });
      await writeFile(join(root, "src/a.ts"), "a");
      await writeFile(join(root, "src/nested/b.ts"), "b");
      await writeFile(join(root, "node_modules/pkg/c.ts"), "c");
      await writeFile(join(root, "readme.md"), "r");
      const find = createSandboxFindOperations(env, context);
      const ignore = ["**/node_modules/**", "**/.git/**"];

      const all = (await find.glob("*.ts", root, { ignore, limit: 1000 }))
        .map((path) => path.slice(root.length + 1))
        .sort();
      expect(all).toEqual(["src/a.ts", "src/nested/b.ts"]);

      const scoped = (await find.glob("src/**/*.ts", root, { ignore, limit: 1000 }))
        .map((path) => path.slice(root.length + 1))
        .sort();
      expect(scoped).toEqual(["src/a.ts", "src/nested/b.ts"]);

      expect(await find.glob("*.ts", root, { ignore, limit: 1 })).toHaveLength(1);
      expect(await find.glob("*.rs", root, { ignore, limit: 1000 })).toEqual([]);
    });
  });

  describe("grep tool", () => {
    test("prints matches as path:line: text with paths relative to the search directory", async () => {
      await mkdir(join(root, "lib"));
      await writeFile(join(root, "lib/a.ts"), "first\nneedle here\nlast\n");
      await writeFile(join(root, "b.txt"), "no match\n");
      const tool = createSandboxGrepTool(root, env);
      const result = await tool.execute("call", { pattern: "needle" });
      expect(result.content).toEqual([{ type: "text", text: "lib/a.ts:2: needle here" }]);
    });

    test("prints context lines with - separators", async () => {
      await writeFile(join(root, "c.txt"), "one\ntwo\nthree\nfour\n");
      const tool = createSandboxGrepTool(root, env);
      const result = await tool.execute("call", { pattern: "three", path: "c.txt", context: 1 });
      expect(result.content).toEqual([
        { type: "text", text: "c.txt-2- two\nc.txt:3: three\nc.txt-4- four" },
      ]);
    });

    test("reports no matches, literal and ignore-case search, and the limit notice", async () => {
      await writeFile(join(root, "m.txt"), "Foo.bar\nfoo.bar\nFOO.BAR\n");
      const tool = createSandboxGrepTool(root, env);
      expect((await tool.execute("call", { pattern: "absent" })).content).toEqual([
        { type: "text", text: "No matches found" },
      ]);
      const literal = await tool.execute("call", { pattern: "Foo.bar", literal: true });
      expect(literal.content[0]).toEqual({ type: "text", text: "m.txt:1: Foo.bar" });
      const insensitive = await tool.execute("call", {
        pattern: "foo",
        ignoreCase: true,
        literal: true,
        limit: 2,
      });
      // SAFETY: grep returns exactly one text block; the expectations above fail first if it does not.
      const text = (insensitive.content[0] as { text: string }).text;
      expect(text).toContain("m.txt:1: Foo.bar");
      expect(text).toContain("[2 matches limit reached. Use limit=4 for more, or refine pattern]");
      expect(insensitive.details).toEqual({ matchLimitReached: 2 });
    });

    test("throws for a missing search path", async () => {
      const tool = createSandboxGrepTool(root, env);
      await expect(tool.execute("call", { pattern: "x", path: "nowhere" })).rejects.toThrow(
        "Path not found",
      );
    });
  });
}

describe("pi tool operations on NodeExecutionEnv", () => {
  piToolSuite((root) => new NodeExecutionEnv({ cwd: root }));
});

describe("pi tool operations on SandboxExecutionEnv", () => {
  let agent: { connection: SandboxConnection; close: () => void } | undefined;

  beforeAll(async () => {
    agent = await startSandboxAgent();
  });

  afterAll(() => {
    agent?.close();
  });

  piToolSuite(
    (root) =>
      new SandboxExecutionEnv({
        // SAFETY: beforeAll starts the agent before any test body builds an environment.
        connection: (agent as { connection: SandboxConnection }).connection,
        id: "sandbox-pi-tools",
        cwd: root,
        policy: { read: [root, TEMP], write: [root, TEMP] },
        env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
      }),
  );
});

describe("pi read tool on SandboxExecutionEnv", () => {
  let agent: Awaited<ReturnType<typeof startSandboxAgent>>;
  let root: string;

  beforeAll(async () => {
    agent = await startSandboxAgent();
  });
  afterAll(() => agent.close());
  beforeEach(async () => {
    root = await mkdtemp(join(TEMP, "sandbox-read-image-"));
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  test("returns a PNG as an image", async () => {
    // A 1x1 transparent PNG.
    const png = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
      "base64",
    );
    await writeFile(join(root, "pixel.png"), png);
    const env = new SandboxExecutionEnv({
      connection: agent.connection,
      id: "sandbox-read-image",
      cwd: root,
      policy: { read: [root], write: [root] },
    });
    const tool = createReadTool(root, {
      operations: createSandboxReadOperations(env, contextWithSignal(undefined)),
    });
    const result = await tool.execute("call", { path: "pixel.png" });
    expect(result.content.some((part) => part.type === "image")).toBe(true);
  });
});
