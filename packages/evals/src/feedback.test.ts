import { afterEach, expect, test } from "@quietlabs/development-support/settled-test";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  addAttachment,
  attachmentPath,
  readFeedback,
  removeAttachment,
  updateAttemptFeedback,
} from "./feedback";

const runs: string[] = [];
afterEach(async () => {
  for (const run of runs.splice(0)) await rm(run, { recursive: true, force: true });
});
async function run() {
  const directory = await mkdtemp(join(tmpdir(), "eval-feedback-"));
  runs.push(directory);
  return directory;
}
const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

test("an attempt's note and verdicts are kept, and concurrent changes are not lost", async () => {
  const directory = await run();
  expect(await readFeedback(directory)).toEqual({ schemaVersion: 1, attempts: {} });
  await Promise.all([
    updateAttemptFeedback(directory, "parcel-r1", (current) => ({ ...current, note: "Too long" })),
    updateAttemptFeedback(directory, "parcel-r1", (current) => ({
      ...current,
      preferences: { "recorded-run": "worse" },
    })),
  ]);
  expect((await readFeedback(directory)).attempts["parcel-r1"]).toMatchObject({
    note: "Too long",
    preferences: { "recorded-run": "worse" },
  });
});

test("an attachment must be an image, and its file goes once no attempt uses it", async () => {
  const directory = await run();
  await expect(
    addAttachment(directory, "parcel-r1", "notes.txt", new Uint8Array([1, 2])),
  ).rejects.toThrow("PNG, JPEG, WebP or GIF");
  const attachment = await addAttachment(directory, "parcel-r1", "mockup.png", png);
  await addAttachment(directory, "parcel-r2", "same.png", png);
  expect(attachment).toMatchObject({ name: "mockup.png", mediaType: "image/png" });
  expect(attachment.id).toMatch(/\.png$/u);

  await removeAttachment(directory, "parcel-r1", attachment.id);
  expect(existsSync(attachmentPath(directory, attachment.id))).toBe(true);
  await removeAttachment(directory, "parcel-r2", attachment.id);
  expect(existsSync(attachmentPath(directory, attachment.id))).toBe(false);
  expect((await readFeedback(directory)).attempts["parcel-r1"]!.attachments).toEqual([]);
});

test("a key that is not an attempt is refused before anything is written", async () => {
  const directory = await run();
  await expect(
    updateAttemptFeedback(directory, "../escape", (current) => current),
  ).rejects.toThrow();
  expect(existsSync(join(directory, "feedback"))).toBe(false);
});
