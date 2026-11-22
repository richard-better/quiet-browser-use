/**
 * The failure-cause suite (`--suite=causes`): local sites, one for each mechanism by which the
 * agent failed live Online-Mind2Web tasks, each graded from what the site recorded and the
 * answer, without a model. A run takes seconds and about a cent, so a change aimed at one cause
 * is tried on it, with repetitions, before a live batch; the live suite then says whether the fix
 * carries over. Each fixture's header names the runs it was taken from and what happened in them.
 */
import { FIXTURE_AUTHORIZATION } from "../arms/quiet-agent";
import type { RunToGrade } from "../grade";
import { gradeCause, type Effect, type SiteRequest } from "./fixture";
import { animatedBoard } from "./animated-board";
import { cart } from "./cart";
import { cityCombobox } from "./city-combobox";
import { memeEditor } from "./meme-editor";
import { slowResults } from "./slow-results";
import { stickyFilters } from "./sticky-filters";
import { templateLibrary } from "./template-library";

export type Cause = {
  name: string;
  /** The run's time limit. */
  maxSeconds: number;
  /**
   * How the agent works: `public`, as on the live suite, where a step the site would keep is
   * refused; `owner`, where the site's own origin is authorized for them.
   */
  access: "public" | "owner";
  start(): Promise<{
    site: { origin: string; requests: SiteRequest[]; close(): Promise<void> };
    /** The task, less where to start and how to answer. */
    prompt: string;
    /** The answer the task asks for, or none when only the site's record counts. */
    expected: string | undefined;
    /** What the site recorded, read once the run is over. */
    effect(): Effect;
  }>;
};

export const CAUSES = [
  slowResults,
  memeEditor,
  cart,
  animatedBoard,
  stickyFilters,
  cityCombobox,
  templateLibrary,
] as const satisfies readonly Cause[];

export const CAUSE_NAMES = CAUSES.map((cause) => cause.name);

export function causeNamed(name: string) {
  const cause = CAUSES.find((candidate) => candidate.name === name);
  if (!cause) throw new Error(`No failure-cause fixture is named ${name}.`);
  return cause;
}

/** What the agent is told: the task, where to start, its authorization, and the answer's form. */
export function causeText(cause: Cause, prompt: string, origin: string) {
  return [
    prompt,
    `Start at ${origin}.${cause.access === "owner" ? ` ${FIXTURE_AUTHORIZATION}` : ""}`,
    "Return only the requested JSON, with no Markdown.",
  ].join("\n");
}

export async function startCause(name: string) {
  const cause = causeNamed(name);
  const started = await cause.start();
  return {
    text: causeText(cause, started.prompt, started.site.origin),
    grade: (run: RunToGrade) =>
      gradeCause(run, {
        expected: started.expected,
        effect: started.effect(),
        maxSeconds: cause.maxSeconds,
      }),
    /** The site's record, kept in the run's record. */
    fixture: () => ({
      expected: started.expected ?? "",
      effects: [JSON.stringify(started.effect())],
      requests: started.site.requests.map(
        (request) =>
          `${request.method} ${request.path}${Object.keys(request.body).length ? ` ${JSON.stringify(request.body)}` : ""}`,
      ),
    }),
    close: () => started.site.close(),
  };
}
