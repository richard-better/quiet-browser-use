// Human-like pointer, typing and wheel input for agent actions. Playwright teleports the pointer to the exact
// center of an element, presses it a few milliseconds later and types with no gaps, which behavioral bot checks
// score directly. These helpers travel along a curved path, land a few pixels off center, pace keys and spread
// a scroll over several wheel events. Every emitted event runs `guard` first, so an owner taking the tab or a
// closed task stops the action before its next event, and every delay ends early when `signal` aborts.
import type { ElementHandle, Page } from "patchright";
import { setTimeout as sleep } from "node:timers/promises";
import { BrowserFailure } from "./task";

export type Point = { x: number; y: number };
/** Throws to stop the operation before the next event it would send. */
export type Guard = () => void;

/** Each tab's last pointer position, so the next movement starts where the hand actually is. */
const pointers = new WeakMap<Page, Point>();
const DEFAULT_VIEWPORT = { width: 1280, height: 720 };
/** Longer text is filled in one step; typing it key by key would take too long to be useful. */
const MAX_TYPED_LENGTH = 120;

function randomBetween(min: number, max: number, random: () => number = Math.random) {
  return min + random() * (max - min);
}

/** Where the pointer is on `page`: its last position, or a random point in the viewport on first use. */
export function pointerOf(page: Page): Point {
  const known = pointers.get(page);
  if (known) return known;
  const viewport = page.viewportSize() ?? DEFAULT_VIEWPORT;
  return { x: viewport.width * Math.random(), y: viewport.height * Math.random() };
}

/**
 * The points a pointer passes through on its way from `from` to `to`, ending exactly on `to`. The path is a
 * cubic Bezier whose control points are pushed off the straight line, so the hand bows a little; longer moves
 * get more points, between 6 and 16.
 */
export function bezierPath(from: Point, to: Point, random: () => number = Math.random): Point[] {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const distance = Math.hypot(dx, dy);
  const steps = Math.min(16, Math.max(6, Math.round(distance / 40)));
  // Rounding in the curve's weights would move a pointer that has nowhere to go.
  if (distance === 0) return Array.from({ length: steps }, () => ({ x: to.x, y: to.y }));
  const normal = { x: -dy / distance, y: dx / distance };
  const jitter = (scale: number) => (random() * 2 - 1) * scale;
  // Control points sit a little off the line, on one side for both, so the path bows like a hand's.
  const bow = jitter(0.15) * distance;
  const point = (fraction: number, sideways: number): Point => ({
    x: from.x + dx * fraction + normal.x * sideways,
    y: from.y + dy * fraction + normal.y * sideways,
  });
  const first = point(0.25 + jitter(0.08), bow);
  const second = point(0.75 + jitter(0.08), bow * 0.6);
  return Array.from({ length: steps }, (_, index) => {
    // The last point is `to` itself, so the click that follows lands exactly where it was aimed.
    if (index === steps - 1) return { x: to.x, y: to.y };
    const t = (index + 1) / steps;
    const u = 1 - t;
    const a = u * u * u;
    const b = 3 * u * u * t;
    const c = 3 * u * t * t;
    const d = t * t * t;
    return {
      x: a * from.x + b * first.x + c * second.x + d * to.x,
      y: a * from.y + b * first.y + c * second.y + d * to.y,
    };
  });
}

/**
 * Moves the pointer from `from` to `to` one event at a time, 2 to 6 ms apart, as a quick hand and
 * a high-rate mouse report it: a move takes about 100 ms. Returns `to`.
 */
export async function move(
  page: Page,
  from: Point,
  to: Point,
  guard: Guard,
  signal?: AbortSignal,
): Promise<Point> {
  if (Math.hypot(to.x - from.x, to.y - from.y) < 1) return to;
  const path = bezierPath(from, to);
  for (const [index, point] of path.entries()) {
    guard();
    await page.mouse.move(point.x, point.y);
    pointers.set(page, point);
    if (index < path.length - 1) await sleep(randomBetween(2, 6), undefined, { signal });
  }
  return to;
}

type Box = { x: number; y: number; width: number; height: number };
type Landing = { position: Point; point: Point };

