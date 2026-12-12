import assert from "node:assert/strict";
import { test } from "node:test";
import { tableRows, workflowPlan } from "./workflow";

const full = [
  '- searchbox "Products" [ref=k1:e1]',
  '- combobox "Region" [ref=k1:e2]:',
  '  - option "North" [ref=k1:e3]',
  '  - option "South" [ref=k1:e4]',
  '- button "Sort" [ref=k1:e5]',
].join("\n");
const page = { full, text: full, url: "https://shop.test/", title: "", tabs: [] };

test("search only infers a unique available search field", () => {
  assert.deepEqual(workflowPlan({ op: "search", text: "tea" }, page).steps, [
    { op: "fill", target: "k1:e1", text: "tea", submit: true },
  ]);
  assert.throws(
    () =>
      workflowPlan(
        { op: "search", text: "tea" },
        { ...page, full: full + '\n- textbox "Search catalog" [ref=k1:e8]' },
      ),
    /Name the search field/u,
  );
});
test("choose uses native select when options are present and opens a closed menu otherwise", () => {
  assert.deepEqual(workflowPlan({ op: "choose", target: "Region", value: "North" }, page).steps, [
    { op: "select", target: "k1:e2", values: ["North"] },
  ]);
  assert.deepEqual(workflowPlan({ op: "choose", target: "Sort", value: "Newest" }, page).steps, [
    { op: "click", target: "k1:e5" },
    { op: "click", target: "Newest" },
  ]);
});
test("filters retain explicit false values and invalid form values fail before execution", () => {
  assert.deepEqual(
    workflowPlan({ op: "filters", fields: { Available: true, Used: false } }, page).steps,
    [
      { op: "check", target: "Available", checked: true },
      { op: "check", target: "Used", checked: false },
    ],
  );
  assert.throws(() => workflowPlan({ op: "form", fields: { Name: "Tea", Other: 2 } }, page));
});
test("table returns bounded rows with evidence refs and excludes surrounding text", () => {
  const text =
    '- heading "Old"\n- row [ref=k1:e1]:\n  - columnheader "Item" [ref=k1:e2]\n- row [ref=k1:e3]:\n  - cell "Tea" [ref=k1:e4]\n- row [ref=k1:e5]:\n  - cell "Milk" [ref=k1:e6]';
  const shown = tableRows(text, 2);
  assert.match(shown, /Tea.*k1:e4/u);
  assert.match(shown, /Item.*k1:e2/u);
  assert.doesNotMatch(shown, /Milk|Old/u);
});
