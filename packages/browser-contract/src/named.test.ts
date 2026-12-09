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
