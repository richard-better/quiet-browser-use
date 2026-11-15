import { z } from "zod";

export const credentialIdSchema = z
  .string()
  .trim()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9][A-Za-z0-9_-]*$/u);
export const credentialRevisionSchema = z
  .string()
  .trim()
  .min(1)
  .max(256)
  .regex(/^[A-Za-z0-9][A-Za-z0-9_.-]*$/u);
/**
 * How a sign-in with a saved login is approved. Agents can always see that a login exists.
 * `ask` always prompts the owner, `review` leaves it to the approval reviewer, and `always` fills
 * on the login's own sites with no reviewer.
 */
export const loginAccessSchema = z.enum(["ask", "review", "always"]);
export type LoginAccess = z.infer<typeof loginAccessSchema>;
export const loginUriSchema = z.object({ uri: z.url().max(2_048) }).strict();
export const loginSummarySchema = z
  .object({
    access: loginAccessSchema,
    id: credentialIdSchema,
    name: z.string().trim().min(1).max(200),
    primaryUri: z.url().max(2_048).nullable(),
    revision: credentialRevisionSchema,
    updatedAt: z.iso.datetime(),
    username: z.string().max(500),
  })
  .strict();
export const loginDetailSchema = loginSummarySchema
  .extend({ uris: z.array(loginUriSchema).min(1).max(20) })
  .strict();
export const createLoginSchema = z
  .object({
    access: loginAccessSchema.optional(),
    name: z.string().trim().min(1).max(200),
    password: z.string().min(1).max(4_096),
    uris: z.array(loginUriSchema).min(1).max(20),
    username: z.string().max(500),
  })
  .strict();
export const updateLoginSchema = z
  .object({
    access: loginAccessSchema.optional(),
    credentialId: credentialIdSchema,
    name: z.string().trim().min(1).max(200).optional(),
    password: z.string().min(1).max(4_096).optional(),
    revision: credentialRevisionSchema,
    uris: z.array(loginUriSchema).min(1).max(20).optional(),
    username: z.string().max(500).optional(),
  })
  .strict()
  .refine(
    ({ access, name, password, uris, username }) =>
      access !== undefined ||
      name !== undefined ||
      password !== undefined ||
      uris !== undefined ||
      username !== undefined,
    { message: "At least one login field must change." },
  );
/** What `POST /v1/owner/logins/:id/trash` returns: the login is in the trash and can be restored. */
export const loginTrashResultSchema = z.strictObject({
  id: credentialIdSchema,
  restoreEligible: z.literal(true),
  trashedAt: z.iso.datetime(),
});
