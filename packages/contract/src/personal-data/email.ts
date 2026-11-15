import { z } from "zod";
import { googleOAuthAppSchemeSchema } from "./calendar";
import { emailDisplayNameSchema, emailMailboxSchema } from "./email-mailbox";

export const emailProviderSchema = z.enum(["fastmail", "gmail"]);
const loginEmailSchema = z
  .email()
  .max(254)
  .transform((value) => value.toLowerCase());
const credentialSchema = z
  .string()
  .min(1)
  .max(4096)
  .regex(/^[^\r\n\0]+$/u);
export const emailFastmailTokenInputSchema = z.strictObject({ apiToken: credentialSchema });
export const emailSendingIdentitySchema = z
  .string()
  .max(254)
  .refine(
    (value) =>
      z.email().safeParse(value).success ||
      (value.startsWith("*@") && z.email().safeParse(`identity${value.slice(1)}`).success),
    "Expected an email address or wildcard identity such as *@example.com.",
  );
export const emailConnectInputSchema = z.discriminatedUnion("provider", [
  z.strictObject({
    provider: z.literal("fastmail"),
    email: loginEmailSchema,
    apiToken: credentialSchema,
  }),
  z.strictObject({
    provider: z.literal("gmail"),
    email: loginEmailSchema,
    sendingIdentities: z.array(z.email().max(254)).max(20).optional(),
    appPassword: credentialSchema.max(256),
  }),
]);

/** The display names one sending identity has; mail from it carries `name ?? providerName`. */
export const emailSenderNameSchema = z.object({
  /** The identity as `sendingIdentities` lists it, a wildcard such as `*@example.com` included. */
  identity: emailSendingIdentitySchema,
  /** The name the owner set in Quiet; it wins over the provider's. */
  name: emailDisplayNameSchema.optional(),
  /** The name the provider reports: Gmail's send-as display name or the JMAP identity's name. */
  providerName: emailDisplayNameSchema.optional(),
});
export type EmailSenderName = z.infer<typeof emailSenderNameSchema>;

export const emailAccountSchema = z.object({
  id: z.uuid(),
  provider: emailProviderSchema,
  email: z.email(),
  role: z.literal("user"),
  /** How Quiet reaches the mailbox; `gmail-api` is Gmail's REST API after a Google sign-in. */
  connection: z.enum(["imap", "jmap", "gmail-api"]).optional(),
  sendingIdentities: z.array(emailSendingIdentitySchema).max(1000).optional(),
  /** Display names for listed sending identities; one without an entry sends its bare address. */
  senderNames: z.array(emailSenderNameSchema).max(1000).optional(),
  status: z.enum(["syncing", "ready", "error"]),
  lastSyncedAt: z.number().nonnegative().nullable(),
  messageCount: z.number().int().nonnegative(),
  error: z.string().max(500).nullable(),
});

export const emailAccountsSchema = z.object({
  available: z.boolean(),
  accounts: z.array(emailAccountSchema),
  /** How this install connects Gmail; an app password when absent. */
  gmailConnect: z.enum(["app-password", "google-sign-in"]).optional(),
});
/**
 * `surface: "app"` sends Google back through the Web origin's relay page into `appScheme`, which
 * the iPhone app and Quiet Desktop watch for; the default completes in the browser tab.
 */
export const emailGmailOAuthStartInputSchema = z
  .strictObject({
    surface: z.enum(["web", "app"]).optional(),
    appScheme: googleOAuthAppSchemeSchema.optional(),
  })
  .refine((value) => (value.surface === "app") === (value.appScheme !== undefined), {
    message: "appScheme is required for the app surface and must be omitted otherwise.",
  });
export const emailGmailOAuthStartSchema = z.strictObject({ authorizationUrl: z.url() });
export const emailGmailOAuthCompleteInputSchema = z.strictObject({
  callbackUrl: z.url().max(8192),
});

export type EmailGmailOAuthStartInput = z.infer<typeof emailGmailOAuthStartInputSchema>;
export type EmailAccount = z.infer<typeof emailAccountSchema>;
export type EmailConnectInput = z.input<typeof emailConnectInputSchema>;
export type EmailAccounts = z.infer<typeof emailAccountsSchema>;

const emailHeaderSchema = z
  .string()
  .max(998)
  .regex(/^[^\r\n\0]*$/u);
export const emailSendingIdentitiesInputSchema = z.strictObject({
  sendingIdentities: z.array(z.email().max(254)).max(20),
});
/**
 * The owner's sender names for an account, replacing the ones set before: an identity left out
 * sends the provider's name again, or its bare address when the provider reports none.
 */
