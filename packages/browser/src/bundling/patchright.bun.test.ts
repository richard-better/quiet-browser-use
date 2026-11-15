import { expect, test } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { patchrightFiles } from "./index";

test("a bundle of patchright runs after the package it was bundled from is deleted", async () => {
  const root = mkdtempSync(join(tmpdir(), "patchright-bundle-"));
  try {
    // The copy keeps the package's name, which the plugin matches, and is deleted before the run.
    const source = join(root, "build", "node_modules", "patchright-core");
    cpSync(dirname(Bun.resolveSync("patchright-core/package.json", import.meta.dir)), source, {
      recursive: true,
    });
    const entry = join(root, "build", "entry.ts");
    writeFileSync(
      entry,
      [
        `import { utils } from ${JSON.stringify(join(source, "lib/coreBundle.js"))};`,
        "const image = { width: 1, height: 1, data: new Uint8Array([255, 0, 0, 255]) };",
        "console.log(JSON.stringify({ webp: utils.encodeWebp(image, { lossless: true }).length }));",
        "",
      ].join("\n"),
    );
    const bundleDirectory = join(root, "bundle");
    mkdirSync(bundleDirectory);
    const built = await Bun.build({
      entrypoints: [entry],
      target: "bun",
      outdir: bundleDirectory,
      plugins: [patchrightFiles],
      // The binary drives Chromium over CDP, so patchright's BiDi transport is not bundled.
      external: ["chromium-bidi", "chromium-bidi/*"],
    });
    expect(built.success).toBe(true);
    rmSync(join(root, "build"), { recursive: true, force: true });

    const run = Bun.spawn([process.execPath, join(bundleDirectory, "entry.js")], {
      cwd: bundleDirectory,
      stdout: "pipe",
      stderr: "pipe",
    });
    const [code, stdout, stderr] = await Promise.all([
      run.exited,
      new Response(run.stdout).text(),
      new Response(run.stderr).text(),
    ]);
    expect(stderr).toBe("");
    expect(code).toBe(0);
    expect(JSON.parse(stdout.trim()).webp).toBeGreaterThan(0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 120_000);
