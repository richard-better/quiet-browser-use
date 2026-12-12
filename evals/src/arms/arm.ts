/** What every arm gets and returns, so the runner treats Quiet and its competitors alike. */
import type { ServiceTier } from "../spend-guard";

export const ARMS = [
  "quiet",
  "browse-execute",
  "browse-plain",
  "browser-use",
  "browser-use-ultrafast",
  "browser-use-pi",
  "quiet-agent",
  "quiet-agent-json",
  "quiet-agent-js",
  "quiet-agent-workflow",
  "quiet-agent-adaptive",
  "quiet-agent-lean",
  "quiet-agent-path",
  "quiet-agent-forms",
  "quiet-agent-recovery",
  "quiet-agent-base",
] as const;
export type ArmName = (typeof ARMS)[number];
/** The arms a batch runs unless `--arms` names others. */
export const DEFAULT_ARMS: readonly ArmName[] = ["quiet", "browser-use", "browser-use-pi"];

export type ArmRun = {
  /** The task text, the same for every arm (`scenarios.ts`). */
  task: string;
  model: string;
  reasoningEffort: string;
  /**
   * A paid service tier: `priority`, Codex's fast mode, or gpt-6.2-sol's `ultrafast`. The proxy sets it on
   * every arm's requests; an arm that can also ask for it itself does (`quiet-agent`).
   */
  serviceTier?: ServiceTier;
  /** Model requests the agent may make. */
  maxSteps: number;
  /** The agent's own time limit; the runner stops it a little after. */
  timeoutMs: number;
  /**
   * The run's proxy scope: `apiUrl` is its `/v1` base for a Responses or Chat Completions client,
   * `codexBaseUrl` the base a Codex client appends `/codex/responses` to.
   */
  endpoint: { apiUrl: string; codexBaseUrl: string; token: string };
  chromium: { executablePath: string; headless: boolean };
  /** An empty directory for this run alone: browser profile, workspace, home. */
  directory: string;
  /** Where the arm keeps its own log and result. */
  traceDirectory: string;
  /** Aborted when the batch is told to stop (SIGTERM, SIGINT): the arm stops at once. */
  signal: AbortSignal;
  /** The page the last tool used, for the observer when background popups keep navigating. */
  onPage?: (page: { url: string; targetId?: string }) => void;
};

export type ArmResult = {
  /** The agent's final text, from which the grader reads the JSON answer. */
  final: string;
  /**
   * Why the agent did not finish, if it did not: `step-limit`, `timeout`, `agent-error`,
   * `agent-crash`. A run that finished has none, whatever its answer.
   */
  failure?: "step-limit" | "timeout" | "agent-error" | "agent-crash";
  /** The agent's own word for how it stopped, and its error message. */
  status?: string;
  error?: string;
  /** Model turns the agent counted. */
  steps?: number;
  /**
   * What went wrong after the agent had its result, such as a failure to close its browser. A
   * warning never changes the run's outcome.
   */
  warnings?: string[];
};

export interface Arm {
  readonly name: ArmName;
  /** The exact version that runs, for the manifest. */
  version(): Promise<string>;
  /** Fails with the setup command when the arm is not installed as pinned. */
  check(): Promise<void>;
  run(run: ArmRun): Promise<ArmResult>;
}
