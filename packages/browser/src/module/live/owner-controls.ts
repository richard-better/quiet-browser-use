import type { Page } from "patchright";
import {
  OwnerInputNotDispatchedError,
  ownerInputSchema,
  type OwnerInput,
  type OwnerSnapshot,
} from "@quietlabs/browser-contract";
import { captureVisual, validateVisual, type VisualGrounding } from "../observation/visual";

/** Owner-only viewing keeps input bound to the exact captured page and viewport. */
export class OwnerControls {
  private readonly frames = new WeakMap<
    Page,
    { grounding?: VisualGrounding; revision: number; detach?: () => void }
  >();

  private state(page: Page) {
    let state = this.frames.get(page);
    if (!state) {
      state = { revision: 0 };
      this.frames.set(page, state);
      const current = state;
      const invalidate = () => {
        current.revision++;
        current.grounding = undefined;
      };
      page.on("framenavigated", invalidate);
      page.on("close", invalidate);
      state.detach = () => {
        page.off("framenavigated", invalidate);
        page.off("close", invalidate);
      };
    }
    return state;
  }

  forget(page: Page) {
    this.frames.get(page)?.detach?.();
    this.frames.delete(page);
  }

  async snapshot(page: Page, checkOwner: () => void): Promise<OwnerSnapshot> {
    checkOwner();
    const state = this.state(page);
    const revision = state.revision;
    let grounding = await captureVisual(page);
    let stable = false;
    for (let attempt = 0; attempt < 3; attempt++) {
      const next = await captureVisual(page);
      stable = next.hash === grounding.hash;
      grounding = next;
      if (stable) break;
    }
    if (!stable) throw new OwnerInputNotDispatchedError();
    checkOwner();
    if (state.revision !== revision)
      throw new Error("Owner page changed while viewing. Refresh the view.");
    state.grounding = grounding;
    const { id, data, width, height } = grounding.screenshot;
    return { id, data, width, height, url: page.url() };
  }

  async input(page: Page, snapshot: string, input: OwnerInput, checkOwner: () => void) {
    const action = ownerInputSchema.parse(input);
    const state = this.state(page);
    try {
      checkOwner();
      const grounding = state.grounding;
      await validateVisual(page, grounding, snapshot, ownerInputPoints(action));
      checkOwner();
      if (state.grounding !== grounding)
        throw new Error("Owner view changed. Refresh before interacting.");
    } catch {
      throw new OwnerInputNotDispatchedError();
    }
    state.grounding = undefined;
    await dispatchOwnerInput(page, action);
  }
}

/** The viewport points an owner input lands on: none for keyboard input and scrolling. */
export function ownerInputPoints(action: OwnerInput): { x: number; y: number }[] {
  if (action.type === "click") return [action];
  if (action.type === "drag") return [action.from, action.to];
  return [];
}

export async function dispatchOwnerInput(page: Page, action: OwnerInput) {
  if (action.type === "click") await page.mouse.click(action.x, action.y);
  else if (action.type === "type") await page.keyboard.insertText(action.text);
  else if (action.type === "press") await page.keyboard.press(action.key);
  else if (action.type === "scroll") await page.mouse.wheel(action.x, action.y);
  else {
    await page.mouse.move(action.from.x, action.from.y);
    await page.mouse.down();
    try {
      await page.mouse.move(action.to.x, action.to.y, { steps: 12 });
    } finally {
      await page.mouse.up();
    }
  }
}
