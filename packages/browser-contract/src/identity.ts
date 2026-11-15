import { z } from "zod";

export const browserIdentitySchema = z.enum(["agent", "owner", "temporary"]);
export type BrowserIdentity = z.infer<typeof browserIdentitySchema>;
export type BrowserAccountScope = { origin: string; account?: string };

/** The identities the browser service admits every run with: a disposable browser and the agent's own profiles. */
export const browserRunIdentities: readonly BrowserIdentity[] = ["temporary", "agent"];

/**
 * The browser service's reply to admitting a run or looking one up: the run's id and the
 * identities it may open pages as, so a client offers the model only those.
 */
export const browserRunAdmittedSchema = z.object({
  id: z.uuid(),
  identities: z.array(browserIdentitySchema).min(1),
});
