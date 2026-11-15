import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const moduleUnderTest = join(import.meta.dir, "settled-test.ts");

/** A file whose first test times out at 50 ms and goes on using its directory until 400 ms. */
function raceFile(imports: string) {
  return `
    ${imports}
    import { Database } from "bun:sqlite";
    import { mkdtempSync, rmSync } from "node:fs";
    import { tmpdir } from "node:os";
    import { join } from "node:path";
    let directory = "";
    beforeEach(() => { directory = mkdtempSync(join(tmpdir(), "settled-")); });
    afterEach(() => {
      console.log("hook");
      rmSync(directory, { recursive: true, force: true });
    });
    test("outlives its timeout", async () => {
      const database = new Database(join(directory, "live.db"));
      database.run("create table entries (value)");
      await Bun.sleep(400);
      try {
        database.run("insert into entries values (1)");
        console.log("write ok");
      } catch (error) {
        console.log("write failed:", String(error));
      }
      database.close();
      console.log("body ended");
    }, 50);
    test("next", async () => {
      console.log("next");
      await Bun.sleep(600);
    });
  `;
}

function runFile(contents: string) {
  const directory = mkdtempSync(join(tmpdir(), "settled-test-"));
  try {
    const file = join(directory, "race.test.ts");
    writeFileSync(file, contents);
    const run = Bun.spawnSync([process.execPath, "test", file], { cwd: directory });
    const output = `${run.stdout.toString()}${run.stderr.toString()}`;
    const events = output.split("\n").filter((line) => /^(hook|write |body ended|next)/.test(line));
    return { exitCode: run.exitCode, output, events };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

test("plain hooks delete a timed-out test's database under it", () => {
  const { events } = runFile(raceFile(`import { afterEach, beforeEach, test } from "bun:test";`));
  expect(events[0]).toBe("hook");
  expect(events).toContainEqual(expect.stringContaining("write failed"));
}, 30_000);

test("settled hooks wait for a timed-out test, which still fails", () => {
  const { events, exitCode, output } = runFile(
    raceFile(`import { afterEach, beforeEach, test } from ${JSON.stringify(moduleUnderTest)};`),
  );
  expect(events).toEqual(["write ok", "body ended", "hook", "next", "hook"]);
  expect(exitCode).toBe(1);
  expect(output).toContain("timed out");
}, 30_000);

test("a test that never ends holds the hooks only up to the limit", () => {
  const { events, exitCode } = runFile(`
    import { settledTests } from ${JSON.stringify(moduleUnderTest)};
    const { test, afterEach } = settledTests(50);
    afterEach(() => { console.log("hook"); });
    test("hangs", () => new Promise(() => {}), 50);
    test("next", () => { console.log("next"); });
  `);
  expect(events).toEqual(["hook", "next", "hook"]);
  expect(exitCode).toBe(1);
}, 30_000);

test("each, skip and a rejected body keep working through the wrapped test", () => {
  const { events, exitCode, output } = runFile(`
    import { afterEach, test } from ${JSON.stringify(moduleUnderTest)};
    afterEach(() => { console.log("hook"); });
    test.each([1, 2])("row %d", async (row) => { console.log("next", row); });
    test.skip("skipped", () => { console.log("next skipped"); });
    test("rejects", async () => { throw new Error("expected failure"); });
  `);
  expect(events).toEqual(["next 1", "hook", "next 2", "hook", "hook"]);
  expect(exitCode).toBe(1);
  expect(output).toContain("expected failure");
}, 30_000);
