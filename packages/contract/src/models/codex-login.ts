import { z } from "zod";

export const codexAuthOperationSchema = z.object({
  errorMessage: z.string().nullable(),
  expiresAt: z.iso.datetime(),
  id: z.uuid(),
  status: z.enum(["cancelled", "connected", "expired", "failed", "waiting_for_user"]),
  userCode: z.string(),
  verificationUrl: z.url(),
});
