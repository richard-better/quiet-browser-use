import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";

export type JudgeAsk = (prompt: string, signal?: AbortSignal) => Promise<string>;
const cachedReplySchema = z.object({ key: z.string(), text: z.string() });
export function cachedJudge(
  ask: JudgeAsk,
  options: { model: string; directory: string; rubric?: string },
): JudgeAsk {
  return async (prompt, signal) => {
    const key = createHash("sha256")
      .update(JSON.stringify({ model: options.model, rubric: options.rubric ?? "", prompt }))
      .digest("hex");
    const directory = options.directory;
    const path = join(directory, `${key}.json`);
    try {
      const cached = cachedReplySchema.parse(JSON.parse(await readFile(path, "utf8")));
      if (cached.key === key) return cached.text;
    } catch {}
    const text = await ask(prompt, signal);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await writeFile(path, JSON.stringify({ key, model: options.model, text }, null, 2), {
      mode: 0o600,
      flag: "wx",
    }).catch(async (error: NodeJS.ErrnoException) => {
      if (error.code !== "EEXIST") throw error;
    });
    return text;
  };
}
