import assert from "node:assert/strict";
import { test } from "node:test";
import { renderActResult } from "@quietlabs/browser-actions";
import { browserModuleTests } from "../testing/module-tests";

const tests = browserModuleTests();
const { setup, open, ref, tab: tabOf } = tests;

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

test("a chooser another site's frame opens is shown with its origin and never gets a task file", async () => {
  const s = await setup();
  try {
    const opened = await open(s.a, "/help");
    const tab = tabOf(opened);
    // The same server under another host name is another site.
    const foreign = tests.fixture.origin.replace("127.0.0.1", "localhost");
    await s.owner.route(`${foreign}/upload-frame`, (route) =>
      route.fulfill({
        contentType: "text/html",
        body: UPLOAD_PAGE.replace(">Upload<", ">Upload in frame<"),
      }),
    );
    const page = s.owner.pages()[0]!;
    await page.setContent(`<h1>Apply</h1><iframe src="${foreign}/upload-frame"></iframe>`);
    await page.frameLocator("iframe").locator("button").waitFor();
    const observed = await s.a.execute("browser_observe", { tab });
    const clicked = await s.a.execute("browser_act", {
      tab,
      action: { type: "click", target: ref(observed, "Upload in frame") },
    });
    const chooser = clicked.observation!.fileChooser;
    assert.ok(chooser, JSON.stringify(clicked.observation));
    assert.equal(chooser.origin, foreign);
    const artifact = await s.module.importArtifact(s.taskId, {
      id: crypto.randomUUID(),
      name: "resume.pdf",
      bytes: Buffer.from("%PDF-1.4 fixture"),
    });
    const uploaded = await s.a.execute("browser_act", {
      tab,
      action: { type: "upload", chooser: chooser.id, artifact: artifact.id },
    });
    assert.equal(uploaded.status, "failed");
    assert.match(uploaded.message ?? "", /another site's frame/);
    assert.equal(await page.frameLocator("iframe").locator("output").textContent(), "No file");
  } finally {
    await s.close();
  }
});

test("a chooser is the agent's only while it holds the tab", async () => {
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
    const chooser = clicked.observation!.fileChooser!;
    assert.ok(chooser);
    // Handing the tab over drops the chooser the agent saw.
    const handed = await s.a.execute("browser_handoff", { tab, reason: "Pick the file yourself" });
    assert.equal(handed.status, "needs_owner", JSON.stringify(handed));
    // A chooser the owner opens is not recorded for the agent.
    await page.locator("button").click();
    const reclaimed = await s.a.execute("browser_reclaim", { tab });
    assert.equal(reclaimed.status, "succeeded", JSON.stringify(reclaimed));
    const after = await s.a.execute("browser_observe", { tab });
    assert.equal(after.observation!.fileChooser, undefined);
    const artifact = await s.module.importArtifact(s.taskId, {
      id: crypto.randomUUID(),
      name: "resume.pdf",
      bytes: Buffer.from("%PDF-1.4 fixture"),
    });
    const uploaded = await s.a.execute("browser_act", {
      tab,
      action: { type: "upload", chooser: chooser.id, artifact: artifact.id },
    });
    assert.equal(uploaded.status, "failed");
    assert.equal(await page.locator("output").textContent(), "No file");
  } finally {
    await s.close();
  }
});

test("a click whose chooser opens in another frame gives that chooser no file", async () => {
  const s = await setup();
  try {
    const opened = await open(s.a, "/help");
    const tab = tabOf(opened);
    const page = s.owner.pages()[0]!;
    // The button opens the chooser of an input in a frame, not one of its own.
    await page.setContent(
      `<button onclick="document.querySelector('iframe').contentDocument.querySelector('input').click()">Upload</button><iframe srcdoc="<input type=file aria-label=Inner>"></iframe>`,
    );
    const observed = await s.a.execute("browser_observe", { tab });
    const artifact = await s.module.importArtifact(s.taskId, {
      id: crypto.randomUUID(),
      name: "resume.pdf",
      bytes: Buffer.from("%PDF-1.4 fixture"),
    });
    const uploaded = await s.a.execute("browser_act", {
      tab,
      action: { type: "upload", target: ref(observed, "Upload"), artifact: artifact.id },
    });
    assert.equal(uploaded.status, "failed", JSON.stringify(uploaded));
    assert.match(uploaded.message ?? "", /another frame/);
    assert.equal(
      await page
        .frameLocator("iframe")
        .locator("input")
        .evaluate((input: HTMLInputElement) => input.files!.length),
      0,
    );
  } finally {
    await s.close();
  }
});

test("a chooser the page replaces while an upload is checked gets no file", async () => {
  const s = await setup();
  try {
    const opened = await open(s.a, "/help");
    const tab = tabOf(opened);
    const page = s.owner.pages()[0]!;
    await page.setContent(
      `<button onclick="document.querySelector('#first').click()">Upload</button><input id="first" type="file" hidden><input id="second" type="file" hidden>`,
    );
    const observed = await s.a.execute("browser_observe", { tab });
    const clicked = await s.a.execute("browser_act", {
      tab,
      action: { type: "click", target: ref(observed, "Upload") },
    });
    const chooser = clicked.observation!.fileChooser!;
    assert.ok(chooser);
    const artifact = await s.module.importArtifact(s.taskId, {
      id: crypto.randomUUID(),
      name: "resume.pdf",
      bytes: Buffer.from("%PDF-1.4 fixture"),
    });
    // The page is busy when the upload's check reads it, and opens another chooser after.
    await page.evaluate(() => {
      setTimeout(() => {
        const end = Date.now() + 600;
        while (Date.now() < end);
        (document.querySelector("#second") as HTMLInputElement).click();
      });
    });
    const uploaded = await s.a.execute("browser_act", {
      tab,
      action: { type: "upload", chooser: chooser.id, artifact: artifact.id },
    });
    assert.equal(uploaded.status, "failed", JSON.stringify(uploaded));
    const files = await page.evaluate(() =>
      ["#first", "#second"].map(
        (selector) => (document.querySelector(selector) as HTMLInputElement).files!.length,
      ),
    );
    assert.deepEqual(files, [0, 0]);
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
