import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "patchright";
import { BrowserModule } from "./index";
import { createBrowserFixture } from "../testing/fixture";
import { testSessions } from "../testing/sessions";
import { signIn } from "../testing/sign-in";

test("trusted imports stay task-owned and downloaded receipts identify the account and exact bytes", async () => {
  const browser = await chromium.launch({
    channel: "chromium",
    executablePath: process.env.QUIET_TEST_CHROME,
  });
  const owner = await browser.newContext();
  const fixture = await createBrowserFixture();
  const directory = await mkdtemp(join(tmpdir(), "quiet-browser-files-"));
  const module = new BrowserModule({
    sessions: testSessions({ contexts: { owner }, temporaryContext: () => browser.newContext() }),
    credentials: fixture.credentials,
    artifactDirectory: directory,
    onHandoff: async () => {},
  });
  const task = module.bind("files", ["owner"]);
  module.bind("other", ["owner"]);
  try {
    const upload = {
      id: crypto.randomUUID(),
      name: "input.csv",
      bytes: Buffer.from("owner,input\nfixture,42\n"),
    };
    const first = await module.importArtifact("files", upload);
    assert.deepEqual(await module.importArtifact("files", upload), first);
    assert.equal((await readdir(directory)).length, 1);
    await assert.rejects(
      module.importArtifact("files", { ...upload, bytes: Buffer.from("different") }),
      /different content/,
    );
    await assert.rejects(module.readArtifact("other", upload.id), /not owned/);
    await assert.rejects(module.importArtifact("missing", upload), /unavailable/);
    await assert.rejects(module.importArtifact("files", { ...upload, id: "../../../apps/escape" }));
    const opened = await task.execute("browser_open", { identity: "owner", url: fixture.origin });
    const page = owner.pages()[0]!;
    await page.setContent(
      '<label>Upload<input type="file" onchange="document.querySelector(\'output\').textContent=this.files[0].name"></label><output></output>',
    );
    const observed = await task.execute("browser_observe", { tab: opened.tab! });
    const target = observed.observation!.elements.find((item) => item.name === "Upload")!.ref;
    assert.equal(
      (
        await task.execute("browser_act", {
          tab: opened.tab!,
          action: { type: "upload", target, artifact: upload.id },
        })
      ).status,
      "succeeded",
    );
    assert.equal(await page.locator("output").textContent(), "input.csv");
    await task.execute("browser_act", {
      tab: opened.tab!,
      action: { type: "navigate", url: fixture.origin },
    });
    const authenticated = await signIn(task, {
      tab: opened.tab!,
      account: "work-account",
    });
    const link = authenticated.observation!.elements.find(
      (item) => item.name === "September invoice",
    )!.ref;
    const result = await task.execute("browser_act", {
      tab: opened.tab!,
      action: { type: "click", target: link },
    });
    assert.equal(result.status, "succeeded", JSON.stringify(result));
    const downloaded = result.artifacts!.find((item) => item.id !== upload.id)!;
    assert.ok(downloaded, JSON.stringify(result));
    const bytes = await module.readArtifact("files", downloaded.id);
    assert.equal(bytes.toString(), "account,month,total\nwork@example.test,September,42\n");
    assert.deepEqual(downloaded.provenance, {
      tab: opened.tab!,
      origin: fixture.origin,
      account: "work-account",
      sha256: createHash("sha256").update(bytes).digest("hex"),
    });
    const again = await task.execute("browser_tabs", {});
    assert.equal(again.artifacts!.filter((item) => item.id === downloaded.id).length, 1);
    assert.equal(fixture.events.length, 1);
    await module.finish("files");
    await assert.rejects(
      module.importArtifact("files", { ...upload, id: crypto.randomUUID() }),
      /closed/,
    );
  } finally {
    await module.close();
    await browser.close();
    await fixture.close();
    await rm(directory, { recursive: true, force: true });
  }
});
