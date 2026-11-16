/**
 * The browser agent Quiet runs: `createBrowserAgent` drives a browser capability with the page
 * tools until it reports, checking each step a site might keep and its report against the pages.
 */
export {
  createBrowserAgent,
  languageModelChecks,
  DEFAULT_MAX_STEPS,
  type BrowserAgent,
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
export type { BrowserAgentEvent } from "./tools";
export { KEPT_SNAPSHOT, SCREENSHOTS_IN_CONTEXT, requestHistory } from "./history";
