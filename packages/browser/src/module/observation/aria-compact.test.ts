import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { ariaElements } from "@quietlabs/browser-contract";
import { compactAria } from "./aria-compact";

const page = (...lines: string[]) => lines.join("\n");

describe("compactAria", () => {
  test("a layout table reads as its rows, each cell's one element in the cell's place", () => {
    const snapshot = page(
      "- table [ref=e3]:",
      "  - rowgroup [ref=e4]:",
      "    - row [ref=e5]:",
      '      - cell "1." [ref=e6]',
      "      - cell [ref=e7]:",
      '        - link "upvote" [ref=e8] [cursor=pointer]:',
      "          - /url: vote?id=1",
      "      - cell [ref=e9]:",
      "        - generic [ref=e10]:",
      '          - link "A story" [ref=e11] [cursor=pointer]:',
      "            - /url: https://example.com/story",
      "          - text: (example.com)",
      "    - row [ref=e12]",
      "    - row [ref=e13]:",
      "      - cell [ref=e14]",
      "      - cell [ref=e15]:",
      "        - text: 246 points",
    );
    assert.equal(
      compactAria(snapshot),
      page(
        "- table [ref=e3]:",
        "  - row [ref=e5]:",
        '    - cell "1." [ref=e6]',
        '    - link "upvote" [ref=e8]:',
        "      - /url: vote?id=1",
        "    - generic [ref=e10]:",
        '      - link "A story" [ref=e11]:',
        "        - /url: https://example.com/story",
        "      - text: (example.com)",
        "  - row [ref=e13]:",
        // An empty cell keeps the column of the cells after it.
        "    - cell [ref=e14]",
        "    - text: 246 points",
      ),
    );
  });

  test("a wrapper that groups several elements stays, as a card groups its title and button", () => {
    const snapshot = page(
      "- generic [active] [ref=e1]:",
      "  - generic [ref=e6]:",
      '    - heading "Pulse HX-200" [level=2] [ref=e7]',
      "    - paragraph [ref=e8]: $59.00",
      '    - button "Add to cart" [ref=e10]',
      "  - generic [ref=e11]:",
      "    - generic [ref=e12]",
      '    - heading "Echo EB-020" [level=2] [ref=e13]',
    );
    assert.equal(
      compactAria(snapshot),
      page(
        "- generic [active] [ref=e1]:",
        "  - generic [ref=e6]:",
        '    - heading "Pulse HX-200" [level=2] [ref=e7]',
        "    - paragraph [ref=e8]: $59.00",
        '    - button "Add to cart" [ref=e10]',
        // Its empty wrapper gone, the second card holds only its heading.
        '  - heading "Echo EB-020" [level=2] [ref=e13]',
      ),
    );
  });

  test("a line with a name, value, state, annotation or property of its own stays", () => {
    const snapshot = page(
      '- generic "Main menu" [ref=e1]:',
      "  - text: Menu",
      "- generic [ref=e2] [cursor=pointer]",
      "- generic [ref=e3] [offscreen]:",
      '  - button "Close" [ref=e4]',
      '- generic [ref=e5] [column=2/7 "Tue"]:',
      '  - button "09:30" [ref=e6]',
      "- generic [ref=e7]:",
      '  - /url: "/ticket"',
      "- generic [ref=e8]: Plain text",
    );
    assert.equal(compactAria(snapshot), snapshot);
  });

  test("a kept ref's wrapper stays, as an element that scrolls does for a scroll to target", () => {
    const snapshot = page(
      "- generic [ref=e1]:",
      "  - list [ref=e2]:",
      '    - listitem "Item 0" [ref=e3]',
    );
    assert.equal(compactAria(snapshot, { keep: new Set(["e1"]) }), snapshot);
    assert.equal(compactAria(snapshot), page("- list [ref=e2]:", '  - listitem "Item 0" [ref=e3]'));
  });

  test("a pointer cursor goes from controls and stays where only it says an element is clickable", () => {
    const snapshot = page(
      "- 'link \"Language: English\" [ref=e7] [cursor=pointer]':",
      '  - /url: "#"',
      '- button "Go" [ref=e8] [cursor=pointer]',
      "- generic [ref=e9] [cursor=pointer]: T",
    );
    assert.equal(
      compactAria(snapshot),
      page(
        "- 'link \"Language: English\" [ref=e7]':",
        '  - /url: "#"',
        '- button "Go" [ref=e8]',
        "- generic [ref=e9] [cursor=pointer]: T",
      ),
    );
  });

  test("a same-origin address reads as its path, and any other stays as it is", () => {
    const snapshot = page(
      '- link "Hungary" [ref=e1]:',
      "  - /url: https://en.wikipedia.org/wiki/Hungary",
      '- link "Donate" [ref=e2]:',
      "  - /url: https://donate.wikimedia.org/?uselang=en",
      '- button "Compare" [ref=e3]:',
      '  - /url: "https://en.wikipedia.org/w/index.php?title=A: B#top"',
      '- link "Home" [ref=e4]:',
      "  - /url: https://en.wikipedia.org",
      '- link "Elsewhere" [ref=e5]:',
      "  - /url: https://en.wikipedia.org.evil.test/wiki",
    );
    assert.equal(
      compactAria(snapshot, { origin: "https://en.wikipedia.org" }),
      page(
        '- link "Hungary" [ref=e1]:',
        "  - /url: /wiki/Hungary",
        '- link "Donate" [ref=e2]:',
        "  - /url: https://donate.wikimedia.org/?uselang=en",
        '- button "Compare" [ref=e3]:',
        '  - /url: "/w/index.php?title=A: B#top"',
        '- link "Home" [ref=e4]:',
        "  - /url: /",
        '- link "Elsewhere" [ref=e5]:',
        "  - /url: https://en.wikipedia.org.evil.test/wiki",
      ),
    );
  });

  test("the controls a model acts on read the same, every one still shown with its ref", () => {
    const snapshot = page(
      "- generic [ref=e1]:",
      "  - generic [ref=e2]:",
      '    - textbox "ZIP code" [ref=e3]: "60538"',
      "  - listitem [ref=e4]:",
      '    - combobox "Size" [ref=e5]:',
      '      - option "10x10" [selected]',
      '      - option "5x10"',
      "  - cell [ref=e6]:",
      '    - checkbox "Climate controlled" [checked] [ref=e7]',
    );
    const controls = (text: string) =>
      ariaElements(text)
        .filter((element) => ["textbox", "combobox", "checkbox"].includes(element.role))
        .map(({ ref, role, name, value, states, options }) => ({
          ref,
          role,
          name,
          value,
          states,
          options,
        }));
    assert.deepEqual(controls(compactAria(snapshot)), controls(snapshot));
  });
});
