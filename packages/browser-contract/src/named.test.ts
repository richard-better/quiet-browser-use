import { expect, test } from "bun:test";
import { resolveNamed } from "./named";

const page = '- button "Done. Search for flights" [ref=e1]\n- button "Search" [ref=e2]';

test("a name finds the element whose name it begins, but not when it must be exact", () => {
  expect(resolveNamed([page], { role: "button", name: "Done" }, false)).toEqual({
    ref: "e1",
    role: "button",
    name: "Done. Search for flights",
  });
  expect(resolveNamed([page], { role: "button", name: "Done", exact: true }, false)).toMatchObject({
    error: expect.stringMatching(/^No element matches button "Done"/u),
  });
  expect(
    resolveNamed([page], { role: "button", name: "Search", exact: true }, false),
  ).toMatchObject({ ref: "e2" });
});

test("a name shared by a control and the text beside it finds the control", () => {
  const form = '- generic [ref=e1]: Calculate\n- button "Calculate" [ref=e2]';
  expect(resolveNamed([form], { name: "Calculate" }, false)).toMatchObject({ ref: "e2" });
  const menu =
    '- img "Tax icon" [ref=e1]\n- button "Tax icon Tax" [ref=e2]\n- heading "Tax Planning" [ref=e3]';
  expect(resolveNamed([menu], { name: "Tax" }, false)).toMatchObject({ ref: "e2" });
  const two = '- combobox "Search" [ref=e1]\n- combobox "Search" [ref=e2]';
  expect(resolveNamed([two], { name: "Search" }, false)).toMatchObject({
    error: expect.stringMatching(/^2 elements match/u),
  });
});

test("a filter choice whose result count was appended to its name is still found", () => {
  const filters = '- checkbox "Summer 20221" [ref=e1]\n- checkbox "Winter 20223" [ref=e2]';
  expect(resolveNamed([filters], { name: "Summer 2022" }, false)).toMatchObject({ ref: "e1" });
  expect(
    resolveNamed([filters], { role: "checkbox", name: "Summer 2022", exact: true }, false),
  ).toMatchObject({ ref: "e1" });
  // A page link is not a filter choice: "Page 1" never takes "Page 12".
  const pages = '- link "Page 12" [ref=e1]';
  expect(resolveNamed([pages], { name: "Page 1" }, false)).toMatchObject({
    error: expect.stringMatching(/^No element matches/u),
  });
});
