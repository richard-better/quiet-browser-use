import assert from "node:assert/strict";
import { test } from "node:test";
import { startJevFixture, verifyLiveJevCase, type JevBenchmarkCase } from "./jev-cases";

test("shipping grading requires correct recorded inputs and the latest visible quote", async () => {
  const fixture = await startJevFixture();
  try {
    const task = fixture.tasks[0]!;
    const values = {
      country: "United States",
      from: "77449",
      to: "77084",
      date: "2030-10-15",
      time: "08:00",
      box: "Large Flat Rate Box",
    };
    const quote = async (body: Record<string, string>) =>
      (
        await fetch(`${fixture.origin}/quote/native`, {
          method: "POST",
          body: new URLSearchParams(body),
        })
      ).text();
    assert.equal(fixture.verify(task, { url: task.website, text: "DONE: $34.00" }).passed, false);
    const rejected = await quote({ ...values, to: "10001" });
    assert.equal(fixture.verify(task, { url: task.website, text: rejected }).passed, false);
    const accepted = await quote(values);
    assert.equal(
      fixture.verify(task, { url: task.website, text: "Calculating price, please wait." }).passed,
      false,
    );
    assert.equal(fixture.verify(task, { url: task.website, text: accepted }).passed, true);
    await quote({ ...values, box: "Small Flat Rate Box" });
    assert.equal(fixture.verify(task, { url: task.website, text: accepted }).passed, false);
  } finally {
    await fixture.close();
  }
});

test("USPS result grading rejects wrong inputs, unobserved scheduling and missing prices", () => {
  const task: JevBenchmarkCase = {
    id: "usps",
    kind: "usps",
    website: "https://www.usps.com/",
    prompt: "",
  };
  const result = {
    url: "https://postcalc.usps.com/Calculator/MailServices?oz=77449&dz=77084&m=12&mdt=9%2F28%2F2026&mdz=5%3A59",
    text: "Priority Mail Large Flat Rate Box $34.00",
  };
  const initial = {
    url: "https://postcalc.usps.com/",
    text: '- generic [ref=e0]:\n  - generic: Mailing date\n  - textbox "Mailing date" [ref=e1]:\n    - /placeholder: Shipping Date\n    - text: 9/28/2026\n- combobox "Mailing time" [ref=e2]:\n  - option "before 6:00 a.m." [selected]\n  - option "12:00 noon"',
  };
  assert.equal(verifyLiveJevCase(task, result, [initial]).passed, true);
  assert.equal(
    verifyLiveJevCase(task, { ...result, url: result.url.replace("MailServices", "Summary") }, [
      initial,
    ]).passed,
    true,
  );
  assert.equal(verifyLiveJevCase(task, result).passed, false);
  assert.equal(
    verifyLiveJevCase(task, { ...result, url: result.url.replace("77084", "10001") }, [initial])
      .passed,
    false,
  );
  assert.equal(
    verifyLiveJevCase(task, { ...result, text: "Priority Mail Large Flat Rate Box" }, [initial])
      .passed,
    false,
  );
  assert.equal(
    verifyLiveJevCase(task, result, [
      { ...initial, text: initial.text.replace("9/28/2026", "9/27/2026") },
      initial,
    ]).passed,
    false,
  );
});
