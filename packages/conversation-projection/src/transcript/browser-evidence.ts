import type { BrowserDetails } from "@quietlabs/contract/browser-evidence";
import type { NormalizedToolCall, QuietToolBlock } from "./types";

export type BrowserMilestone = NonNullable<BrowserDetails["milestone"]>;

/** The browser facts of a browser tool's result; another tool's result never carries them. */
function browserCallDetails(call: NormalizedToolCall): BrowserDetails | undefined {
  return /^(browser_|page_)/.test(call.name) ? call.browser : undefined;
}

/** The screenshot a browser step saved, from its result, if it saved one. */
export function browserMilestoneOf(call: NormalizedToolCall): BrowserMilestone | undefined {
  return call.completed ? browserCallDetails(call)?.milestone : undefined;
}

/**
 * The recording and network log a browser step saved. Unlike the screenshot, they matter most
 * when the step failed or was uncertain, so they are read whatever the outcome.
 */
export function browserEvidenceOf(call: NormalizedToolCall) {
  const details = browserCallDetails(call);
  return { recording: details?.recording, networkLog: details?.networkLog };
}

export function browserMilestones(blocks: QuietToolBlock[]) {
  const milestones: BrowserMilestone[] = [];
  for (const block of blocks) {
    const calls = block.kind === "activity" ? block.views.map((view) => view.call) : [block.call];
    for (const call of calls) {
      const milestone = browserMilestoneOf(call);
      if (milestone && !milestones.some((item) => item.artifactId === milestone.artifactId))
        milestones.push(milestone);
    }
  }
  return milestones;
}