/** How long a landing point may take to pass its trial before the next point is tried. */
const LANDING_CHECK_MS = 300;
/** Random points tried before the plain action, which aims at the middle of the element. */
const LANDING_ATTEMPTS = 3;

/** A point inside the inner 60 % of a box, as a relative position and as a page point. */
function landingIn(box: Box): Landing {
  const position = {
    x: box.width * randomBetween(0.2, 0.8),
    y: box.height * randomBetween(0.2, 0.8),
  };
  return { position, point: { x: box.x + position.x, y: box.y + position.y } };
}

/**
 * A landing point that `check` accepts. The check is a trial action that sends no input, so a point covered by a
 * fixed header or an overlay fails it without the hand having moved there. Undefined when no point passes.
 */
async function acceptedLanding(
  box: Box,
  check: (position: Point) => Promise<void>,
  guard: Guard,
): Promise<Landing | undefined> {
  for (let attempt = 0; attempt < LANDING_ATTEMPTS; attempt++) {
    const landing = landingIn(box);
    guard();
    try {
      await check(landing.position);
      return landing;
    } catch {
      // Covered, hidden or outside the viewport here: try another point.
    }
  }
  return undefined;
}

/**
 * The element's box when it is a single rectangle, scrolled into view so the pointer's path ends on the page. An
 * inline element spread over lines or around blocks has a union box whose middle can be empty space, so it has no
 * single point to aim at.
 */
async function aimableBox(target: ElementHandle): Promise<Box | null> {
  const rectangles = await target.evaluate((node) =>
    node instanceof Element ? node.getClientRects().length : 0,
  );
  if (rectangles !== 1) return null;
  await target.scrollIntoViewIfNeeded();
  return target.boundingBox();
}

function centerOf(box: Box): Point {
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}

/**
 * Clicks an element the way a hand does: the pointer travels to a point inside it, then Playwright clicks that
 * point, so its own hit-target checks still run on the final click. A point that fails its trial is replaced, and
 * when none passes, the plain click at the element's middle runs with nothing sent before it. Without an aimable
 * box, the plain click too. `noWaitAfter` defaults to true, as the plain clicks use; a submit button waits for its
 * navigation.
 */
export async function clickElement(
  page: Page,
  target: ElementHandle,
  guard: Guard,
  signal?: AbortSignal,
  options: { noWaitAfter?: boolean; paced?: boolean } = {},
): Promise<void> {
  const noWaitAfter = options.noWaitAfter ?? true;
  if (options.paced === false) {
    guard();
    pointers.delete(page);
    await target.click({ noWaitAfter });
    return;
  }
  const box = await aimableBox(target);
  const landing =
    box &&
    (await acceptedLanding(
      box,
      (position) => target.click({ trial: true, position, timeout: LANDING_CHECK_MS }),
      guard,
    ));
  if (!box || !landing) {
    guard();
    await target.click({ noWaitAfter });
    if (box) pointers.set(page, centerOf(box));
    return;
  }
  const { position, point } = landing;
  await move(page, pointerOf(page), point, guard, signal);
  guard();
  await target.click({ position, delay: randomBetween(40, 120), noWaitAfter });
  pointers.set(page, point);
}

/** Hovers an element the way a hand does; see `clickElement`. */
export async function hoverElement(
  page: Page,
  target: ElementHandle,
  guard: Guard,
  signal?: AbortSignal,
): Promise<void> {
  const box = await aimableBox(target);
  const landing =
    box &&
    (await acceptedLanding(
      box,
      (position) => target.hover({ trial: true, position, timeout: LANDING_CHECK_MS }),
      guard,
    ));
  if (!box || !landing) {
    guard();
    await target.hover();
    if (box) pointers.set(page, centerOf(box));
    return;
  }
  const { position, point } = landing;
  await move(page, pointerOf(page), point, guard, signal);
  guard();
  await target.hover({ position });
  pointers.set(page, point);
}

