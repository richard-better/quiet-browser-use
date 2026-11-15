import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { chromium, type Browser } from "patchright";
import { BrowserModule } from "./index";
import { SiteProcedures } from "./site-procedures";
import { createBrowserFixture } from "../testing/fixture";
import { testSessions } from "../testing/sessions";
import { signIn } from "../testing/sign-in";

let browser: Browser;
let fixture: Awaited<ReturnType<typeof createBrowserFixture>>;
let directory: string;
// Chromium's own start and shutdown stay out of the journeys' budget: under load its graceful
// shutdown alone has taken from 5 s to Patchright's 30 s limit, while the journeys barely slowed.
before(async () => {
  browser = await chromium.launch({
    channel: "chromium",
    executablePath: process.env.QUIET_TEST_CHROME,
  });
  fixture = await createBrowserFixture();
  directory = await mkdtemp(join(tmpdir(), "quiet-procedure-journey-"));
});
after(async () => {
  await browser?.close();
  await fixture?.close();
  if (directory) await rm(directory, { recursive: true, force: true });
});

// Four sign-in and download journeys against a real Chromium, about 1.2 seconds each.
test(
  "public procedure tools retrieve exact repeated invoices and recover from changed controls and expired login",
  { timeout: 15_000 },
  async () => {
    const context = await browser.newContext();
    const procedures = new SiteProcedures(join(directory, "procedures"));
    const module = new BrowserModule({
      sessions: testSessions({
        contexts: { owner: context },
        temporaryContext: () => browser.newContext(),
      }),
      procedures,
      credentials: fixture.credentials,
      artifactDirectory: join(directory, "files"),
      // Four journeys share a 15 s budget; human-paced typing alone would exceed it.
      humanInput: false,
      onHandoff: async () => {},
    });
    const measurements: {
      journey: string;
      milliseconds: number;
      choicesResolved: number;
      interventions: number;
      exactFile: boolean;
    }[] = [];
    const journey = async (id: string, changed = false, expire = false) => {
      const started = performance.now();
      const task = module.bind(id, ["owner"]);
      const opened = await task.execute("browser_open", {
        identity: "owner",
        account: "work-account",
        url: fixture.origin,
      });
      const tab = opened.tab!;
      let authenticated = await signIn(task, { tab });
      assert.equal(authenticated.signedInAs, "work-account");
      const page = context.pages().find((page) => page.url().endsWith("/documents"))!;
      if (expire) {
        await context.clearCookies();
        await page.reload();
        assert.equal(
          (
            await task.execute("browser_procedure", {
              tab,
              operation: "lookup",
              name: "September invoice",
            })
          ).status,
          "failed",
        );
        authenticated = await signIn(task, { tab });
        assert.equal(authenticated.signedInAs, "work-account");
      }
      if (changed)
        await page
          .getByRole("link", { name: "September invoice", exact: true })
          .evaluate((element) => {
            element.textContent = "Download September statement";
          });
      const observed = await task.execute("browser_observe", { tab });
      const lookup = await task.execute("browser_procedure", {
        tab,
        operation: "lookup",
        name: "September invoice",
      });
      assert.equal(lookup.status, "succeeded");
      let expectedState = "ready";
      if (id === "first") expectedState = "unavailable";
      else if (changed) expectedState = "revalidate";
      assert.equal(lookup.procedure?.state, expectedState);
      // Count the deterministic planner's semantic choice, separately from model/tool-call claims.
      const choicesResolved = lookup.procedure?.state === "ready" ? 0 : 1;
      const name =
        lookup.procedure?.steps[0]?.name ??
        (changed ? "Download September statement" : "September invoice");
      const target = observed.observation!.elements.find((element) => element.name === name)!.ref;
      const completed = await task.execute("browser_act", {
        tab,
        action: { type: "click", target },
      });
      assert.equal(completed.status, "succeeded");
      const artifact = completed.artifacts![0]!;
      const bytes = await module.readArtifact(id, artifact.id);
      assert.equal(bytes.toString(), "account,month,total\nwork@example.test,September,42\n");
      assert.equal(artifact.provenance?.account, "work-account");
      const recorded = await task.execute("browser_procedure", {
        tab,
        operation: "record",
        name: "September invoice",
        artifact: artifact.id,
      });
      assert.equal(recorded.procedure?.state, "recorded", JSON.stringify(recorded));
      measurements.push({
        journey: id,
        milliseconds: performance.now() - started,
        choicesResolved,
        interventions: 0,
        exactFile: true,
      });
      await module.dispose(id);
    };
    try {
      await journey("first");
      await journey("repeat");
      await journey("expired", false, true);
      await journey("layout-changed", true);
      assert.equal(fixture.events.length, 4);
      assert.ok(measurements[1]!.choicesResolved < measurements[0]!.choicesResolved);
      if (process.env.QUIET_PROCEDURE_EVIDENCE)
        await writeFile(
          process.env.QUIET_PROCEDURE_EVIDENCE,
          JSON.stringify(
            {
              measurement:
                "deterministic planner semantic choices, not model decisions or model quality",
              measurements,
            },
            null,
            2,
          ) + "\n",
        );
    } finally {
      await module.close();
    }
  },
);
