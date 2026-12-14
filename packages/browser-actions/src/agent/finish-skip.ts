import type { BrowserAction } from "../actions";
import { answerValues } from "../page-checks";

/** Roles whose click only follows a link; any other click may have set a filter, sort or choice. */
const NAVIGATING_CLICK = "link";
/** The only field a helper types into without setting a filter or choice. */
const SEARCH_FIELD = "searchbox";

/** Whether a step may have set state the finish check exists to verify: a filter, sort or choice. */
export function appliesState(action: BrowserAction, role: string | undefined) {
  switch (action.type) {
    case "click":
      return role !== NAVIGATING_CLICK;
    case "type":
      return role !== SEARCH_FIELD;
    case "select":
    case "check":
    case "press":
    case "click_at":
    case "drag":
      return true;
    default:
      return false;
  }
}

/** Words that make a task depend on the page being filtered, sorted or narrowed to a choice. */
const SELECTING_TASK =
  /\b(?:cheap(?:est|er)?|lowest|highest|best|worst|top|bottom|first|last|sort(?:ed)?|filter(?:ed)?|rank(?:ed)?|under|over|below|above|between|within|before|after|at (?:least|most)|up to|no more than|no less than|only|rated|newest|oldest|latest|earliest|largest|smallest|biggest|most|least|fewest|nearest|closest|free|available|in stock|compare|which)\b/iu;

const URL_VALUE = /https?:\/\/[^\s)\]>"'`]+/giu;
const TIME_OR_DATE = /\b\d{1,2}:\d{2}(?::\d{2})?\b|\b\d{4}-\d{2}-\d{2}\b/gu;

/** Every concrete value the answer states: what `answerValues` picks, plus URLs, times and dates. */
function concreteValues(answer: string) {
  const extra = [...answer.matchAll(URL_VALUE), ...answer.matchAll(TIME_OR_DATE)].map((match) =>
    match[0].replace(/[.,;:]+$/u, ""),
  );
  // A sentence's first word is capitalized, so "The Gatwick Express" is the name "Gatwick Express".
  const values = answerValues(answer).map((value) =>
    value.replace(/^(?:the|a|an|this|that|these|those|its?|our|your)\s+/iu, ""),
  );
  return [...new Set([...values, ...extra])].filter((value) => value.length >= 2);
}

type FinishSkip = {
  task: string;
  answer: string;
  /** How many evidence lines the report gave. */
  reported: number;
  /** The quotes of those lines that a page this run read really shows. */
  verified: string[];
  /** The squeezed text of the part of the current page the helper last read. */
  pageText: string;
  /** Whether any step may have set a filter, sort or choice. */
  applied: boolean;
  /** Finish checks already run for this helper; the retry path is never skipped. */
  checksRun: number;
};

type FinishSkipDecision = { skip: true } | { skip: false; reason: string };

/**
 * Whether the finish check can be left out because the code establishes what it verifies: the run
 * only navigated, read and searched, the task names nothing to filter or sort by, the report quotes
 * evidence and every quoted line was found on a page the run read, and every concrete value in the
 * answer appears in that evidence or on the current page. Anything else runs the check.
 */
export function skipFinishCheck(input: FinishSkip): FinishSkipDecision {
  if (input.checksRun > 0) return { skip: false, reason: "retry" };
  if (input.applied) return { skip: false, reason: "state-applied" };
  if (SELECTING_TASK.test(input.task)) return { skip: false, reason: "task-selects" };
  if (!input.reported) return { skip: false, reason: "no-evidence" };
  if (input.verified.length < input.reported) return { skip: false, reason: "evidence-dropped" };
  const values = concreteValues(input.answer);
  if (!values.length) return { skip: false, reason: "no-values" };
  const shown = `${input.verified.join("\n")}\n${input.pageText}`.toLowerCase();
  if (!values.every((value) => shown.includes(value.toLowerCase())))
    return { skip: false, reason: "unsupported-value" };
  return { skip: true };
}
