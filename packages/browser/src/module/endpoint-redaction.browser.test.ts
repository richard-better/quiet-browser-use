import assert from "node:assert/strict";
import { test } from "node:test";
import { browserModuleTests } from "../testing/module-tests";
import { signIn } from "../testing/sign-in";

const tests = browserModuleTests();
const { setup, open, tab: tabOf } = tests;

/** Every character percent-encoded, as a page may write a value into an address. */
function percentEncoded(value: string) {
  return [...Buffer.from(value)]
    .map((byte) => `%${byte.toString(16).toUpperCase().padStart(2, "0")}`)
    .join("");
}

test("request endpoints a model reads hide a typed secret the page wrote encoded into a path", async () => {
  const s = await setup();
  try {
    const opened = await open(s.a, "/");
    const tab = tabOf(opened);
    const signedIn = await signIn(s.a, { tab, account: "work-account" });
    assert.equal(signedIn.status, "succeeded", JSON.stringify(signedIn));
    const page = s.owner.pages()[0]!;
    // One request fails and one never answers, so the page is read while still loading.
    await s.owner.route("**/v1/failing/**", (route) => route.fulfill({ status: 502, body: "" }));
    await s.owner.route("**/v1/waiting/**", () => {});
    // Past the window in which a page just read is read again without waiting for it.
    await page.waitForTimeout(1_600);
    const password = "fixture-work-9x";
    const encoded = percentEncoded(password);
    const requested = page.waitForRequest(/\/v1\/waiting\//u);
    const failed = page.waitForResponse(/\/v1\/failing\//u);
    await page.evaluate((encoded) => {
      void fetch(`/v1/failing/${encoded}`).catch(() => {});
      void fetch(`/v1/waiting/${encoded}`).catch(() => {});
    }, encoded);
    await Promise.all([requested, failed]);
    const observed = await s.a.execute("browser_observe", { tab });
    const lines = [
      ...(observed.observation!.failedRequests ?? []),
      ...(observed.observation!.pending ?? []),
    ];
    assert.ok(
      lines.some((line) => line.includes("/v1/failing/")),
      JSON.stringify(observed.observation),
    );
    assert.ok(
      lines.some((line) => line.includes("/v1/failing/")),
      JSON.stringify(lines),
    );
    assert.ok(
      lines.some((line) => line.includes("/v1/waiting/")),
      JSON.stringify(lines),
    );
    for (const line of lines) {
      assert.doesNotMatch(line, new RegExp(encoded, "i"));
      assert.ok(!decodeURIComponent(line).includes(password), line);
    }
  } finally {
    await s.close();
  }
});