export const emailSenderNamesInputSchema = z.strictObject({
  senderNames: z
    .array(z.strictObject({ identity: emailSendingIdentitySchema, name: emailDisplayNameSchema }))
    .max(1000)
    .refine(
      (names) => new Set(names.map(({ identity }) => identity.toLowerCase())).size === names.length,
      "Give each sending address at most one name.",
    ),
});
export type EmailSenderNamesInput = z.infer<typeof emailSenderNamesInputSchema>;

/**
 * The display name mail from `from` carries: the name of the identity that is `from` itself,
 * else of the first wildcard identity that covers it, in the account's order; the owner's name
 * before the provider's. Undefined when it has none, so the From header is the bare address.
 */
export function emailSenderName(
  account: Pick<EmailAccount, "sendingIdentities" | "senderNames">,
  from: string,
): string | undefined {
  const address = from.toLowerCase();
  const domain = address.slice(address.lastIndexOf("@") + 1);
  const identities = account.sendingIdentities ?? [];
  const identity =
    identities.find((candidate) => candidate.toLowerCase() === address) ??
    identities.find(
      (candidate) => candidate.startsWith("*@") && candidate.slice(2).toLowerCase() === domain,
    );
  if (identity === undefined) return undefined;
  const entry = account.senderNames?.find(
    (candidate) => candidate.identity.toLowerCase() === identity.toLowerCase(),
  );
  return entry?.name ?? entry?.providerName;
}
/** Outgoing attachments stay inside Gmail's 35 MB SMTP message limit once base64-encoded. */
export const EMAIL_ATTACHMENT_MAX_COUNT = 10;
export const EMAIL_ATTACHMENT_MAX_TOTAL_BYTES = 20 * 1024 * 1024;
/** The largest request body a send or draft may need: base64 attachments plus text and headers. */
export const EMAIL_WRITE_MAX_REQUEST_BYTES =
  Math.ceil(EMAIL_ATTACHMENT_MAX_TOTAL_BYTES / 3) * 4 + 1024 * 1024;
function decodedBase64Bytes(value: string) {
  let padding = 0;
  if (value.endsWith("==")) padding = 2;
  else if (value.endsWith("=")) padding = 1;
  return (value.length / 4) * 3 - padding;
}
/** A bare media type such as image/heic, without parameters that could smuggle header text. */
export const emailAttachmentMediaTypeSchema = z
  .string()
  .max(255)
  .regex(/^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/iu);
export const emailAttachmentInputSchema = z.strictObject({
  filename: z
    .string()
    .min(1)
    .max(255)
    .regex(/^[^\r\n\0/\\]+$/u),
  mediaType: emailAttachmentMediaTypeSchema,
  /** The file's bytes, base64-encoded. */
  content: z.base64(),
});
export const emailAttachmentsInputSchema = z
  .array(emailAttachmentInputSchema)
  .max(EMAIL_ATTACHMENT_MAX_COUNT)
  .refine(
    (attachments) =>
      attachments.reduce((total, item) => total + decodedBase64Bytes(item.content), 0) <=
      EMAIL_ATTACHMENT_MAX_TOTAL_BYTES,
    `Attachments may total at most ${EMAIL_ATTACHMENT_MAX_TOTAL_BYTES / 1024 / 1024} MiB.`,
  );
export type EmailAttachmentInput = z.infer<typeof emailAttachmentInputSchema>;
/** Recipients as mail headers write them: a bare address, or one with a display name. */
const emailAddressListSchema = z.array(emailMailboxSchema).max(50);
const emailMessageFields = {
  accountId: z.uuid(),
  idempotencyKey: z.uuid(),
  from: z.email().max(254),
  to: emailAddressListSchema,
  cc: emailAddressListSchema.optional(),
  bcc: emailAddressListSchema.optional(),
  subject: emailHeaderSchema,
  body: z.string().max(100_000),
  replyToMessageId: z
    .string()
    .min(1)
    .max(998)
    .regex(/^[^\r\n\0<>]+$/u)
    .optional(),
  attachments: emailAttachmentsInputSchema.optional(),
};
const recipientCount = (input: { to?: string[]; cc?: string[]; bcc?: string[] }) =>
  (input.to?.length ?? 0) + (input.cc?.length ?? 0) + (input.bcc?.length ?? 0);
export const emailSendInputSchema = z
  .strictObject({
    ...emailMessageFields,
    to: emailMessageFields.to.min(1),
    body: emailMessageFields.body.min(1),
  })
  .refine((input) => recipientCount(input) <= 50, "At most 50 recipients are allowed.");
/** A draft may still lack recipients or text; the owner finishes it in their mail app. */
export const emailDraftInputSchema = z
  .strictObject({ ...emailMessageFields, to: emailMessageFields.to.optional() })
  .refine((input) => recipientCount(input) <= 50, "At most 50 recipients are allowed.");
