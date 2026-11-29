/**
 * Human-verification widgets the aria snapshot cannot show. Cloudflare Turnstile builds its
 * checkbox in a closed shadow root inside a cross-origin iframe, so the observation has no
 * checkbox, iframe or ref for it, although a person sees "Verify you are human". The widget's
 * frame is still in `page.frames()`, so the observation adds a checkbox with a synthetic ref, and
 * activating it is one real mouse click on the box where a person clicks. Nothing here solves,
 * spoofs or disguises anything.
 */
import { verificationRef } from "@quietlabs/browser-contract";
import type { Frame, Page } from "patchright";

export type VerificationProvider = "cloudflare" | "recaptcha" | "hcaptcha";

const PROVIDERS: { provider: VerificationProvider; label: string; frame: RegExp }[] = [
  {
    provider: "cloudflare",
    label: "Cloudflare",
    frame: /^https:\/\/challenges\.cloudflare\.com\/cdn-cgi\/challenge-platform\/.*turnstile/,
  },
  {
    provider: "recaptcha",
    label: "reCAPTCHA",
    frame: /^https:\/\/www\.(?:google|recaptcha)\.[a-z.]+\/recaptcha\/(?:api2|enterprise)\/anchor/,
  },
  {
    provider: "hcaptcha",
    label: "hCaptcha",
    frame: /^https:\/\/[a-z0-9.-]*hcaptcha\.com\/captcha\/.*checkbox/,
  },
];

const PERIMETERX_FRAME = /^https:\/\/(?:js\.px-cloud\.net|[a-z0-9.-]*\.px-cdn\.net)\//;
const LOADING_TEXT =
  /Performing security verification|Verify you are human|Checking if the site connection is secure|Just a moment/i;
/** The checkbox's centre from the widget's left edge, measured on the rendered widgets. */
const CHECKBOX_OFFSET = { cloudflare: 21, recaptcha: 28, hcaptcha: 30 } as const;
const MIN_WIDTH = 40;
const MIN_HEIGHT = 30;
const FRAME_READ_TIMEOUT = 1_500;

export type VerificationElement = {
  ref: string;
  provider: VerificationProvider;
  name: string;
};

export type Verification = {
  elements: VerificationElement[];
  /** Observation lines, in snapshot syntax, to append to the page text. */
  lines: string[];
};

export const EMPTY_VERIFICATION: Verification = { elements: [], lines: [] };

type Box = { x: number; y: number; width: number; height: number };

async function boxOf(frame: Frame): Promise<Box | undefined> {
  const owner = await frame.frameElement().catch(() => undefined);
  if (!owner) return undefined;
  try {
    await owner.scrollIntoViewIfNeeded({ timeout: 1_000 }).catch(() => {});
    const box = await owner.boundingBox();
    return box && box.width >= MIN_WIDTH && box.height >= MIN_HEIGHT ? box : undefined;
  } finally {
    await owner.dispose().catch(() => {});
  }
}

/** A frame whose own snapshot shows a control is already something the model can act on. */
async function exposesControls(frame: Frame) {
  const text = await frame
    .locator("body")
    .ariaSnapshot({ mode: "ai", timeout: FRAME_READ_TIMEOUT })
    .catch(() => "");
  return /^\s*- (?:checkbox|button)\b/m.test(text);
}

async function widgetFrames(page: Page) {
  const found: { provider: VerificationProvider; label: string; frame: Frame }[] = [];
  for (const frame of page.frames()) {
    const match = PROVIDERS.find(({ frame: pattern }) => pattern.test(frame.url()));
    if (!match || (await exposesControls(frame)) || !(await boxOf(frame))) continue;
    found.push({ provider: match.provider, label: match.label, frame });
  }
  return found;
}

async function showsVerificationPage(page: Page) {
  const text = await page
    .locator("body")
    .innerText({ timeout: FRAME_READ_TIMEOUT })
    .catch(() => "");
  return LOADING_TEXT.test(text.slice(0, 2_000));
}

