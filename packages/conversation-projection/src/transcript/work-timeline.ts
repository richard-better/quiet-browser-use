import type { QuietTranscriptEntry } from "./types";

export function formatWorkDuration(milliseconds: number) {
  const seconds = Math.max(0, Math.floor(milliseconds / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  return minutes < 60
    ? `${minutes}m ${seconds % 60}s`
    : `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

/** A clock time in the device's preferred 12 or 24 hour format. */
export function formatClockTime(timestamp: number) {
  return new Date(timestamp).toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
  });
}

/** When an entry was written, in milliseconds. */
export function entryTimestamp(entry: QuietTranscriptEntry | undefined) {
  const value = entry?.message.timestamp ?? entry?.message._ts;
  if (!value) return value;
  if (!Number.isFinite(value)) return undefined;
  return value < 10_000_000_000 ? value * 1000 : value;
}
