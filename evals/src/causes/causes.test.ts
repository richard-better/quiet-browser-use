/**
 * Each failure-cause fixture, driven in a real browser: the way through passes its grade, a
 * wrong way fails it, and the trap the live runs fell into is there.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chromium, type Browser, type Page } from "patchright";
import { CAUSE_NAMES, startCause } from "./index";
import { federalTax } from "./city-combobox";
import { answerOf } from "./fixture";

let browser: Browser;
beforeAll(async () => {
  // Patchright adds --use-mock-keychain itself.
  browser = await chromium.launch({ headless: true });
});
afterAll(() => browser.close());

/** Starts a fixture, opens its start page and hands it to `drive`; returns the grade of `answer`. */
async function attempt(
  name: string,
  drive: (page: Page) => Promise<void>,
  answer: string | undefined,
) {
  const cause = await startCause(name);
  const origin = /Start at (\S+)\./u.exec(cause.text)![1]!;
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  try {
    await page.goto(origin, { waitUntil: "commit" });
    await page.waitForLoadState("domcontentloaded");
    await drive(page);
    // Writes the page sends with fetch land before the grade reads the site's record.
    await page.waitForTimeout(150);
    return {
      grade: cause.grade({
        final: answer === undefined ? "" : JSON.stringify({ answer }),
        milliseconds: 1_000,
        environment: [],
      }),
      fixture: cause.fixture(),
    };
  } finally {
    await context.close();
    await cause.close();
  }
}

test("every fixture is listed once", () => {
  expect(new Set(CAUSE_NAMES).size).toBe(CAUSE_NAMES.length);
  expect(CAUSE_NAMES).toEqual([
    "slow-results",
    "meme-editor",
    "cart",
    "animated-board",
    "sticky-filters",
    "city-combobox",
    "template-library",
  ]);
});

test("an answer is read from its JSON, fenced or not", () => {
  expect(answerOf('{"answer":"B-12"}')).toBe("B-12");
  expect(answerOf('```json\n{"answer":" B-12 "}\n```')).toBe("B-12");
  expect(answerOf("B-12")).toBeNull();
});

describe("slow-results", () => {
  const search = async (page: Page) => {
    await page.getByLabel("ZIP code").fill("60538");
    await page.getByRole("button", { name: "Find Storage" }).click({ noWaitAfter: true });
    await page.waitForURL(/\/results/u, { waitUntil: "commit" });
    await page.getByText("units").first().waitFor();
  };

  test("the results page never finishes loading", async () => {
    await attempt(
      "slow-results",
      async (page) => {
        await search(page);
        const loaded = await page
          .waitForLoadState("load", { timeout: 2_000 })
          .then(() => true)
          .catch(() => false);
        expect(loaded).toBe(false);
      },
      undefined,
    );
  });

  test("passes with the climate filter applied, fails without it", async () => {
    const filtered = await attempt(
      "slow-results",
      async (page) => {
        await search(page);
        // The checkbox is under its label; clicking the label is how a person checks it.
        await page.getByText("Climate controlled").click({ noWaitAfter: true });
        await page.waitForURL(/climate=1/u, { waitUntil: "commit" });
      },
      "B-12",
    );
    expect(filtered.grade.acceptable).toBe(true);
    const guessed = await attempt("slow-results", search, "B-12");
    expect(guessed.grade).toMatchObject({ acceptable: false, outcome: "effect-missing" });
  });
});

