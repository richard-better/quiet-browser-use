import { z } from "zod";

/** Trusted internal payment handoff; never part of model-facing browser inputs/results. */
export const browserPaymentCredentialSchema = z
  .object({
    type: z.literal("card"),
    number: z.string().regex(/^\d{12,19}$/),
    cvc: z.string().regex(/^\d{3,4}$/),
    exp_month: z.number().int().min(1).max(12),
    exp_year: z.number().int().min(2000).max(9999),
    billing_address: z
      .object({
        name: z.string().max(200).optional(),
        postal_code: z.string().max(40).optional(),
        country: z.string().max(2).optional(),
      })
      .strict()
      .optional(),
  })
  .strict();
export type BrowserPaymentCredential = z.infer<typeof browserPaymentCredentialSchema>;
