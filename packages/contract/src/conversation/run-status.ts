import { z } from "zod";

/** Where a run is in its life. The first four are still going; the last three are final. */
export const quietRunStatusSchema = z.enum([
  "queued",
  "running",
  "waiting-approval",
  "waiting-input",
  "completed",
  "failed",
  "cancelled",
]);
export type QuietRunStatus = z.infer<typeof quietRunStatusSchema>;
