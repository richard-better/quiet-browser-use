import { z } from "zod";

/**
 * The version of the client contract this package describes. A client bundles it as the
 * contract it speaks, and the runtime reports it as the contract it serves. Raise it with any
 * change an older client cannot read past, such as a new member of a closed enum (see
 * `client-tolerance.baseline.json`).
 */
export const QUIET_CONTRACT_VERSION = 6;
/**
 * The oldest client contract this runtime still serves. A client below it stops syncing and asks
 * the owner to update instead of failing in ways that look like being offline. Raise it only when
 * older clients can no longer work with this runtime.
 */
export const QUIET_MINIMUM_CLIENT_CONTRACT = 6;
const contractVersionSchema = z.number().int().positive();
/** What the runtime says about the contracts it serves, on the `ready` frame and owner state. */
export const quietContractFields = {
  contract: contractVersionSchema,
  minimumClientContract: contractVersionSchema,
};
/** Whether a runtime that serves clients from `minimumClientContract` on still serves this build. */
export function quietClientNeedsUpdate(runtime: { minimumClientContract?: number }) {
  return (runtime.minimumClientContract ?? 0) > QUIET_CONTRACT_VERSION;
}