/** PerimeterX offers a click-twice "Accessible challenge" beside "Press & Hold" in one of its frames. */
async function hasAccessibleChallenge(page: Page) {
  const counts = await Promise.all(
    page.frames().map((frame) =>
      frame
        .getByRole("button", { name: "Accessible challenge" })
        .count()
        .catch(() => 0),
    ),
  );
  return counts.some((count) => count > 0);
}

export async function detectVerification(page: Page): Promise<Verification> {
  const widgets = await widgetFrames(page);
  const elements = widgets.map(({ provider, label }, index) => ({
    ref: verificationRef(index + 1),
    provider,
    name: `Verify you are human (${label})`,
  }));
  const lines = elements.map(({ ref, name }) => `- checkbox "${name}" [ref=${ref}]`);
  if (!elements.length) {
    const px = page.frames().some((frame) => PERIMETERX_FRAME.test(frame.url()));
    if (px && /captcha/i.test(page.url()))
      lines.push(
        (await hasAccessibleChallenge(page))
          ? '- paragraph: Human-verification wall (PerimeterX "Press & Hold"). Click its "Accessible challenge" button once, wait about 4 seconds for the hold button to read "Press again", then click "Press again" once.'
          : '- paragraph: Human-verification wall (PerimeterX "Press & Hold"). Its button is not exposed and cannot be pressed from here: hand the tab to the owner with page_handoff and say what the page shows.',
      );
    else if (await showsVerificationPage(page))
      lines.push(
        "- paragraph: This is a human-verification page and its widget is still loading or is not exposed. Wait 10-15 seconds and observe again; do not reload, which restarts the check.",
      );
  }
  return { elements, lines };
}

/** One real click where a person clicks the widget's checkbox. */
export async function clickVerification(page: Page, provider: VerificationProvider) {
  const widget = (await widgetFrames(page)).find((candidate) => candidate.provider === provider);
  const box = widget && (await boxOf(widget.frame));
  if (!box) return false;
  const x = box.x + Math.min(CHECKBOX_OFFSET[provider], box.width / 4);
  const y = box.y + box.height / 2;
  await page.mouse.move(x - 40, y - 25, { steps: 5 });
  await page.mouse.move(x, y, { steps: 4 });
  await page.mouse.click(x, y);
  return true;
}

/** Classify walls without treating an ordinary page containing the word captcha as blocked. */
export async function classifyChallenge(page: Page, status?: number) {
  const text = (
    await page
      .locator("body")
      .innerText({ timeout: FRAME_READ_TIMEOUT })
      .catch(() => "")
  ).slice(0, 4000);
  const title = await page.title().catch(() => "");
  if (
    /access denied|request blocked|you have been blocked|sorry, you have been blocked/i.test(
      title + "\n" + text,
    ) ||
    ((status === 403 || status === 429) && /forbidden|too many requests|rate limit/i.test(text))
  )
    return "blocked" as const;
  if (
    page
      .frames()
      .some(
        (frame) =>
          PROVIDERS.some((provider) => provider.frame.test(frame.url())) ||
          PERIMETERX_FRAME.test(frame.url()),
      ) ||
    /verify (?:that )?you are human|press & hold|complete the (?:captcha|security check)/i.test(
      text,
    )
  )
    return "interactive" as const;
  if (
    /checking (?:your browser|if the site connection is secure)|performing security verification/i.test(
      text,
    ) ||
    /just a moment/i.test(title)
  )
    return "interstitial" as const;
  return undefined;
}

/** Only passive checks are waited out; interactive controls remain available to the agent. */
export async function waitOutInterstitial(
  page: Page,
  status: number | undefined,
  timeout: number,
  guard: () => void,
) {
  const deadline = performance.now() + Math.min(timeout, 10_000);
  while ((await classifyChallenge(page, status)) === "interstitial") {
    guard();
    if (performance.now() >= deadline) return;
    await new Promise((resolve) =>
      setTimeout(resolve, Math.min(200, Math.max(0, deadline - performance.now()))),
    );
  }
}