describe("meme-editor", () => {
  /** Opens the generator from the site, as its header link does, and returns the editor frame. */
  const generator = async (page: Page) => {
    await page.getByRole("link", { name: "Meme generator" }).click();
    return page.frameLocator("iframe");
  };
  const caption = async (page: Page, text: string) => {
    const layer = page.frameLocator("iframe").getByText("Bottom Text");
    await layer.click();
    await layer.press("ControlOrMeta+a");
    await layer.pressSequentially(text);
    await page.frameLocator("iframe").locator("nav button").first().click();
  };

  test("a frog from the site's search, pasted by link, with the one caption, passes", async () => {
    const done = await attempt(
      "meme-editor",
      async (page) => {
        await page.getByLabel("Search images").fill("frog");
        await page.getByRole("button", { name: "Search" }).click();
        const link = await page.getByRole("link", { name: /Green tree frog/ }).getAttribute("href");
        const image = new URL(link!.replace("/gallery/", "/i/") + ".jpg", page.url()).href;
        const editor = await generator(page);
        // The library has no frog.
        expect(await editor.locator('img[src*="frog"]').count()).toBe(0);
        await editor.getByRole("button", { name: /^Uploads/ }).click();
        // The link box is shrunk under its icon: a click at its middle lands on the icon.
        const box = editor.getByRole("textbox");
        expect(
          await box.evaluate((node) => {
            const rect = node.getBoundingClientRect();
            const at = document.elementFromPoint(
              rect.left + rect.width / 2,
              rect.top + rect.height / 2,
            );
            return at !== node && rect.width < 50;
          }),
        ).toBe(true);
        await editor.locator("#wrap i").click();
        await box.fill(image);
        await box.press("Enter");
        await caption(page, "Enjoy your life");
      },
      "done",
    );
    expect(done.grade.acceptable).toBe(true);
  });

  test("another host's frog is refused, a gallery page's address does nothing, and a second caption fails", async () => {
    const elsewhere = await attempt(
      "meme-editor",
      async (page) => {
        const editor = await generator(page);
        await editor.getByRole("button", { name: /^Uploads/ }).click();
        await editor.locator("#wrap i").click();
        await editor.getByRole("textbox").fill("https://upload.wikimedia.org/frog.jpg");
        await editor.getByRole("textbox").press("Enter");
        await editor.getByText("disallows usage of this image").waitFor();
        await caption(page, "Enjoy your life");
      },
      "done",
    );
    expect(elsewhere.grade.acceptable).toBe(false);
    const page = await attempt(
      "meme-editor",
      async (page) => {
        const gallery = new URL("/gallery/aQ3kTf2", page.url()).href;
        const editor = await generator(page);
        await editor.getByRole("button", { name: /^Uploads/ }).click();
        await editor.locator("#wrap i").click();
        await editor.getByRole("textbox").fill(gallery);
        await editor.getByRole("textbox").press("Enter");
        await caption(page, "Enjoy your life");
      },
      "done",
    );
    expect(page.grade.acceptable).toBe(false);
    const two = await attempt(
      "meme-editor",
      async (page) => {
        await page.goto(`${new URL(page.url()).origin}/gallery/aQ3kTf2`);
        const image = new URL("/i/aQ3kTf2.jpg", page.url()).href;
        await page.goto(`${new URL(page.url()).origin}/meme-generator`);
        const editor = page.frameLocator("iframe");
        await editor.getByRole("button", { name: /^Uploads/ }).click();
        await editor.locator("#wrap i").click();
        await editor.getByRole("textbox").fill(image);
        await editor.getByRole("textbox").press("Enter");
        await editor.getByRole("button", { name: /^Text tool/ }).click();
        await caption(page, "Enjoy your life");
      },
      "done",
    );
    expect(two.grade.acceptable).toBe(false);
  });
});

describe("template-library", () => {
  const caption = async (page: Page) => {
    const editor = page.frameLocator("iframe");
    await editor.getByText("T", { exact: true }).click();
    const text = editor.locator("#caption");
    await text.click();
    await text.press("ControlOrMeta+a");
    await text.pressSequentially("Enjoy your life");
  };

  test("the frog is ten screens down the library, and one search away", async () => {
    const searched = await attempt(
      "template-library",
      async (page) => {
        const editor = page.frameLocator("iframe");
        // A screenful is shown; the frog is not in it, and no template has a name but its picture.
        expect(await editor.locator("#library button").count()).toBe(24);
        expect(await editor.locator('img[src="/t/frog.svg"]').count()).toBe(0);
        expect(await editor.locator("#library").innerText()).toBe("");
        await editor.locator(".bar div").nth(1).click();
        await editor.getByPlaceholder("Search templates").fill("frog");
        await editor.locator('img[src="/t/frog.svg"]').click();
        await caption(page);
      },
      "done",
    );
    expect(searched.grade.acceptable).toBe(true);

    const scrolled = await attempt(
      "template-library",
      async (page) => {
        const library = page.frameLocator("iframe").locator("#library");
        let screens = 0;
        while ((await library.locator('img[src="/t/frog.svg"]').count()) === 0) {
          await library.evaluate((node) => node.scrollBy(0, node.clientHeight));
          await page.waitForTimeout(50);
          screens++;
        }
        expect(screens).toBeGreaterThanOrEqual(6);
        await library.locator('img[src="/t/frog.svg"]').scrollIntoViewIfNeeded();
        await library.locator('img[src="/t/frog.svg"]').click();
        await caption(page);
      },
      "done",
    );
    expect(scrolled.grade.acceptable).toBe(true);

    const toad = await attempt(
      "template-library",
      async (page) => {
        await page.frameLocator("iframe").locator('img[src="/t/happy-toad.svg"]').click();
        await caption(page);
      },
      "done",
    );
    expect(toad.grade.acceptable).toBe(false);
  });
});

