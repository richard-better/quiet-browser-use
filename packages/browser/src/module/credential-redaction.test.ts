import assert from "node:assert/strict";
import { test } from "node:test";
import { ariaElements } from "@quietlabs/browser-contract";
import { CredentialRedaction } from "./credential-redaction";
import { redactAria } from "./observation/aria-redaction";
import { redactUrl, secretForms, redactHeaderValue } from "./evidence/network-log";
import { defaultScrubber } from "../scrubber";

test("registered PANs survive formatting changes without disclosure in text, fragments or URLs", () => {
  for (const pan of ["123456789012", "4242424242424242", "1234567890123456789"]) {
    const policy = new CredentialRedaction();
    policy.add(pan, "pan");
    for (const separator of [
      "",
      " ",
      "-",
      "\t",
      "\n",
      "\u00a0",
      "\u202f",
      "\u2007",
      "\u2011",
      "\u2014",
    ]) {
      const grouped = [...pan].join(separator);
      assert.equal(policy.redact(`prefix ${grouped} suffix`), "prefix [redacted] suffix");
      assert.equal(policy.redact(`9${grouped}8`), "9[redacted]8");
      const url = redactUrl(
        `https://checkout.test/?value=${encodeURIComponent(grouped)}`,
        "https://checkout.test",
        secretForms(policy.networkValues()),
        defaultScrubber,
      );
      assert.ok(decodeURIComponent(url).includes("[redacted]"));
    }
    assert.deepEqual(
      policy.redactParts([pan.slice(0, 4), pan.slice(4, 8), pan.slice(8), "public"]),
      ["[redacted]", "[redacted]", "[redacted]", "public"],
    );
  }
});

test("semantic ARIA redaction preserves refs, layout and short-secret token boundaries", () => {
  const policy = new CredentialRedaction();
  policy.add("123");
  policy.add("US");
  policy.add("e12");
  const snapshot =
    '- button "BUSINESS US" [ref=e12] [column=12/123 "US"]\n- textbox "CVC" [ref=f3e12]: "123"\n  - /url: "https://site.test/US"';
  const scrubbed = redactAria(snapshot, (value) => policy.redact(value));
  assert.deepEqual(
    ariaElements(scrubbed).map(({ ref }) => ref),
    ["e12", "f3e12"],
  );
  assert.ok(scrubbed.includes('[column=12/123 "[redacted]"]'));
  assert.ok(scrubbed.includes("BUSINESS [redacted]"));
  assert.equal(ariaElements(scrubbed)[1]!.value, "[redacted]");
  assert.equal(scrubbed.includes("https://site.test/US"), false);
  assert.equal(policy.redact("x123y 1234 BUSINESS"), "x123y 1234 BUSINESS");
});

test("ARIA escape encodings cannot hide known PANs in semantic payloads", () => {
  const policy = new CredentialRedaction();
  policy.add("4242424242424242", "pan");
  for (const escaped of [
    "4242\\n4242\\n4242\\n4242",
    "4242\\t4242\\t4242\\t4242",
    "4242\\u00a04242\\u00a04242\\u00a04242",
  ]) {
    const snapshot = `- button "${escaped}" [ref=e12] [column=12/19 "${escaped}"]\n- textbox "Card" [ref=f3e12]: "${escaped}"\n  - /url: "${escaped}"`;
    const sanitized = redactAria(snapshot, (value) => policy.redact(value));
    assert.equal(sanitized.includes(escaped), false);
    assert.equal(ariaElements(sanitized)[0]!.name, "[redacted]");
    assert.equal(ariaElements(sanitized)[1]!.value, "[redacted]");
  }
});

test("credential registration is monotonic and unparsed payloads cannot claim structural immunity", () => {
  const policy = new CredentialRedaction();
  policy.add("4242424242424242", "pan");
  policy.add("4242424242424242", "text");
  assert.equal(policy.redact("4242 4242 4242 4242"), "[redacted]");
  for (const raw of [
    '  - /url: "https://site.test/[ref=4242424242424242]"',
    '- /description: "4242\\t4242\\t4242\\t4242"',
  ]) {
    const sanitized = redactAria(raw, (value) => policy.redact(value));
    assert.ok(sanitized.includes("[redacted]"));
    assert.equal(sanitized.includes("4242"), false);
  }
});

test("short credentials remain protected in HAR tokens and encoded values", () => {
  const policy = new CredentialRedaction();
  policy.add("123");
  const forms = secretForms(policy.networkValues());
  for (const value of ["123", "MTIz", "%31%32%33"]) {
    assert.ok(
      redactUrl(
        `https://site.test/?cvc=${value}`,
        "https://site.test",
        forms,
        defaultScrubber,
      ).includes("redacted"),
    );
  }
  assert.equal(
    redactHeaderValue("x-public", "value=MTIz", "https://site.test", forms, defaultScrubber),
    "value=[redacted]",
  );
});

test("expiry protection follows full values while preserving standalone months and years", () => {
  const policy = new CredentialRedaction();
  policy.add("12/2029", "expiry");
  policy.add("12/29", "expiry");
  for (const value of ["12/2029", "12 / 2029", "12-2029", "122029", "12/29", "12 / 29"])
    assert.equal(policy.redact(value), "[redacted]");
  assert.equal(policy.redact("month12 year2029"), "month12 year2029");
});

test("short numeric credentials do not mask fragments of public amounts", () => {
  const policy = new CredentialRedaction();
  policy.add("123");
  assert.equal(
    policy.redact("CVC: 123. Total 123.45 or 1,123.45; order123, year1234"),
    "CVC: [redacted]. Total 123.45 or 1,123.45; order123, year1234",
  );
});

test("an owner's variable is redacted even where the page runs it together with other text", () => {
  for (const value of ["1234", "+36 30 555 0142"]) {
    const variable = new CredentialRedaction();
    variable.add(value, "value");
    assert.equal(variable.redact(`code A${value}9 sent`), "code A[redacted]9 sent");
    assert.equal(variable.redact(`${value}${value}`), "[redacted][redacted]");
  }
  // A plain short secret stands alone, which would let a joined variable through.
  const text = new CredentialRedaction();
  text.add("1234");
  assert.equal(text.redact("A12349"), "A12349");
});
