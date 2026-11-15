import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "@quietlabs/development-support/settled-test";
import { captureWorkspaceBaseline, restoreWorkspaceBaseline } from "./workspace-baseline";

let directory: string | undefined;
afterEach(async () => {
  if (directory) await rm(directory, { recursive: true, force: true });
  directory = undefined;
});

test("captures a named baseline and restores it through authenticated archive upload chunks", async () => {
  directory = await mkdtemp(join(tmpdir(), "quiet-workspace-baseline-"));
  const path = join(directory, "artifacts", "baseline.json");
  const archive = new TextEncoder().encode('{"workspace":{"files":[]}}');
  const captured = await captureWorkspaceBaseline(
    "unused",
    "unused",
    path,
    async () => new Response(archive),
  );
  expect(captured).toBe(createHash("sha256").update(archive).digest("hex"));
  expect(await readFile(path)).toEqual(Buffer.from(archive));

  const requests: { path: string; method: string; body?: Uint8Array }[] = [];
  const hash = await restoreWorkspaceBaseline("unused", "unused", path, async (url, init = {}) => {
    requests.push({
      path: url,
      method: init.method ?? "GET",
      body: init.body instanceof Uint8Array ? init.body : undefined,
    });
    return url.endsWith("/uploads")
      ? Response.json({ uploadId: "00000000-0000-4000-8000-000000000001" }, { status: 201 })
      : Response.json({ ok: true });
  });
  expect(hash).toBe(captured);
  expect(requests.map(({ method, path: requestPath }) => [method, requestPath])).toEqual([
    ["POST", "/v1/workspace/archive/uploads"],
    ["PUT", "/v1/workspace/archive/uploads/00000000-0000-4000-8000-000000000001/0"],
    ["POST", "/v1/workspace/archive/uploads/00000000-0000-4000-8000-000000000001/commit"],
  ]);
  expect(requests[1]?.body).toEqual(archive);
});

test("a failed restore response stops before committing", async () => {
  directory = await mkdtemp(join(tmpdir(), "quiet-workspace-baseline-"));
  const path = join(directory, "baseline.json");
  await writeFile(path, "baseline");
  await expect(
    restoreWorkspaceBaseline("unused", "unused", path, async () =>
      Response.json({ error: "failed" }, { status: 500 }),
    ),
  ).rejects.toThrow("Workspace baseline request failed (500)");
});
