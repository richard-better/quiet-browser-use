import { describe, expect, test } from "bun:test";
import { uiTextFallback } from "./fallback";
import { replyTextFallback } from "../reply/plain-text";
import { displayExamples } from "./examples";
import { validateUiProgram } from "./program";
import { splitSourceProse } from "./prose";
import { scanOpenUiFences } from "../reply/fences";

const options = { allowedMutationTools: [] };
const program = (source: string) => validateUiProgram(source, options);
/** The source the runtime stores for a block: the validated program's source. */
const stored = (source: string) => program(source).source;
const statementIds = (source: string) =>
  program(source).statements.map((statement) => statement.id);
const unchanged = (source: string) => ({ before: [], source, after: [] });

const longProse =
  "On 13 Oct, 16:30 is right after a calendar block; 17:25 or 18:15 gives more breathing room. On 15 Oct, 16:05 is the less tight fit before your 17:00 commitment.";

// The shape of the owner's screenshot: a caption, a table, then a long muted paragraph.
const screenshot = `root = Stack([cap, slots, why])
cap = Text("Your calendar blocks and matching DEXA slots · Budapest time", "caption", "muted")
slots = Table([{key: "day", label: "Day"}, {key: "fit", label: "DEXA start times that fit"}], [{id: "a", day: "Tue 13 Oct", fit: "16:30 · 17:25 · 18:15"}])
why = Text("${longProse}", "body", "muted")`;

describe("splitSourceProse", () => {
  test("lifts the trailing paragraph and keeps the caption and table", () => {
    expect(program(screenshot).status).toBe("ready");
    const split = splitSourceProse(stored(screenshot));
    expect(split.before).toEqual([]);
    expect(split.after).toEqual([longProse]);
    expect(statementIds(split.source)).toEqual(["root", "cap", "slots"]);
    expect(split.source).toContain("root = Stack([cap, slots])");
    // The caption and the table survive as they were stored.
    const sourceOf = (source: string, id: string) =>
      program(source).statements.find((statement) => statement.id === id)?.source;
    for (const id of ["cap", "slots"]) {
      expect(sourceOf(split.source, id)).toBe(sourceOf(screenshot, id));
      expect(sourceOf(split.source, id)).toBeDefined();
    }
    // The trimmed source validates on its own and does not change again.
    expect(program(split.source).status).toBe("ready");
    expect(splitSourceProse(stored(split.source)).after).toEqual([]);
  });

  test("lifts leading and trailing prose in order, including inline Text", () => {
    const split = splitSourceProse(
      stored(
        `root = Stack([Text("First, the short answer."), Text("Second part.", "body"), list, Text("Done."), Text("Bye.")])\nlist = List([Entity("A", "1")])`,
      ),
    );
    expect(split.before).toEqual(["First, the short answer.", "Second part."]);
    expect(split.after).toEqual(["Done.", "Bye."]);
    expect(split.source).toBe(`root = Stack([list])\nlist = List([Entity("A", "1")])`);
  });

  test("lifts a caption-styled Text only when it is long or has several sentences", () => {
    const longCaption = "x".repeat(130);
    const split = splitSourceProse(
      stored(
        `root = Stack([list, a, b, c])\nlist = List([Entity("A")])\na = Text("Checked at 10:42", "caption", "muted")\nb = Text("Two sentences. Both matter.", "caption")\nc = Text("${longCaption}", "caption")`,
      ),
    );
    // Only the trailing run is lifted: c, then b. a is caption-short and stops the walk.
    expect(split.after).toEqual(["Two sentences. Both matter.", longCaption]);
    expect(statementIds(split.source)).toEqual(["root", "list", "a"]);
  });

  test("keeps short captions and a decimal number as captions", () => {
    const source = stored(
      `root = Stack([list, Text("Prices checked at 10:42, 3.5 stars avg", "caption", "muted")])\nlist = List([Entity("A")])`,
    );
    expect(splitSourceProse(source)).toEqual(unchanged(source));
  });

  test("never lifts text in the middle or inside other components", () => {
    const middle = stored(
      `root = Stack([a, Text("A long middle paragraph. It has two sentences."), b])\na = List([Entity("A")])\nb = List([Entity("B")])`,
    );
    expect(splitSourceProse(middle)).toEqual(unchanged(middle));
    const card = stored(`root = Stack([Card("T", [Text("Inside a card. Two sentences.")])])`);
    expect(splitSourceProse(card)).toEqual(unchanged(card));
  });

  test("keeps a block that would be left empty, and struck or computed text", () => {
    const onlyText = stored(`root = Stack([Text("Just words. More words.")])`);
    expect(splitSourceProse(onlyText)).toEqual(unchanged(onlyText));
    const struck = stored(
      `root = Stack([List([Entity("A")]), Text("Old value. Gone now.", "body", "muted", true)])`,
    );
    expect(splitSourceProse(struck)).toEqual(unchanged(struck));
    const variable = stored(`$n = "hi"\nroot = Stack([List([Entity("A")]), Text($n)])`);
    expect(splitSourceProse(variable)).toEqual(unchanged(variable));
  });

  test("keeps the variables of what remains", () => {
    const split = splitSourceProse(
      stored(
        `$pick = "a"\nroot = Stack([list, Text("Why. Because.")])\nlist = List([Entity("A")])`,
      ),
    );
    expect(split.after).toEqual(["Why. Because."]);
    expect(statementIds(split.source)).toEqual(["$pick", "root", "list"]);
    expect(program(split.source).variables).toEqual(
      program(`$pick = "a"\nroot = Stack([list])\nlist = List([Entity("A")])`).variables,
    );
  });

  test("returns a source without a root Stack untouched", () => {
    expect(splitSourceProse("nothing")).toEqual(unchanged("nothing"));
    const source = `root = Stack([List([Entity("A")])])`;
    expect(splitSourceProse(source)).toEqual(unchanged(source));
  });

  test("the prompt examples hold no prose to lift", () => {
    for (const example of displayExamples) {
      const fences = scanOpenUiFences(example).filter((segment) => segment.kind === "openui");
      expect(fences.length).toBeGreaterThan(0);
      for (const fence of fences) {
        expect(program(fence.source).status).toBe("ready");
        const split = splitSourceProse(stored(fence.source));
        expect([split.before, split.after]).toEqual([[], []]);
      }
    }
  });

  test("the fallback keeps the prose once, whether or not it is lifted", () => {
    const original = program(screenshot);
    const split = splitSourceProse(original.source);
    const occurrences = (text: string) => text.split(longProse).length - 1;
    expect(occurrences(uiTextFallback(original))).toBe(1);
    // The reply fallback is built from the stored block fallback, never from the trimmed program.
    const reply = replyTextFallback("Here.\n\n```openui-lang\nroot = Stack([])\n```", [
      { fenceOrdinal: 0, fallback: uiTextFallback(original) },
    ]);
    expect(occurrences(reply)).toBe(1);
    expect(occurrences(uiTextFallback(program(split.source)))).toBe(0);
  });
});
