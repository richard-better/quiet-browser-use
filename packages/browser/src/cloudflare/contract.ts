import { z } from "zod";

/** What the private Browser Durable Object and its Container agree on. */
export const browserContainerPort = 8080;
/** Personal data as the Container sees it; only the Durable Object's interception answers. */
export const browserVaultOrigin = "http://vault.browser.quiet";
/** Account profiles are named by the browser service's account-session key. */
export const browserProfileSchema = z.string().regex(/^[a-f0-9]{64}$/u);
export const browserProfileListSchema = z.object({
  profiles: z.array(
    z.object({ name: browserProfileSchema, revision: z.number().int().nonnegative() }).strict(),
  ),
});
/** The largest compressed profile checkpoint the Durable Object reads, encrypts and keeps. */
export const browserProfileMaxBytes = 32_000_000;
export const browserContainerEnvironmentSchema = z
  .object({
    /** Per-boot bearer for the service and the Vault interception; not an owner credential. */
    QUIET_BROWSER_TOKEN: z.string().regex(/^[A-Za-z0-9_-]{43}$/u),
    QUIET_BROWSER_BOOT: z.string().regex(/^[1-9][0-9]*$/u),
    QUIET_BROWSER_CREDENTIALS: z.enum(["vault", "none"]),
  })
  .strict();
export type BrowserContainerEnvironment = z.infer<typeof browserContainerEnvironmentSchema>;
