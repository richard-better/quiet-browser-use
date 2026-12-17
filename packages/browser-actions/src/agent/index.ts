/**
 * The browser agent Quiet runs, on pi's agent loop: `createBrowserAgent` drives a browser
 * capability with the page tools until it reports, checking each step a site might keep and its
 * report against the pages. `browserToolkit` is the same agent's tools, instructions and loop
 * hooks, for a host that runs them in a pi agent of its own beside its other tools.
 */
export {
  createBrowserAgent,
  modelChecks,
  type BrowserAgent,
  type BrowserAgentModel,
  type BrowserAgentOptions,
  type BrowserAgentResult,
  type BrowserAgentRun,
  type BrowserAgentStatus,
} from "./agent";
export {
  CONSEQUENTIAL,
  type Approved,
  type BrowserAgentAccess,
  type BrowserAgentTracer,
  type KeptStep,
  type PageOpen,
  type Report,
} from "./page-session";
export { ANSWER_FORMAT_RULE, REPORT_TOOL, systemPrompt } from "./prompt";
export {
  browserToolkit,
  DEFAULT_MAX_STEPS,
  type BrowserToolkit,
  type BrowserAgentVariable,
  type BrowserToolkitOptions,
} from "./toolkit";
export type { BrowserAgentEvent, PageToolDetails } from "./tools";
export {
  KEPT_SNAPSHOT,
  SCREENSHOTS_IN_CONTEXT,
  newestPageHistory,
  requestHistory,
} from "./history";
export { reactToFrames, realtimeDecision, realtimePage } from "./realtime";
