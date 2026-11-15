import { z } from "zod";

/*
 * The owner's T3 Code machines. A machine is the T3 environment a pairing reached, by the
 * `environmentId` it names itself with, not its address: the address and the owner's label are
 * attributes, so pairing the same environment again at a new address keeps the machine, and its
 * threads and sessions with it. Each machine is its own gateway connection, vault record,
 * placeholder and egress binding.
 */

/**
 * The connection a new pairing starts from, before Quiet knows which machine it reaches; its
 * sign-in becomes a machine once it completes. Completing names it too, finding the pairing by
 * the sign-in's state, so every callback returns to the same address.
 */
export const T3_CODE_CONNECTION_ID = "t3-code";

const MACHINE_PREFIX = `${T3_CODE_CONNECTION_ID}-`;

/** A machine's id, which is its connection's: minted when its first pairing started. */
export const t3MachineIdSchema = z.string().regex(/^t3-code-[a-z0-9]{1,32}$/u, "Unknown machine.");

/** Whether connection `id` is a T3 Code machine, or a pairing that may become one. */
export function isT3MachineId(id: string) {
  return id.startsWith(MACHINE_PREFIX) && t3MachineIdSchema.safeParse(id).success;
}

/**
 * The machine the single T3 Code connection before machines became, in personal-data's vault and
 * in Runtime's sessions and turns alike, which both migrate to it without asking each other.
 */
export const T3_FIRST_MACHINE_ID = `${MACHINE_PREFIX}1`;

/** The placeholder Runtime sends to machine `machine`'s MCP endpoint, which the egress proxy swaps. */
export function t3PlaceholderId(machine: string) {
  return `integration-oauth:${machine}`;
}

/** The label the owner gives a machine, or null to name it by its address. */
export const t3MachineLabelSchema = z.string().trim().min(1).max(64);
export const t3MachineLabelInputSchema = z
  .object({ label: t3MachineLabelSchema.nullable() })
  .strict();

/** The move the owner confirms: the held pairing they were shown, at the address shown. */
export const t3MachineMoveInputSchema = z
  .object({ pairing: t3MachineIdSchema, endpoint: z.string().max(2048) })
  .strict();

/** How the owner recognizes a machine: their label, else the host it was paired at. */
export function t3MachineName(machine: { id: string; label?: string; endpoint?: string }) {
  if (machine.label) return machine.label;
  return machine.endpoint ? new URL(machine.endpoint).host : machine.id;
}
