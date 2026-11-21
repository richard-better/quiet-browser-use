/**
 * The owner's OpenCode Go key: `OPENCODE_GO_KEY` when set, otherwise that one variable from the
 * checkout's `.env` (gitignored). The benchmark runs with `--no-env-file` so nothing else in that
 * file reaches it. The key stays in memory: the proxy sends it upstream and never to an arm.
 */
import { readFile } from "node:fs/promises";

export const OPENCODE_KEY_VARIABLE = "OPENCODE_GO_KEY";

/** The value of `name` in a dotenv file's text, unquoted; undefined when it is not there. */
export function dotenvValue(text: string, name: string): string | undefined {
  for (const line of text.split(/\r?\n/u)) {
    const match = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/u.exec(line);
    if (match?.[1] !== name) continue;
    const value = match[2]!;
    const quoted = /^(["'])(.*)\1$/u.exec(value);
    return quoted ? quoted[2] : value;
  }
  return undefined;
}

export async function readOpenCodeKey(envFile: string): Promise<string> {
  const fromEnvironment = process.env[OPENCODE_KEY_VARIABLE]?.trim();
  if (fromEnvironment) return fromEnvironment;
  const text = await readFile(envFile, "utf8").catch(() => "");
  const key = dotenvValue(text, OPENCODE_KEY_VARIABLE)?.trim();
  if (!key)
    throw new Error(
      `No OpenCode Go key: set ${OPENCODE_KEY_VARIABLE}, or put it in ${envFile} as ${OPENCODE_KEY_VARIABLE}=...`,
    );
  return key;
}