/** Clicks a page point, for visual controls that have no element to resolve. */
export async function clickAt(
  page: Page,
  point: Point,
  guard: Guard,
  signal?: AbortSignal,
): Promise<void> {
  await move(page, pointerOf(page), point, guard, signal);
  guard();
  await page.mouse.click(point.x, point.y, { delay: randomBetween(40, 120) });
  pointers.set(page, point);
}

/** How often a held button checks that the task still holds the tab. */
const HOLD_SLICE_MS = 100;

/**
 * Presses the button at `point`, keeps it down for `holdMs` and releases it, as a press-and-hold
 * check (PerimeterX "Press & Hold") wants. The wait is cut into short slices that each run
 * `guard`, so an owner taking the tab or a cancelled task ends the hold early; the button is
 * released whatever happens. With `human`, the pointer travels to the point and trembles by a
 * pixel or so while held, as a resting hand does.
 */
export async function holdAt(
  page: Page,
  point: Point,
  holdMs: number,
  guard: Guard,
  signal: AbortSignal | undefined,
  human: boolean,
): Promise<void> {
  if (human) await move(page, pointerOf(page), point, guard, signal);
  else await page.mouse.move(point.x, point.y);
  guard();
  await page.mouse.down();
  try {
    const end = performance.now() + holdMs;
    for (let left = holdMs; left > 0; left = end - performance.now()) {
      await sleep(Math.min(HOLD_SLICE_MS, left), undefined, { signal });
      guard();
      if (human)
        await page.mouse.move(
          point.x + randomBetween(-1.5, 1.5),
          point.y + randomBetween(-1.5, 1.5),
        );
    }
    if (human) await page.mouse.move(point.x, point.y);
  } finally {
    await page.mouse.up();
  }
  pointers.set(page, point);
}

/**
 * Presses and holds an element; see `holdAt`. With `human`, the press lands on a point inside it
 * that passes a trial click, as `clickElement`'s does; otherwise, and when none passes, on its
 * middle, which the action's own trial click has already checked.
 */
export async function holdElement(
  page: Page,
  target: ElementHandle,
  holdMs: number,
  guard: Guard,
  signal: AbortSignal | undefined,
  human: boolean,
): Promise<void> {
  await target.scrollIntoViewIfNeeded();
  const box = await target.boundingBox();
  if (!box) throw new BrowserFailure("The element has no box to press on. Observe again.");
  const landing =
    human &&
    (await acceptedLanding(
      box,
      (position) => target.click({ trial: true, position, timeout: LANDING_CHECK_MS }),
      guard,
    ));
  await holdAt(page, landing ? landing.point : centerOf(box), holdMs, guard, signal, human);
}

async function isPlainText(target: ElementHandle): Promise<boolean> {
  return target.evaluate((node) => {
    if (node instanceof HTMLTextAreaElement) return true;
    if (node instanceof HTMLInputElement)
      return ["text", "search", "email", "url", "tel", "password", "number"].includes(node.type);
    return node instanceof HTMLElement && node.isContentEditable;
  });
}

/**
 * Replaces a plain text control's value by clicking into it, clearing it and typing one key at a time, 25 to
 * 90 ms apart by default. Unpaced input retains focus and control checks for every key.
 * Returns false without sending anything for other controls (dates, pickers), long text and text
 * with line breaks or tabs, which the caller fills in one step instead.
 *
 * Every key goes to whatever has focus, not to the field: a page may move focus after one character, and the
 * rest of the text must not follow it. So before each key the field must still hold focus, or typing stops with
 * an error and the caller reports the action as uncertain. A field whose value still differs afterwards (a mask
 * or a maximum length) gets one `fill`, as before typing existed.
 *
 * `followOverlay`: when the click itself moves focus to another text field, as a combobox does when it opens its
 * own overlay input, the text goes there instead. Never for a password field.
 */
export async function typeText(
  page: Page,
  target: ElementHandle,
  text: string,
  guard: Guard,
  signal?: AbortSignal,
  options: { followOverlay?: boolean; paced?: boolean } = {},
): Promise<boolean> {
  if (text.length > MAX_TYPED_LENGTH || /[\t\n\r\v\f]/.test(text)) return false;
  if (!(await isPlainText(target))) return false;
  const paced = options.paced ?? true;
  await clickElement(page, target, guard, signal, { paced });
  const overlay = options.followOverlay ? await overlayField(target, !paced) : null;
  const field = overlay ?? target;
  try {
    return await typeInto(page, field, text, guard, paced, signal);
  } finally {
    await overlay?.dispose().catch(() => {});
  }
}

