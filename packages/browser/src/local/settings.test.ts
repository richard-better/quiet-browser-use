import assert from "node:assert/strict";
import { test } from "node:test";
import { browserServiceEnvironmentFor, type BrowserServiceSettings } from "./settings";

const settings: BrowserServiceSettings = {
  socket: "/tmp/quiet/browser.sock",
  token: "t".repeat(32),
  stateDirectory: "/tmp/quiet/browser",
  webSandboxSocket: "/tmp/quiet/web.sock",
  personalDataSocket: "/tmp/quiet/personal-data.sock",
  personalDataToken: "p".repeat(32),
};

test("human-like input is switched off for the service only when the supervisor turns it off", () => {
  assert.equal(
    browserServiceEnvironmentFor({ ...settings, humanInput: false }).QUIET_BROWSER_HUMAN_INPUT,
    "0",
  );
});

test("human-like input stays on, with no variable, when it is not turned off", () => {
  assert.equal(browserServiceEnvironmentFor(settings).QUIET_BROWSER_HUMAN_INPUT, undefined);
  assert.equal(
    browserServiceEnvironmentFor({ ...settings, humanInput: true }).QUIET_BROWSER_HUMAN_INPUT,
    undefined,
  );
});
