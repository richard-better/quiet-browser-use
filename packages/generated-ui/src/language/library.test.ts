import { describe, expect, test } from "bun:test";
import { createParser } from "@openuidev/lang-core";
import { createQuietLibrary, getQuietSchemaLibrary, quietLibraryId } from "./library";

describe("quiet library", () => {
  test("exposes the primitives in order with positional signatures", () => {
    const { components } = getQuietSchemaLibrary().toSpec();
    expect(Object.keys(components)).toEqual([
      "Stack",
      "Text",
      "List",
      "Table",
      "Input",
      "Button",
      "Image",
      "Chart",
      "Entity",
      "Card",
      "Source",
      "Tag",
      "Timeline",
      "Progress",
      "Flight",
      "Link",
      "Scale",
      "Map",
    ]);
    expect(components["Stack"]?.signature).toStartWith("Stack(children: Node[], direction?:");
    expect(components["Input"]?.signature).toContain(
      "value: $binding<string | number | boolean | string[]>",
    );
    expect(components["Input"]?.signature).toContain('"date" | "time" | "datetime"');
    expect(components["Button"]?.signature).toContain("action?: ActionExpression");
    expect(components["Table"]?.signature).toContain("Cell");
    expect(components["Card"]?.signature).toStartWith("Card(title: string, children: Node[]");
    expect(components["Table"]?.signature).toContain("selected?: $binding<string[]>");
    expect(components["Input"]?.signature).toContain('"multiselect"');
    expect(components["Text"]?.signature).toContain("strike?: boolean");
    expect(components["Tag"]?.signature).toContain('"warning"');
    expect(components["Entity"]?.signature).toStartWith("Entity(title: string, value?: string");
    expect(components["List"]?.signature).toContain("layout?:");
    expect(components["Progress"]?.signature).toStartWith("Progress(title: string, stages:");
    expect(components["Flight"]?.signature).toStartWith("Flight(title: string, summary?: string");
    expect(components["Map"]?.signature).toStartWith("Map(places:");
    expect(quietLibraryId).toBe("quiet-ui-v9");
  });

  test("an application library carries its own renderers", () => {
    const renderers = {
      Stack: "render-Stack",
      Text: "render-Text",
      List: "render-List",
      Table: "render-Table",
      Input: "render-Input",
      Button: "render-Button",
      Image: "render-Image",
      Chart: "render-Chart",
      Entity: "render-Entity",
      Card: "render-Card",
      Source: "render-Source",
      Tag: "render-Tag",
      Timeline: "render-Timeline",
      Progress: "render-Progress",
      Flight: "render-Flight",
      Link: "render-Link",
      Scale: "render-Scale",
      Map: "render-Map",
    };
    const library = createQuietLibrary(renderers);
    expect(library.components["Text"]?.component).toBe("render-Text");
    expect(library.root).toBe("Stack");
    const parsed = createParser(library.toJSONSchema(), "root").parse(`root = Stack([Text("hi")])`);
    expect(parsed.root?.typeName).toBe("Stack");
    expect(parsed.meta.errors).toEqual([]);
  });

  test("a host without renderers for the v2 primitives still builds a library", () => {
    const library = createQuietLibrary({
      Stack: "s",
      Text: "t",
      List: "l",
      Table: "ta",
      Input: "i",
      Button: "b",
      Image: "im",
      Chart: "c",
      Entity: "e",
      Timeline: "tl",
      Progress: "pr",
      Flight: "fl",
      Link: "ln",
      Scale: "sc",
      Map: "m",
    });
    expect(library.components["Card"]).toBeUndefined();
    expect(library.components["Text"]?.component).toBe("t");
  });
});
