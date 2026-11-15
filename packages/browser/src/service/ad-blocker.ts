import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { PlaywrightBlocker } from "@ghostery/adblocker-playwright";
import { bundledEngine } from "./ad-blocker-engine";

/**
 * The ad and tracker blocker both hosts give the service. A bundle (the `quiet` binary, the
 * Cloudflare Container) carries an engine built from the published lists, so startup never fetches
 * them. Run from source, the lists are fetched once and the engine kept in `stateDirectory`.
 */
export async function loadAdBlocker(stateDirectory: string) {
  if (bundledEngine)
    return PlaywrightBlocker.deserialize(new Uint8Array(await readFile(bundledEngine)));
  return await PlaywrightBlocker.fromPrebuiltAdsAndTracking(fetch, {
    path: join(stateDirectory, "ads-and-tracking.engine"),
    read: async (path) => new Uint8Array(await readFile(path)),
    write: (path, bytes) => writeFile(path, bytes, { mode: 0o600 }),
  });
}
