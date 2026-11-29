import type { BrowserObservation, BrowserResult } from "./result";

type ModelObservation = Omit<Partial<BrowserObservation>, "screenshot"> & {
  id: string;
  url: string;
  title: string;
  screenshot?: Omit<NonNullable<BrowserObservation["screenshot"]>, "data">;
  contentOmitted?: string;
};
type ModelResult = Omit<BrowserResult, "timing" | "observation"> & {
  observation?: ModelObservation;
};

export type BrowserPresentationOptions = {
  fullObservation?: boolean;
  includeCodeObservation?: boolean;
};

/** Only use deltas against snapshots actually delivered to this model session. */
export class BrowserModelContext {
  private readonly delivered = new Set<string>();

  reset() {
    this.delivered.clear();
  }

  present(result: BrowserResult, options: BrowserPresentationOptions = {}) {
    const observation = result.observation;
    const baseline = observation?.textUnchangedFrom ?? observation?.changes?.baseline;
    const presented = browserModelResult(result, {
      ...options,
      fullObservation:
        options.fullObservation || Boolean(baseline && !this.delivered.has(baseline)),
    });
    if (
      observation &&
      "observation" in presented &&
      presented.observation &&
      !("contentOmitted" in presented.observation)
    ) {
      this.delivered.add(observation.id);
      if (observation.textUnchangedFrom) this.delivered.add(observation.textUnchangedFrom);
      while (this.delivered.size > 128)
        this.delivered.delete(this.delivered.values().next().value!);
    }
    return presented;
  }
}

/** A compact model view; the original result remains the evidence and programmatic API. */
export function browserModelResult(
  result: BrowserResult,
  options: BrowserPresentationOptions = {},
): ModelResult {
  const { timing: _timing, observation: original, ...rest } = result;
  if (!original) return rest;
  const { screenshot } = original;
  const image = screenshot
    ? {
        id: screenshot.id,
        mimeType: screenshot.mimeType,
        width: screenshot.width,
        height: screenshot.height,
        ...(screenshot.labels ? { labels: screenshot.labels } : {}),
      }
    : undefined;
  if (
    result.code &&
    result.status === "succeeded" &&
    !options.includeCodeObservation &&
    !original.dialog &&
    !image
  ) {
    return {
      ...rest,
      observation: {
        id: original.id,
        url: original.url,
        title: original.title,
        contentOmitted:
          "Code returned its selected output. Use browser_observe for fresh page text and targets, or browser_run includeObservation:true to include the final observation.",
      },
    };
  }
  // The snapshot text carries every ref inline, so the parsed element list stays evidence.
  const { elements: _elements, ...shown } = original;
  const observation: ModelObservation = { ...shown, screenshot: image };
  const { omitted } = observation;
  const unchanged =
    Boolean(observation.textUnchangedFrom) &&
    !observation.resyncRequired &&
    !options.fullObservation;
  const delta =
    Boolean(observation.changes) && !observation.resyncRequired && !options.fullObservation;
  if (unchanged || delta) delete observation.text;
  if (omitted?.pages === 0) delete observation.omitted;
  return { ...rest, observation };
}
