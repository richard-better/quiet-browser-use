import assert from "node:assert/strict";
import { test } from "node:test";
import { renderActResult } from "@quietlabs/browser-actions";
import { browserModuleTests } from "../testing/module-tests";

const { setup, open, ref, tab: tabOf } = browserModuleTests();

/** An upload button that opens a hidden file input's chooser, as most styled upload controls do. */
const UPLOAD_PAGE = `<button onclick="document.querySelector('input').click()">Upload</button><input type="file" hidden onchange="document.querySelector('output').textContent = this.files[0].name"><output>No file</output>`;

test("a chooser a plain click opens is observed and filled from a task artifact", async () => {
  const s = await setup();
  try {
    const opened = await open(s.a, "/help");
    const tab = tabOf(opened);
    const page = s.owner.pages()[0]!;
    await page.setContent(UPLOAD_PAGE);
    const observed = await s.a.execute("browser_observe", { tab });
    const clicked = await s.a.execute("browser_act", {
      tab,
      action: { type: "click", target: ref(observed, "Upload") },
    });
    assert.equal(clicked.status, "succeeded", JSON.stringify(clicked));
    const chooser = clicked.observation!.fileChooser;
    assert.ok(chooser, JSON.stringify(clicked.observation));
    assert.equal(chooser.multiple, false);

    // Only a task's own artifact fills it.
    const foreign = await s.a.execute("browser_act", {
      tab,
      action: { type: "upload", chooser: chooser.id, artifact: crypto.randomUUID() },
    });
    assert.equal(foreign.status, "failed");
    assert.equal(await page.locator("output").textContent(), "No file");

    const artifact = await s.module.importArtifact(s.taskId, {
      id: crypto.randomUUID(),
      name: "resume.pdf",
      bytes: Buffer.from("%PDF-1.4 fixture"),
    });
    const uploaded = await s.a.execute("browser_act", {
      tab,
      action: { type: "upload", chooser: chooser.id, artifact: artifact.id },
    });
    assert.equal(uploaded.status, "succeeded", JSON.stringify(uploaded));
    assert.equal(await page.locator("output").textContent(), "resume.pdf");
    assert.equal(uploaded.observation!.fileChooser, undefined);

    // A chooser is answered once.
    const again = await s.a.execute("browser_act", {
      tab,
      action: { type: "upload", chooser: chooser.id, artifact: artifact.id },
    });
    assert.equal(again.status, "failed");
  } finally {
    await s.close();
  }
});

test("the model is told a file chooser is open and how to fill it", () => {
  const text = renderActResult({
    ok: true,
    snapshot: {
      url: "https://site.example/",
      title: "Apply",
      tabs: [],
      text: "",
      full: "",
      fileChooser: { multiple: false },
    },
  });
  assert.match(text, /file chooser/);
  assert.match(text, /page_upload/);
});
