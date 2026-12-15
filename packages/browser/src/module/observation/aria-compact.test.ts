import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { ariaElements } from "@quietlabs/browser-contract";
import { annotateSnapshot } from "./aria-observation";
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
        '    - link "upvote" [ref=e8]',
        "    - generic [ref=e10]:",
        '      - link "A story" [ref=e11]',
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
      "  - text: Open",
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

  test("an element that scrolls is marked after its ref, and the mark is not a name", () => {
    const snapshot = page(
      "- generic [ref=e1]:",
      '  - list "Messages" [ref=e2]:',
      '    - listitem "Item 0" [ref=e3]',
      '    - listitem "Item 1" [ref=e22]',
    );
    const marked = annotateSnapshot(snapshot, { scrolling: new Set(["e2"]) });
    assert.equal(
      marked,
      page(
        "- generic [ref=e1]:",
        '  - list "Messages" [ref=e2] [scrollable]:',
        '    - listitem "Item 0" [ref=e3]',
        '    - listitem "Item 1" [ref=e22]',
      ),
    );
    assert.equal(ariaElements(marked)[1]!.name, "Messages");
  });

  test("annotations preserve a quoted name, a literal ref, and the order of marks", () => {
    const line = `- 'button "Item: [ref=e2]" [ref=e2] [cursor=pointer]'`;
    const marked = annotateSnapshot(line, {
      columns: new Map([["e2", '2/3 "Fri"']]),
      hints: new Map([["e2", "in:Pat's $&"]]),
      modal: new Set(["e2"]),
      scrolling: new Set(["e2"]),
      offscreen: new Set(["e2"]),
      links: new Map([["e2", "/item"]]),
    });
    assert.equal(
      marked,
      page(
        `- 'button "Item: [ref=e2]" [ref=e2] [modal] [scrollable] [hint="in:Pat''s $&"] [offscreen] [column=2/3 "Fri"] [cursor=pointer]':`,
        '  - /url: "/item"',
      ),
    );
    assert.equal(ariaElements(marked)[0]!.name, "Item: [ref=e2]");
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
        "- 'link \"Language: English\" [ref=e7]'",
        '- button "Go" [ref=e8]',
        "- generic [ref=e9] [cursor=pointer]: T",
      ),
    );
  });

  test("a named element's address goes, and a nameless one's stays, as its path when same-origin", () => {
    const snapshot = page(
      '- link "Hungary" [ref=e1]:',
      "  - /url: https://en.wikipedia.org/wiki/Hungary",
      "- link [ref=e2]:",
      "  - /url: https://donate.wikimedia.org/?uselang=en",
      "- button [ref=e3]:",
      '  - /url: "https://en.wikipedia.org/w/index.php?title=A: B#top"',
      "- link [ref=e4]:",
      "  - /url: https://en.wikipedia.org",
      "- link [ref=e5]:",
      "  - /url: https://en.wikipedia.org.evil.test/wiki",
      '- link "Read more" [ref=e6]:',
      "  - /url: /wiki/More",
      '  - img "Arrow" [ref=e7]',
    );
    assert.equal(
      compactAria(snapshot, { origin: "https://en.wikipedia.org" }),
      page(
        '- link "Hungary" [ref=e1]',
        "- link [ref=e2]:",
        "  - /url: https://donate.wikimedia.org/?uselang=en",
        "- button [ref=e3]:",
        '  - /url: "/w/index.php?title=A: B#top"',
        "- link [ref=e4]:",
        "  - /url: /",
        "- link [ref=e5]:",
        "  - /url: https://en.wikipedia.org.evil.test/wiki",
        '- link "Read more" [ref=e6]:',
        '  - img "Arrow" [ref=e7]',
      ),
    );
  });

  test("text the element holding it already says goes, as a calendar day's number does", () => {
    const snapshot = page(
      "- grid [ref=e1]:",
      "  - row [ref=e2]:",
      "    - gridcell [ref=e3] [cursor=pointer]:",
      '      - button "Saturday, January 9, 2027" [ref=e4]:',
      '        - generic "Saturday, January 9, 2027" [ref=e5]: "9"',
      "    - gridcell [ref=e6] [cursor=pointer]:",
      '      - button "Find flights to London from HUF 18,159. Nonstop" [ref=e7]:',
      "        - generic [ref=e8]:",
      "          - generic [ref=e9]: London",
      "          - text: Nonstop",
      "        - generic [ref=e10]: from HUF 18,159",
      "        - generic [ref=e11]: 2 stops",
    );
    assert.equal(
      compactAria(snapshot),
      page(
        "- grid [ref=e1]:",
        "  - row [ref=e2]:",
        '    - button "Saturday, January 9, 2027" [ref=e4]',
        '    - button "Find flights to London from HUF 18,159. Nonstop" [ref=e7]:',
        // What the name does not say stays.
        "      - generic [ref=e11]: 2 stops",
      ),
    );
  });

  test("text is said only as whole words, and a line with a state or kept ref stays", () => {
    const snapshot = page(
      '- button "Monday, January 19, 2027" [ref=e1]:',
      '  - generic [ref=e2]: "9"',
      '- tab "Cheapest from HUF 25,644" [ref=e3]:',
      "  - generic [selected] [ref=e4]: Cheapest",
      '- link "Total" [ref=e5]:',
      "  - generic [ref=e6]: Total",
    );
    assert.equal(
      compactAria(snapshot, { keep: new Set(["e6"]) }),
      page(
        '- button "Monday, January 19, 2027" [ref=e1]:',
        '  - generic [ref=e2]: "9"',
        '- tab "Cheapest from HUF 25,644" [ref=e3]:',
        "  - generic [selected] [ref=e4]: Cheapest",
        '- link "Total" [ref=e5]:',
        "  - generic [ref=e6]: Total",
      ),
    );
  });

  test("a copy drawn for the eye goes when a sibling says it, and a separator with it", () => {
    const snapshot = page(
      "- generic [ref=e1]:",
      '  - combobox "Where from?" [ref=e2]: Budapest',
      "  - generic [aria-hidden] [ref=e3]: Budapest",
      "  - generic [aria-hidden] [ref=e4]: ·",
      "  - generic [aria-hidden] [ref=e5]: ZRH",
      "  - generic [ref=e6]: Budapest",
    );
    assert.equal(
      compactAria(snapshot),
      page(
        "- generic [ref=e1]:",
        '  - combobox "Where from?" [ref=e2]: Budapest',
        "  - generic [aria-hidden] [ref=e5]: ZRH",
        // Text the page shows twice to everyone stays twice.
        "  - generic [ref=e6]: Budapest",
      ),
    );
  });

  test("a page of many siblings and deep nesting compacts in time proportional to its lines", () => {
    const wide = [
      "- list [ref=e0]:",
      ...Array.from(
        { length: 20_000 },
        (_, at) => `  - generic [aria-hidden] [ref=e${at + 1}]: Item ${at}`,
      ),
    ];
    const deep = Array.from(
      { length: 2_000 },
      (_, at) => `${" ".repeat(at)}- generic "Level ${at}" [ref=d${at}]:`,
    );
    const started = performance.now();
    compactAria(page(...wide));
    compactAria(page(...deep));
    assert.ok(performance.now() - started < 2_000, "compaction took too long");
  });

  test("a clickable wrapper of one control gives way to it, and of anything else stays", () => {
    const snapshot = page(
      "- generic [ref=e1] [cursor=pointer]:",
      '  - button "What are good destinations?" [ref=e2]',
      "- generic [ref=e3] [cursor=pointer]:",
      "  - generic [ref=e4]: Details",
    );
    assert.equal(
      compactAria(snapshot),
      page(
        '- button "What are good destinations?" [ref=e2]',
        "- generic [ref=e3] [cursor=pointer]:",
        "  - generic [ref=e4]: Details",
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
