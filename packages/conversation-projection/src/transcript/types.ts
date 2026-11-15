import type { BrowserDetails } from "@quietlabs/contract/browser-evidence";
import type { UserMessagePresentation } from "../messages/presentation";
import type { ChatMessage, JsonValue } from "../messages/messages";

export type ToolActivityOverride = NonNullable<ChatMessage["tool_calls"]> | null;
export type NormalizedToolCall = {
  id?: string;
  name: string;
  args?: Record<string, JsonValue>;
  preview?: string;
  duration?: number;
  /** A browser tool's envelope from its result details; the text preview never carries it. */
  browser?: BrowserDetails;
  failed: boolean;
  completed: boolean;
};

export type ToolResultDisplay = { text: string; monospaced: boolean };
export type ToolSearchHit = { snippet?: string; title?: string; url?: string };
export type QuietToolView = {
  args: Array<{ key: string; value: string }>;
  call: NormalizedToolCall;
  result?: ToolResultDisplay;
  searchHits: ToolSearchHit[];
  status: "error" | "pending" | "success";
  statusDetail: string;
  title: string;
};
export type QuietToolBlock =
  | { kind: "activity"; summary: string; views: QuietToolView[] }
  | { call: NormalizedToolCall; kind: "ask" }
  | { call: NormalizedToolCall; display?: FileEditDisplay; kind: "file_edit" }
  | { call: NormalizedToolCall; kind: "image"; path?: string };
export type QuietTranscriptEntry = {
  changedFiles: ChangedFile[];
  generatedImagePaths: string[];
  message: ChatMessage;
  rawIndex: number;
  replyToAgent?: string;
  tools: QuietToolBlock[];
  userPresentation?: UserMessagePresentation;
  visibleIndex: number;
};
export type QuietTranscriptProjection = {
  entries: QuietTranscriptEntry[];
  plan: TranscriptPlanStep[];
};
export type FileEditDisplay = {
  added: number;
  diff: string;
  path: string;
  removed: number;
};
export type ChangedFile = {
  added: number;
  name: string;
  path: string;
  removed: number;
};
export type ToolRenderKind = "activity" | "ask" | "file_edit" | "image" | "silent";
export type TranscriptPlanStep = {
  content: string;
  id: string;
  status: "cancelled" | "completed" | "in_progress" | "pending";
};
