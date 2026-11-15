import { z } from "zod";

export const commandFailureSchema = z
  .object({
    kind: z.enum(["exit", "signal", "timeout", "cancelled", "unavailable"]),
    exitCode: z.number().int().nullable(),
    signal: z.string().max(32).nullable(),
  })
  .strict();
export type CommandFailureDetails = z.infer<typeof commandFailureSchema>;

export class CommandFailure extends Error {
  constructor(readonly details: CommandFailureDetails) {
    super(`Verification command failed: ${details.kind}`);
    this.name = "CommandFailure";
  }
}