export const emailDraftResultSchema = z.object({
  status: z.literal("saved"),
  messageId: z.string(),
  /** The provider's name for the drafts folder the message was saved in. */
  mailbox: z.string(),
  attachments: z.number().int().nonnegative(),
});
export type EmailDraftInput = z.infer<typeof emailDraftInputSchema>;
export type EmailDraftResult = z.infer<typeof emailDraftResultSchema>;
export const emailSendResultSchema = z.object({
  status: z.enum(["sent", "partial", "unknown", "rejected"]),
  messageId: z.string(),
  accepted: z.array(z.email()),
  rejected: z.array(z.email()),
  sentCopy: z.enum(["saved", "failed", "unknown"]),
});
export type EmailSendInput = z.infer<typeof emailSendInputSchema>;
export type EmailSendResult = z.infer<typeof emailSendResultSchema>;

/** A downloaded message's id as search and read return it: its Message-ID without brackets. */
export const emailMessageIdSchema = z
  .string()
  .min(1)
  .max(998)
  .regex(/^[^\r\n\0<>]+$/u);
/**
 * A label or folder name, with `/` between levels. A leading backslash would name an IMAP system
 * flag such as \Inbox or \Starred; archive and trash cover the inbox and Trash instead.
 */
export const emailLabelSchema = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .regex(/^[^\r\n\0\\*%"]+$/u)
  .refine((value) => value.split("/").every((part) => part.trim()), "Empty label level.")
  .refine((value) => value.toLowerCase() !== "inbox", "Use archive to take mail out of the inbox.");
/**
 * Mailbox housekeeping on the provider. Archive takes a message out of the inbox; trash moves it
 * to the provider's Trash and never deletes it permanently; a label is a Gmail label or, on
 * other providers, the folder of that name.
 */
export const emailMailboxChangeSchema = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("archive") }),
  z.strictObject({ action: z.literal("trash") }),
  z.strictObject({ action: z.literal("add_label"), label: emailLabelSchema }),
  z.strictObject({ action: z.literal("remove_label"), label: emailLabelSchema }),
]);
export type EmailMailboxChange = z.infer<typeof emailMailboxChangeSchema>;
export const EMAIL_MAILBOX_CHANGE_MAX_MESSAGES = 50;
export const emailMailboxChangeInputSchema = z.strictObject({
  accountId: z.uuid(),
  idempotencyKey: z.uuid(),
  messageIds: z
    .array(emailMessageIdSchema)
    .min(1)
    .max(EMAIL_MAILBOX_CHANGE_MAX_MESSAGES)
    .refine((ids) => new Set(ids).size === ids.length, "Message IDs must be unique."),
  change: emailMailboxChangeSchema,
});
export type EmailMailboxChangeInput = z.infer<typeof emailMailboxChangeInputSchema>;
export const emailMailboxChangeResultSchema = z.object({
  action: z.enum(["archive", "trash", "add_label", "remove_label"]),
  /** Per message: changed now, already as requested, or not found on the provider. */
  messages: z.array(
    z.object({
      messageId: z.string(),
      status: z.enum(["changed", "unchanged", "not_found"]),
      /** Why an unchanged message needed nothing: an archive of mail not in the inbox, say. */
      reason: z
        .enum(["not_in_inbox", "already_in_trash", "already_labelled", "not_labelled"])
        .optional(),
      /** The mailboxes or labels an unchanged message is in, by the provider's names. */
      mailboxes: z.array(z.string()).optional(),
    }),
  ),
  /** The provider's name for the folder or label the change used, such as "[Gmail]/Trash". */
  mailbox: z.string().optional(),
  /** True when the label did not exist and was created for this change. */
  labelCreated: z.boolean().optional(),
});
export type EmailMailboxChangeResult = z.infer<typeof emailMailboxChangeResultSchema>;

export const emailUnsubscribeInputSchema = z.strictObject({
  accountId: z.uuid(),
  idempotencyKey: z.uuid(),
  messageId: emailMessageIdSchema,
  /** The sender for a mailto: unsubscribe; defaults to the identity the message was sent to. */
  from: z.email().max(254).optional(),
});
export type EmailUnsubscribeInput = z.infer<typeof emailUnsubscribeInputSchema>;
export const emailUnsubscribeResultSchema = z.discriminatedUnion("method", [
  /** RFC 8058: the list's one-click endpoint accepted the POST. */
  z.object({
    method: z.literal("one-click"),
    status: z.literal("unsubscribed"),
    host: z.string(),
  }),
  /** An unsubscribe request emailed to the list's mailto: address through the send path. */
  z.object({
    method: z.literal("mailto"),
    status: z.literal("requested"),
    to: z.email(),
    send: emailSendResultSchema,
  }),
  /** The list offers only a web page, which has to be visited with the browser tools. */
  z.object({ method: z.literal("web"), status: z.literal("needs_browser"), url: z.url() }),
]);
export type EmailUnsubscribeResult = z.infer<typeof emailUnsubscribeResultSchema>;
