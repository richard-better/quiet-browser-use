import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { PlaywrightBlocker } from "@ghostery/adblocker-playwright";

/**
 * QuickJS (the browser service's code sandbox) finds its WASM beside its own module, which a
 * bundle does not keep. The bundle imports the file instead, so a compiled binary embeds it and
 * a plain bundle writes it beside itself.
 */
const quickjsWasm: Bun.BunPlugin = {
  name: "browser-quickjs-wasm",
  setup(build) {
    build.onLoad(
      { filter: /quickjs-wasmfile-release-sync\/dist\/emscripten-module\.(mjs|cjs)$/u },
      async ({ path }) => {
        const source = await Bun.file(path).text();
        // Both ways the loader names the file: beside its script, or beside its module URL.
        const expression =
          /[A-Za-z_$][\w$]*\+"emscripten-module\.wasm"|\(new URL\("emscripten-module\.wasm",import\.meta\.url\)\)\.href/gu;
        const found = (source.match(expression) ?? []).length;
        if (found !== (path.endsWith(".mjs") ? 2 : 1))
          throw new Error("QuickJS WASM loader changed; update the browser's QuickJS bundling.");
        const wasm = JSON.stringify(join(dirname(path), "emscripten-module.wasm"));
        return {
          loader: "js",
          contents: path.endsWith(".mjs")
            ? `import quickjsWasm from ${wasm} with { type: "file" };\n${source.replace(expression, "quickjsWasm")}`
            : `const quickjsWasm = require(${wasm});\n${source.replace(expression, "quickjsWasm")}`,
        };
      },
    );
  },
};

/**
 * Patchright reads its package.json and browsers.json when it loads, and its WebP codec when it
 * encodes WebP, from its own directory, which a bundle keeps only as the build machine's path. The
 * bundle embeds those files instead: `require` of a file that is not JSON gives its embedded path,
 * which `readFileSync` accepts. Its Chromium app icon is only read by the recorder and trace viewer,
 * which Quiet does not run, so it is left alone.
 */
export const patchrightFiles: Bun.BunPlugin = {
  name: "browser-patchright-files",
  setup(build) {
    build.onLoad({ filter: /patchright-core\/lib\/coreBundle\.js$/u }, async ({ path }) => {
      const source = await Bun.file(path).text();
      const lib = dirname(path);
      const embedded = (file: string) => `require(${JSON.stringify(join(lib, file))})`;
      const replacements: [from: string, to: string][] = [
        [
          'require(import_path8.default.join(packageRoot, "package.json"))',
          embedded("../package.json"),
        ],
        [
          'require(import_path19.default.join(packageRoot, "browsers.json"))',
          embedded("../browsers.json"),
        ],
        ['import_path2.default.join(__dirname, "webp_codec.wasm")', embedded("webp_codec.wasm")],
      ];
      let contents = source;
      for (const [from, to] of replacements) {
        if (contents.split(from).length !== 2)
          throw new Error(
            `Patchright's ${from} changed; update the browser's patchright bundling.`,
          );
        contents = contents.replace(from, () => to);
      }
      return { loader: "js", contents };
    });
  },
};

/** The module the service reads the bundled ad and tracker engine's path from. */
const engineModule = fileURLToPath(new URL("../service/ad-blocker-engine.ts", import.meta.url));

/**
 * The Bun plugins every bundle that contains the browser service needs. Builds the ad and tracker
 * engine from the published filter lists into `workDirectory`, which must outlive the build, and
 * bundles it, so the service never fetches the lists when it starts.
 */
export async function browserBundlePlugins(workDirectory: string): Promise<Bun.BunPlugin[]> {
  const engine = (await PlaywrightBlocker.fromPrebuiltAdsAndTracking(fetch)).serialize();
  // A broken engine fails the build rather than the service's start.
  PlaywrightBlocker.deserialize(engine);
  await mkdir(workDirectory, { recursive: true });
  const path = join(workDirectory, "ads-and-tracking.engine");
  await writeFile(path, engine);
  const adBlockerEngine: Bun.BunPlugin = {
    name: "browser-ad-blocker-engine",
    setup(build) {
      build.onLoad({ filter: new RegExp(`^${RegExp.escape(engineModule)}$`, "u") }, () => ({
        loader: "ts",
        contents: `import engine from ${JSON.stringify(path)} with { type: "file" };\nexport const bundledEngine: string | undefined = engine;\n`,
      }));
    },
  };
  return [quickjsWasm, patchrightFiles, adBlockerEngine];
}
