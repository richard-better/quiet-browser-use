import { z } from "zod";

export const browserIdentitySchema = z.enum(["agent", "owner", "temporary"]);
export type BrowserIdentity = z.infer<typeof browserIdentitySchema>;
export type BrowserAccountScope = { origin: string; account?: string };