/** The text field the page moved focus to, away from `target`; null when focus stayed or `target` is a password. */
async function overlayField(
  target: ElementHandle,
  waitForEditor: boolean,
): Promise<ElementHandle | null> {
  const handle = await target.evaluateHandle(async (node, wait) => {
    if (node instanceof HTMLInputElement && node.type === "password") return null;
    let active = node.ownerDocument?.activeElement ?? null;
    while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
    // A picker can replace its input on the next paint. Never follow a delayed transfer
    // to an unrelated field, or follow focus after typing has started.
    const label = node instanceof Element && node.getAttribute("aria-label");
    if (wait && label && active === node) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 50);
        requestAnimationFrame(() => {
          clearTimeout(timer);
          resolve();
        });
      });
      active = node.ownerDocument?.activeElement ?? null;
      while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
      if (active?.getAttribute("aria-label") !== label) return null;
    }
    if (!active || active === node || node.contains(active)) return null;
    const text =
      active instanceof HTMLTextAreaElement ||
      (active instanceof HTMLInputElement &&
        ["text", "search", "email", "url", "tel", "number"].includes(active.type)) ||
      (active instanceof HTMLElement && active.isContentEditable);
    return text ? active : null;
  }, waitForEditor);
  const element = handle.asElement();
  if (!element) await handle.dispose();
  return element;
}

/** Clears the focused `target` and types `text` into it key by key; see `typeText`. */
async function typeInto(
  page: Page,
  target: ElementHandle,
  text: string,
  guard: Guard,
  paced: boolean,
  signal?: AbortSignal,
): Promise<boolean> {
  const guardFocus = async () => {
    guard();
    const focused = await target.evaluate((node) => {
      const root = node.getRootNode();
      const active =
        root instanceof Document || root instanceof ShadowRoot ? root.activeElement : null;
      return active !== null && node.contains(active);
    });
    if (!focused) throw new BrowserFailure("Focus left the field while typing.");
  };
  await guardFocus();
  await page.keyboard.press("ControlOrMeta+A");
  await guardFocus();
  await page.keyboard.press("Backspace");
  for (const [index, character] of [...text].entries()) {
    if (paced && index > 0) await sleep(randomBetween(25, 90), undefined, { signal });
    await guardFocus();
    // Playwright names only keys of its US layout; anything else goes in as text.
    if (/^[a-zA-Z0-9]$/.test(character)) await page.keyboard.press(character);
    else await page.keyboard.type(character);
  }
  const value = await target.evaluate((node) =>
    node instanceof HTMLInputElement || node instanceof HTMLTextAreaElement
      ? node.value
      : undefined,
  );
  if (value === undefined || value === text) return true;
  await guardFocus();
  await target.fill(text);
  return true;
}

/**
 * Scrolls by `delta` the way a wheel or trackpad does: 6 to 12 wheel events that ease in and out, rather than one
 * jump. The pointer must already rest over the page; the wheel scrolls what is under it.
 */
export async function wheel(
  page: Page,
  delta: Point,
  guard: Guard,
  signal?: AbortSignal,
): Promise<void> {
  const count = Math.round(randomBetween(6, 12));
  const ease = (t: number) => t * t * (3 - 2 * t);
  let sentX = 0;
  let sentY = 0;
  for (let index = 1; index <= count; index++) {
    // Cumulative rounding makes the events add up to exactly `delta`.
    const fraction = ease(index / count);
    const x = Math.round(delta.x * fraction);
    const y = Math.round(delta.y * fraction);
    const dx = x - sentX;
    const dy = y - sentY;
    sentX = x;
    sentY = y;
    if (dx !== 0 || dy !== 0) {
      guard();
      await page.mouse.wheel(dx, dy);
    }
    if (index < count) await sleep(randomBetween(12, 22), undefined, { signal });
  }
}
