import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { after, before } from "node:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type Browser } from "patchright";
import patchrightPackage from "patchright/package.json" with { type: "json" };
import {
  browserResultSchema,
  type BrowserCapability,
  type BrowserResult,
} from "@quietlabs/browser-contract";
import { BrowserModule } from "../module";
import type { EvidenceEncoder } from "../module/evidence/recorder";
import { createBrowserFixture } from "./fixture";
import { testSessions } from "./sessions";

/**
 * One Chromium, the synthetic account fixture and an artifact directory for a test file's
 * `BrowserModule` cases, with the helpers they share. Call it at the top of the file.
 */
export function browserModuleTests() {
  let browser: Browser;
  let fixture: Awaited<ReturnType<typeof createBrowserFixture>>;
  let directory: string;
  before(async () => {
    browser = await chromium.launch({
      channel: "chromium",
      headless: process.env.QUIET_TEST_HEADED !== "1",
      executablePath: process.env.QUIET_TEST_CHROME,
    });
    fixture = await createBrowserFixture();
    directory = await mkdtemp(join(tmpdir(), "quiet-browser-"));
  });
  after(async () => {
    await browser.close();
    await fixture.close();
    await rm(directory, { recursive: true, force: true });
  });
  /** A module with owner and agent contexts, and a task bound to every identity. */
  async function setup(
    options: {
      adaptiveSettle?: boolean;
      humanInput?: boolean;
      evidenceEncoder?: EvidenceEncoder;
    } = {},
  ) {
    const owner = await browser.newContext();
    const agent = await browser.newContext();
    const handoffs: string[] = [];
    const encoderBrowsers: Browser[] = [];
    const module = new BrowserModule({
      sessions: testSessions({
        contexts: { owner, agent },
        temporaryContext: () => browser.newContext(),
      }),
      credentials: fixture.credentials,
      artifactDirectory: directory,
      timeoutMs: 1500,
      adaptiveSettle: options.adaptiveSettle,
      humanInput: options.humanInput,
      evidenceEncoder: options.evidenceEncoder,
      // A test that encodes videos gets the separate headless browser the service starts.
      evidenceBrowser: options.evidenceEncoder
        ? async () => {
            const started = await chromium.launch({
              channel: "chromium",
              headless: true,
              executablePath: process.env.QUIET_TEST_CHROME,
            });
            encoderBrowsers.push(started);
            return started;
          }
        : undefined,
      onHandoff: async (request) => {
        handoffs.push(request.tab);
      },
    });
    const taskId = crypto.randomUUID();
    const a = module.bind(taskId, ["owner", "agent", "temporary"]);
    return {
      module,
      taskId,
      a,
      owner,
      agent,
      handoffs,
      /** The headless browsers the module started to encode videos in. */
      encoderBrowsers,
      async close() {
        await module.close();
        await owner.close();
        await agent.close();
      },
    };
  }
  return {
    get fixture() {
      return fixture;
    },
    /** The Chromium the tasks' contexts belong to. */
    get browser() {
      return browser;
    },
    setup,
    tab(result: BrowserResult) {
      assert.equal(result.status, "succeeded");
      assert.notEqual(result.tab, undefined);
      return result.tab!;
    },
    ref(result: BrowserResult, name: string) {
      const target = result.observation?.elements.find((item) => item.name === name);
      assert.notEqual(target, undefined);
      return target!.ref;
    },
    async open(capability: BrowserCapability, path: string) {
      return await capability.execute("browser_open", {
        url: fixture.origin + path,
        identity: "owner",
      });
    },
    measured(result: BrowserResult) {
      const timing = browserResultSchema.parse(result).timing;
      assert.ok(timing);
      assert.deepEqual(timing.driver, { name: "patchright", version: patchrightPackage.version });
      assert.deepEqual(timing.browserVersions, [browser.version()]);
      assert.equal(timing.observationTokens, null);
      assert.equal(
        timing.observationBytes,
        result.observation ? Buffer.byteLength(JSON.stringify(result.observation)) : null,
      );
      return timing;
    },
  };
}
