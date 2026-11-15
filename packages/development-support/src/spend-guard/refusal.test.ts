import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const guard = join(import.meta.dir, "index.ts");

/** Every model the price table lists, plus a provider-prefixed variant matched by prefix. */
const models = [
  "@cf/cloudflare/clef",
  "@cf/cloudflare/clef-flash",
  "jev",
  "gemini-3.8-flash",
  "gemini-3.7-flash",
  "gemini-3.5-flash",
  "gemini-3.1-flash-lite",
  "gemini-3.1-pro-preview",
  "gemini-2.5-computer-use-preview-10-2025",
  "gpt-6.1-sol",
  "gpt-6-sol",
  "gpt-6-luna",
  "gpt-6-astra",
  "claude-haiku-5-5",
  "claude-sonnet-5-5",
  "claude-opus-5-5",
  "claude-fable-5-1",
  "google/gemini-3.8-flash-preview",
];

const sources = {
  bill: "owner's Workers AI bill, 2026-10-14",
  workersAI: "Pi 1.2.0 model registry (cloudflare-workers-ai), read 2026-10-15; uncertain",
  typesafe: "TypeSafe pricing, 2026-10",
  google: "Pi 1.3.0 model registry (google), read 2026-10-30",
  openai: "Pi 1.3.0 model registry (openai, openai-codex), read 2026-10-30; uncertain",
  anthropic: "Pi 1.3.0 model registry (anthropic), read 2026-10-30",
};
const line = (model: string, usd: string, input: string, output: string, source: string) =>
  `  ${model}: 1 call x ~1,000,000 input / ~1,000,000 output tokens: about ${usd} ` +
  `(${input}/M in, ${output}/M out; ${source})`;

test("a run refused for lack of a cap prints the price of every model and exits with status 2", async () => {
  const directory = await mkdtemp(join(tmpdir(), "quiet-spend-guard-refusal-"));
  try {
    const script = join(directory, "script.ts");
    await writeFile(
      script,
      `import { startPaidRun } from ${JSON.stringify(guard)};
startPaidRun({
  name: "Every priced model",
  plan: ${JSON.stringify(models)}.map((model) => ({ model, calls: 1, inputTokens: 1_000_000, outputTokens: 1_000_000 })),
});
console.log("started");`,
    );
    const environment = { ...process.env };
    delete environment.QUIET_MAX_SPEND_USD;
    const child = Bun.spawn([process.execPath, script], {
      env: environment,
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    expect(code).toBe(2);
    expect(stdout).toBe("");
    expect(stderr).toBe(
      [
        "Every priced model would make ~18 paid calls costing about $298.57.",
        line("@cf/cloudflare/clef", "$0.24", "$0.24", "$0", sources.bill),
        line("@cf/cloudflare/clef-flash", "$0.09", "$0.09", "$0", sources.workersAI),
        line("jev", "$0.042", "$0.042", "$0", sources.typesafe),
        line("gemini-3.8-flash", "$4.50", "$0.75", "$3.75", sources.google),
        line("gemini-3.7-flash", "$4.50", "$0.75", "$3.75", sources.google),
        line("gemini-3.5-flash", "$10.50", "$1.5", "$9", sources.google),
        line("gemini-3.1-flash-lite", "$1.75", "$0.25", "$1.5", sources.google),
        line("gemini-3.1-pro-preview", "$22.00", "$4", "$18", sources.google),
        line("gemini-2.5-computer-use-preview-10-2025", "$17.50", "$2.5", "$15", sources.google),
        line("gpt-6.1-sol", "$19.00", "$4", "$15", sources.openai),
        line("gpt-6-sol", "$19.00", "$4", "$15", sources.openai),
        line("gpt-6-luna", "$0.95", "$0.2", "$0.75", sources.openai),
        line("gpt-6-astra", "$95.00", "$20", "$75", sources.openai),
        line("claude-haiku-5-5", "$3.00", "$0.5", "$2.5", sources.anthropic),
        line("claude-sonnet-5-5", "$12.00", "$2", "$10", sources.anthropic),
        line("claude-opus-5-5", "$24.00", "$4", "$20", sources.anthropic),
        line("claude-fable-5-1", "$60.00", "$10", "$50", sources.anthropic),
        line("google/gemini-3.8-flash-preview", "$4.50", "$0.75", "$3.75", sources.google),
        "Agents: ask the owner before running it. To run it, pass --max-spend-usd=<cap> (or set " +
          "QUIET_MAX_SPEND_USD); the run stops before it would spend more than the cap.",
        "",
      ].join("\n"),
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
