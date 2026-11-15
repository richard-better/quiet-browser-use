/**
 * A browser helper's page tools, as Runtime drives them: the typed actions and the page as the
 * model reads it (`actions.ts`, `page.ts`), the session over the product's browser capability
 * (`capability-session.ts`), and the checks an action and a report go through (`page-checks.ts`,
 * with Jev's questions in `jev-checks.ts`). The Jev-driven fast loop the browser evaluations run
 * is `./evals/fast-loop`.
 */
export {
  SNAPSHOT_MARKER,
  SUPERSEDED,
  describeBrowserAction,
  keepsNothing,
  mayCommit,
  renderActResult,
  snapshotRef,
  squeeze,
} from "./page";
export {
  answerValues,
  jevPageChecks,
  modelPageChecks,
  type FinishVerdict,
  type PageChecks,
} from "./page-checks";
export { openCapabilitySession } from "./capability-session";
export { browserAction, type ActResult, type BrowserAction, type Snapshot } from "./actions";
