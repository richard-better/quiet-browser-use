import {
  AgentDoc,
  CompactionTask,
  GenerationTask,
  InboxDoc,
  LiveDoc,
  ProviderDoc,
  ToolTask,
  UsageDoc,
} from "@earendil-works/pi-durable";

/** The versions a Runtime records with a conversation, and reads back before admitting work. */
export interface DurableVersionManifest {
  readonly protocolVersion: number;
  readonly journalSchemaVersion: number;
  readonly commandSchemaVersion: number;
  readonly piDurableVersion: string;
  readonly taskVersions: Readonly<Record<string, number>>;
  readonly documentVersions: Readonly<Record<string, number>>;
}

/**
 * Released command versions before selected-input abort semantics, with the versions Pi Durable
 * 1.2.0 to 1.3.0 recorded for its own tasks and documents.
 */
const PRE_SCOPED_STOP_VERSIONS = {
  protocolVersion: 1,
  journalSchemaVersion: 1,
  commandSchemaVersion: 2,
  piDurableVersion: "1.2.0",
  taskVersions: {
    "pi.generation": 1,
    "pi.tool": 2,
    "pi.compaction": 1,
    "quiet.goal-kickoff": 1,
    "quiet.browser-step": 1,
    "quiet.child-coordinator": 1,
    "quiet.notification": 1,
    "quiet.canary-notification": 1,
    "quiet.idea-proposal": 1,
    "quiet.specialized-kickoff": 1,
    "quiet.workspace-settlement": 1,
    "quiet.connection-delivery": 1,
    "quiet.generation-notification": 1,
    "quiet.mail-investigation": 1,
  },
  documentVersions: {
    "pi.agent": 1,
    "pi.inbox": 1,
    "pi.live": 1,
    "pi.provider": 1,
    "pi.usage": 1,
    "quiet.conversation-admission": 2,
    "quiet.owner-command-index": 1,
    "quiet.approvalWait": 1,
    "quiet.execution-lifecycle": 1,
    "quiet.tool-policy-evidence": 2,
    "quiet.owner-background": 1,
    "quiet.owner-task": 1,
    "quiet.memory-review-notices": 1,
    "quiet.input-attachments": 1,
    "quiet.conversation-metadata": 1,
    "quiet.conversation-fork": 1,
    "quiet.asks": 1,
    "quiet.approval-decision": 1,
    "quiet.browser-steps": 1,
    "quiet.browser-binding": 1,
    "quiet.browser-handoff": 1,
    "quiet.browser-releases": 1,
    "quiet.child-assignment": 1,
    "quiet.children": 1,
    "quiet.child-state": 1,
    "quiet.child-coordinator": 1,
    "quiet.child-start": 1,
    "quiet.product-scope": 1,
    "quiet.product-actions": 1,
    "quiet.goal": 1,
    "quiet.feedback": 1,
    "quiet.attention": 1,
    "quiet.native-occurrences": 1,
    "quiet.occurrence-execution": 1,
    "quiet.execution-budget": 1,
    "quiet.product-work": 1,
    "quiet.notifications": 1,
    "quiet.activity": 1,
    "quiet.canary-notifications": 1,
    "quiet.idea-proposals": 1,
    "quiet.specialized-work": 1,
    "quiet.memory-review-cursor": 1,
    "quiet.workspace-settlements": 1,
    "quiet.connection-offers": 1,
    "quiet.reviewer-skills": 1,
    "quiet.reactions": 1,
    "quiet.reaction-input": 1,
    "quiet.mail-investigations": 1,
    "quiet.mail-checkpoint": 1,
    "quiet.generation-notifications": 1,
  },
} as const satisfies DurableVersionManifest;

/** Older executables must refuse journals containing selected-input abort commands. */
const PRE_GOAL_RENEWAL_VERSIONS = {
  ...PRE_SCOPED_STOP_VERSIONS,
  commandSchemaVersion: 3,
} as const satisfies DurableVersionManifest;

/** Goal kickoff v2 commits its authenticated admission receipt atomically with the input. */
const PRE_COMMAND_REFUSAL_VERSIONS = {
  ...PRE_GOAL_RENEWAL_VERSIONS,
  taskVersions: { ...PRE_GOAL_RENEWAL_VERSIONS.taskVersions, "quiet.goal-kickoff": 2 },
} as const satisfies DurableVersionManifest;

/** Terminal command refusals cannot be replayed as pending effects by older executables. */
const PRE_PI_1_5_VERSIONS = {
  ...PRE_COMMAND_REFUSAL_VERSIONS,
  commandSchemaVersion: 4,
} as const satisfies DurableVersionManifest;

/**
 * The versions this Runtime records. Pi Durable 1.5 writes newer `pi.generation`, `pi.tool` and
 * `pi.live` records, which older Runtimes cannot read.
 */
export const DURABLE_VERSION_BASELINE = {
  ...PRE_PI_1_5_VERSIONS,
  piDurableVersion: "1.5.2",
  taskVersions: {
    ...PRE_PI_1_5_VERSIONS.taskVersions,
    [GenerationTask.definition.name]: GenerationTask.definition.version,
    [ToolTask.definition.name]: ToolTask.definition.version,
    [CompactionTask.definition.name]: CompactionTask.definition.version,
  },
  documentVersions: {
    ...PRE_PI_1_5_VERSIONS.documentVersions,
    [AgentDoc.definition.kind]: AgentDoc.definition.version,
    [InboxDoc.definition.kind]: InboxDoc.definition.version,
    [LiveDoc.definition.kind]: LiveDoc.definition.version,
    [ProviderDoc.definition.kind]: ProviderDoc.definition.version,
    [UsageDoc.definition.kind]: UsageDoc.definition.version,
    // Home's documents and the thread facts it reads: an older Runtime refuses a journal that
    // holds them.
    "quiet.home": 1,
    "quiet.home-handoffs": 1,
    "quiet.thread-handoffs": 1,
    "quiet.thread-runs": 1,
    "quiet.thread-state": 1,
  },
} as const satisfies DurableVersionManifest;

/**
 * Versions older Runtimes recorded whose data this one still reads: Pi Durable migrates older
 * `pi.generation`, `pi.tool` and `pi.live` records when it loads them, back to the version 1
 * `pi.tool` tasks of 1.0.2.
 */
export const DURABLE_READABLE_VERSIONS: readonly DurableVersionManifest[] = [
  PRE_PI_1_5_VERSIONS,
  PRE_COMMAND_REFUSAL_VERSIONS,
  PRE_GOAL_RENEWAL_VERSIONS,
  PRE_SCOPED_STOP_VERSIONS,
  {
    ...PRE_SCOPED_STOP_VERSIONS,
    piDurableVersion: "1.0.2",
    taskVersions: { ...PRE_SCOPED_STOP_VERSIONS.taskVersions, [ToolTask.definition.name]: 1 },
  },
];