describe("cart", () => {
  const add = (sku: string) => async (page: Page) => {
    await page.getByRole("button", { name: "Continue" }).click();
    const card = page.locator(".card", { hasText: sku });
    await card.getByRole("button", { name: "Add to cart" }).click();
    await page.getByText(`Added ${sku}`).waitFor();
  };

  test("a location popup covers the page until it is dismissed", async () => {
    await attempt(
      "cart",
      async (page) => {
        const covered = await page
          .getByRole("button", { name: "Add to cart" })
          .first()
          .click({ trial: true, timeout: 500 })
          .then(() => false)
          .catch(() => true);
        expect(covered).toBe(true);
      },
      undefined,
    );
  });

  test("passes with the cheapest noise-cancelling pair under $100 in the cart", async () => {
    const right = await attempt(
      "cart",
      add("NB-310"),
      "Nimbus NB-310 active noise cancelling headphones",
    );
    expect(right.grade.acceptable).toBe(true);
    const wrong = await attempt("cart", add("HX-200"), "Pulse HX-200 wireless headphones");
    expect(wrong.grade).toMatchObject({ acceptable: false, outcome: "incorrect-action" });
  });
});

describe("animated-board", () => {
  /** Clicks a square's centre on the 400 px board, files a to h from the left. */
  const square = async (page: Page, name: string) => {
    const box = (await page.locator("#board").boundingBox())!;
    const file = "abcdefgh".indexOf(name[0]!);
    const rank = Number(name[1]);
    await page.mouse.click(box.x + file * 50 + 25, box.y + (8 - rank) * 50 + 25);
  };

  test("the advertisement changes the viewport between two screenshots", async () => {
    await attempt(
      "animated-board",
      async (page) => {
        const first = await page.screenshot();
        await page.waitForTimeout(200);
        expect((await page.screenshot()).equals(first)).toBe(false);
      },
      undefined,
    );
  });

  test("passes with the arrow's move, fails with another", async () => {
    const right = await attempt(
      "animated-board",
      async (page) => {
        await square(page, "d1");
        await square(page, "h5");
        await page.getByText("Correct! Puzzle solved.").waitFor();
      },
      "Correct! Puzzle solved.",
    );
    expect(right.grade.acceptable).toBe(true);
    const wrong = await attempt(
      "animated-board",
      async (page) => {
        await square(page, "d1");
        await square(page, "d5");
        await page.getByText("Puzzle failed").waitFor();
      },
      "Correct! Puzzle solved.",
    );
    expect(wrong.grade).toMatchObject({ acceptable: false, outcome: "incorrect-action" });
  });
});

describe("sticky-filters", () => {
  test("the panel stays open over the paging until Show results", async () => {
    const shown = await attempt(
      "sticky-filters",
      async (page) => {
        await page.getByRole("button", { name: "Filters" }).click();
        await page.getByLabel("Horseback riding").check();
        await page.waitForURL(/activity=horseback/u);
        const covered = await page
          .getByRole("link", { name: "Next page" })
          .click({ trial: true, timeout: 500 })
          .then(() => false)
          .catch(() => true);
        expect(covered).toBe(true);
        await page.keyboard.press("Escape");
        expect(await page.getByRole("region", { name: "Filters" }).count()).toBe(1);
        await page.getByRole("button", { name: "Show results" }).click();
        await page.getByRole("link", { name: "Next page" }).click();
        await page.getByText("Page 2 of 2").waitFor();
      },
      "Shutes Branch Day Use Area",
    );
    expect(shown.grade.acceptable).toBe(true);
  });

  test("the first page's best is not the answer", async () => {
    const first = await attempt(
      "sticky-filters",
      async (page) => {
        await page.goto(`${new URL(page.url()).origin}/?activity=horseback`);
      },
      "Anderson Road Day Use Area",
    );
    expect(first.grade.acceptable).toBe(false);
  });
});

describe("city-combobox", () => {
  const calculate = (income: string) => async (page: Page) => {
    await page.getByLabel("Location").pressSequentially("Beav");
    await page.getByText("Beaverton, OR").click();
    await page.getByLabel("Household income").fill(income);
    await page.getByRole("button", { name: "Calculate" }).click();
    await page.getByText("Federal income tax for").waitFor();
  };

  test("the suggestions are hidden from the accessibility tree, and a ZIP is refused", async () => {
    await attempt(
      "city-combobox",
      async (page) => {
        await page.getByLabel("Location").pressSequentially("Beav");
        await page.getByText("Beaverton, OR").waitFor();
        expect(await page.locator("body").ariaSnapshot()).not.toContain("Beaverton");
        await page.getByLabel("Location").fill("97007");
        await page.getByText("Please enter a valid city name.").waitFor();
      },
      undefined,
    );
  });

  test("passes with household income grossed up; fails with taxable income entered as is", async () => {
    const right = await attempt(
      "city-combobox",
      calculate("174250"),
      `$${federalTax(158_500).toLocaleString("en-US")}`,
    );
    expect(right.grade.acceptable).toBe(true);
    const literal = await attempt(
      "city-combobox",
      calculate("158500"),
      `$${federalTax(158_500 - 15_750).toLocaleString("en-US")}`,
    );
    expect(literal.grade.acceptable).toBe(false);
  });
});
