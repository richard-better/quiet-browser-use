import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cachedJudge } from "./judge-cache";

test("caches judge output by prompt, rubric and model", async () => {
  const directory = await mkdtemp(join(tmpdir(), "eval-judge-cache-"));
  try {
    let calls = 0;
    const ask = cachedJudge(async () => `reply-${++calls}`, {
      model: "judge-a",
      directory,
      rubric: "rubric-a",
    });
    expect(await ask("packet-a")).toBe("reply-1");
    expect(await ask("packet-a")).toBe("reply-1");
    const changedRubric = cachedJudge(async () => `reply-${++calls}`, {
      model: "judge-a",
      directory,
      rubric: "rubric-b",
    });
    expect(await changedRubric("packet-a")).toBe("reply-2");
    const changedModel = cachedJudge(async () => `reply-${++calls}`, {
      model: "judge-b",
      directory,
      rubric: "rubric-a",
    });
    expect(await changedModel("packet-a")).toBe("reply-3");
    expect(calls).toBe(3);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
