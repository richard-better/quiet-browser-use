import { z } from "zod";
import {
  browserPaymentCredentialSchema,
  browserTools,
  browserVariablesSchema,
} from "@quietlabs/browser-contract";

export const paymentFillRequestSchema = z.strictObject({
  sessionId: z.string(),
  tab: z.string().min(1).max(200),
  expectedOrigin: z.url(),
  credential: browserPaymentCredentialSchema,
});
export const variablesRequestSchema = z.strictObject({
  sessionId: z.string(),
  variables: browserVariablesSchema,
});
const loginFillRequestSchema = z.strictObject({
  sessionId: z.string(),
  name: z.literal("browser_fill_login"),
  input: browserTools.browser_fill_login.schema,
});

/** The trusted service's registration entry points, validated before host dispatch. */
export function registersBrowserCredential(
  operation: string,
  body: z.infer<ReturnType<typeof z.json>>,
) {
  if (operation === "fill-payment-credential") {
    paymentFillRequestSchema.parse(body);
    return true;
  }
  if (operation === "variables") {
    variablesRequestSchema.parse(body);
    return true;
  }
  if (
    operation === "tools" &&
    z.object({ name: z.literal("browser_fill_login") }).safeParse(body).success
  ) {
    loginFillRequestSchema.parse(body);
    return true;
  }
  return false;
}
