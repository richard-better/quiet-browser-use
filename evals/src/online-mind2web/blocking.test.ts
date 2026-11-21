import { describe, expect, test } from "bun:test";
import { accessOf, challengeOf, siteOf, type PageLook, type Preflight } from "./blocking";

const SITE = "https://www.example.co.uk/";
const page = (url: string, title: string, text?: string): PageLook => ({ url, title, text });
const loaded: Preflight = { reachable: true, look: page(SITE, "Example") };
const walled: Preflight = {
  reachable: true,
  challenge: 'title "Just a moment..."',
  look: page(SITE, "Just a moment..."),
};

describe("challengeOf", () => {
  test.each([
    page(SITE, "Just a moment..."),
    page(SITE, "  Attention Required! | Cloudflare "),
    page(SITE, "Access Denied"),
    page("https://geo.captcha-delivery.com/captcha/?initialCid=x", "example.co.uk"),
    page("https://www.google.com/sorry/index?continue=x", "https://www.google.com/"),
    page(SITE, "Example", "Press & Hold to confirm you are a human (and not a bot)."),
    page(SITE, "Example", "Please enable JS and disable any ad blocker"),
    page(SITE, "Oh noes!", "Access Denied: error code 4d1d. Protected by Anubis From Techaro."),
    { ...page(SITE, "example.co.uk", ""), status: 403 },
    // Bandcamp's, seen in every arm's runs of b962927d on 2026-11-15 and 16.
    page(SITE, "Client Challenge", "example.co.uk is verifying your browser..."),
    page(
      SITE,
      "Example",
      "Enter the characters seen in the image below:\n\nDownload audio CAPTCHA",
    ),
  ])("names the wall on %p", (look) => {
    expect(challengeOf(look)).toBeString();
  });

  test.each([
    page(SITE, "Example - Search results"),
    page(SITE, "Captcha settings", "Our support page explains why some forms show a captcha."),
    page("https://www.example.co.uk/cdn-cgi/l/email-protection", "Contact"),
  ])("leaves the ordinary page %p alone", (look) => {
    expect(challengeOf(look)).toBeUndefined();
  });
});

test("siteOf groups a site's hosts, including under country second-level domains", () => {
  expect(siteOf("https://shop.example.co.uk/a")).toBe("example.co.uk");
  expect(siteOf("https://www.example.com/")).toBe("example.com");
  expect(siteOf("https://m.example.com/")).toBe("example.com");
  expect(siteOf("http://127.0.0.1:4100/")).toBe("127.0.0.1");
  expect(siteOf("about:blank")).toBeUndefined();
});

describe("accessOf", () => {
  test("a run that worked on the site is not blocked", () => {
    const access = accessOf(
      SITE,
      loaded,
      [page(SITE, "Example"), page(`${SITE}find`, "Results")],
      [],
    );
    expect(access).toEqual({
      reachable: true,
      botCheck: false,
      challenges: [],
      reachedSite: true,
      blocked: false,
    });
  });

  test("a wall the preflight met and the agent never got past blocks the run", () => {
    const access = accessOf(SITE, walled, [page(SITE, "Just a moment...")], []);
    expect(access).toMatchObject({ reachable: true, botCheck: true, blocked: true });
    expect(access.challenges).toEqual([
      'preflight: title "Just a moment..."',
      'look 1: title "Just a moment..."',
    ]);
  });

  test("a wall the agent got past is recorded but does not block the run", () => {
    const access = accessOf(
      SITE,
      walled,
      [page(SITE, "Just a moment..."), page(SITE, "Example")],
      [],
    );
    expect(access).toMatchObject({ botCheck: true, reachedSite: true, blocked: false });
  });

  test("ending on a wall blocks the run even after pages of the site", () => {
    const access = accessOf(
      SITE,
      loaded,
      [page(SITE, "Example"), page(`${SITE}search`, "Pardon Our Interruption")],
      [],
    );
    expect(access).toMatchObject({ reachedSite: true, blocked: true });
  });

  test("an unreachable site blocks the run; an agent that never browsed a reachable one is not blocked", () => {
    const down: Preflight = { reachable: false, error: "net::ERR_NAME_NOT_RESOLVED" };
    expect(accessOf(SITE, down, [page("chrome-error://chromewebdata/", "")], []).blocked).toBe(
      true,
    );
    expect(accessOf(SITE, loaded, [], []).blocked).toBe(false);
  });

  test("a wall seen only in the model's input blocks a run that never reached the site", () => {
    const text = ["Please verify you are a human before continuing."];
    expect(accessOf(SITE, loaded, [page("about:blank", "")], text)).toMatchObject({
      botCheck: true,
      blocked: true,
    });
    // On the site past the wall, the same text only records that a bot check was seen.
    expect(accessOf(SITE, loaded, [page(SITE, "Example")], text)).toMatchObject({
      botCheck: true,
      blocked: false,
    });
  });
});
