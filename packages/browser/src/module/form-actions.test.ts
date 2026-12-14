import assert from "node:assert/strict";
import { test } from "node:test";
import { matchNativeOption } from "./form-actions";

const option = (label: string, value = label.toLowerCase(), disabled = false) => ({
  label,
  value,
  disabled,
});

test("a native option matches loosely only when one option fits", () => {
  const options = [
    option("United States of America", "us"),
    option("United Kingdom", "uk"),
    option("Hungary", "hu"),
    option("Hungarian Plains", "hp", true),
  ];
  assert.equal(matchNativeOption(options, "hu"), options[2]);
  assert.equal(matchNativeOption(options, "  hungary "), options[2]);
  assert.equal(matchNativeOption(options, "UNITED   states"), options[0]);
  assert.equal(matchNativeOption(options, "Hung"), options[2]);
  assert.deepEqual(matchNativeOption(options, "united"), [options[0], options[1]]);
  assert.equal(matchNativeOption(options, "France"), undefined);
  assert.equal(matchNativeOption(options, " "), undefined);
});

test("an exact native option wins over a looser one", () => {
  const options = [option("Pro", "pro-monthly"), option("Pro Annual", "pro-annual")];
  assert.equal(matchNativeOption(options, "Pro"), options[0]);
  assert.equal(matchNativeOption(options, "pro"), options[0]);
  const cased = [option("Pro", "a"), option("PRO", "b")];
  assert.equal(matchNativeOption(cased, "PRO"), cased[1]);
  assert.deepEqual(matchNativeOption(cased, "pro"), cased);
});
