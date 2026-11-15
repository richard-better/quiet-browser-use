import { expect, test } from "bun:test";
import {
  assertSkillCataloguesCompatible,
  noSkillsInPrompt,
  skillCatalogue,
  skillCatalogueLabel,
} from "./skill-catalogue";
import { comparePaired } from "./compare";

test("catalogue provenance hashes content independently of machine paths and discovery order", () => {
  const a = { name: "a", sourcePath: "/first/a", instructions: "read", files: { "a.txt": "one" } };
  const b = { name: "b", instructions: "write" };
  expect(skillCatalogue([a, b])).toEqual(skillCatalogue([b, { ...a, sourcePath: "/second/a" }]));
  expect(skillCatalogue([a]).hash).not.toBe(
    skillCatalogue([{ ...a, files: { "a.txt": "two" } }]).hash,
  );
});

test("comparisons reject changed and historical catalogues, retaining a label for older evidence", () => {
  const published = skillCatalogue([{ name: "unslop", instructions: "write" }]);
  expect(skillCatalogueLabel()).toBe("no skills in prompt");
  expect(() =>
    assertSkillCataloguesCompatible(undefined, noSkillsInPrompt("Scheduler benchmark")),
  ).not.toThrow();
  const side = { plannedCases: ["one"], rows: [{ case: "one", metrics: { pass: 1 } }] };
  expect(() => comparePaired(side, { ...side, skillCatalogue: published }, [])).toThrow(
    "Cannot compare skill catalogues",
  );
  expect(() => comparePaired({ ...side, skillCatalogue: published }, side, [])).toThrow(
    "Cannot compare skill catalogues",
  );
  expect(() =>
    assertSkillCataloguesCompatible(
      published,
      skillCatalogue([{ name: "unslop", instructions: "changed" }]),
    ),
  ).toThrow();
});
