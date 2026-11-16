/**
 * The owner's Codex sign-in, read from his Quiet installation without this repository depending
 * on Quiet's vault. A small reader runs inside a Quiet checkout (`QUIET_CHECKOUT`, by default the
 * owner's) through its own pinned Bun: Quiet's `readOwnerCodexOAuth` copies the installation's
 * vault into a private temporary directory, opens the copy and reads the `codex-oauth` secret.
 * The installation is never written to.
 *
 * The secret crosses only the reader's stdout pipe into this process's memory. It is never written
 * to disk or a log: the reader's stderr carries only Quiet's notice of what it read and from
 * where, and no error here quotes what the reader printed.
 */
import { spawn } from "node:child_process";
import { codexCredential, type CodexCredential } from "./codex/protocol";

const DEFAULT_QUIET_CHECKOUT = "/Users/richard/dev/gh/richard-better/assistant-app";
const READER = `const { readOwnerCodexOAuth } = await import("@quietlabs/evals/owner-key");
const owner = await readOwnerCodexOAuth();
console.error(owner.notice);
process.stdout.write(owner.secret.reveal());`;

/** The `codex-oauth` JSON the owner's Quiet installation holds, as text. */
export async function readOwnerCodexOAuth(
  checkout = process.env.QUIET_CHECKOUT ?? DEFAULT_QUIET_CHECKOUT,
): Promise<string> {
  const child = spawn("mise", ["exec", "--", "bun", "-e", READER], {
    cwd: checkout,
    stdio: ["ignore", "pipe", "inherit"],
    timeout: 120_000,
  });
  const chunks: Buffer[] = [];
  child.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
  const code = await new Promise<number | null>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", resolve);
  });
  if (code !== 0)
    throw new Error(
      `Reading the Codex sign-in from the Quiet checkout at ${checkout} failed (exit ${code}); its error is above. Set QUIET_CHECKOUT to another checkout, or CODEX_OAUTH to the sign-in itself.`,
    );
  return Buffer.concat(chunks).toString("utf8");
}

/**
 * The access token and account id from `codex-oauth` JSON. A malformed value is refused without
 * quoting it, since a parser's message would show the text around the fault.
 */
export function parseCodexOAuth(raw: string): CodexCredential {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new Error("The Codex sign-in is not JSON.");
  }
  const parsed = codexCredential.safeParse(value);
  if (!parsed.success)
    throw new Error(
      "The Codex sign-in is not codex-oauth JSON with an access token and an account id.",
    );
  return parsed.data;
}
