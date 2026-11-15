import { z } from "zod";
import { quietLiveActivityStateSchema } from "./live-activities";

/*
 * Push notifications (#323). The installation decides when to notify, seals a preview for each
 * paired iPhone with that device's own key, and hands the sealed preview to the push relay (#322),
 * which sees only APNs tokens, opaque ids and ciphertext.
 */

/** What a notification is about. The owner turns each kind on or off. */
export const pushNotificationKindSchema = z.enum([
  /** Quiet replied in a conversation the owner started. */
  "reply",
  /** A run failed. */
  "run-failed",
  /** An action waits for the owner's approval. */
  "approval",
  /** The agent asked the owner a question. */
  "question",
  /** A new device asks to pair with this instance. */
  "pairing",
]);
export type PushNotificationKind = z.infer<typeof pushNotificationKindSchema>;
export const PUSH_NOTIFICATION_KINDS = pushNotificationKindSchema.options;

export const apnsEnvironmentSchema = z.enum(["sandbox", "production"]);
export type ApnsEnvironment = z.infer<typeof apnsEnvironmentSchema>;

/** The app builds, which APNs knows as topics. Each build has its own device tokens. */
export const QUIET_BUNDLE_IDS = [
  "ai.quietlabs.assistant",
  "ai.quietlabs.assistant.staging",
  "ai.quietlabs.assistant.dev",
] as const;
export const quietBundleIdSchema = z.enum(QUIET_BUNDLE_IDS);
export type QuietBundleId = z.infer<typeof quietBundleIdSchema>;

const base64url = (length: number) =>
  z
    .string()
    .regex(/^[A-Za-z0-9_-]+$/u)
    .length(length);

/** An APNs device token as hex, stored lowercase. */
export const apnsTokenSchema = z
  .string()
  .regex(/^[0-9a-fA-F]{64,200}$/u)
  .transform((token) => token.toLowerCase());

/** `PUT /v1/push/device`: the calling iPhone's APNs token. The device gateway names the device. */
export const pushDeviceRegistrationInputSchema = z.strictObject({
  token: apnsTokenSchema,
  environment: apnsEnvironmentSchema,
  /** The app build that owns the token; the relay sends to it as the APNs topic. */
  bundleId: quietBundleIdSchema,
});
export type PushDeviceRegistrationInput = z.input<typeof pushDeviceRegistrationInputSchema>;

/**
 * `PUT /v1/push/live-activities/<activityId>`: a Live Activity the calling iPhone started and its
 * ActivityKit update token, so the installation can push the activity's state while the app
 * sleeps. `DELETE` on the same path stops it. The device gateway names the device; an unpaired
 * device's activities stop with it.
 */
export const PUSH_LIVE_ACTIVITIES_PATH = "/v1/push/live-activities";
/**
 * An ActivityKit update token as hex, stored lowercase. These are longer than device tokens
 * (128 bytes on iOS 27), so they get room to grow.
 */
export const apnsActivityTokenSchema = z
  .string()
  .regex(/^[0-9a-fA-F]{64,512}$/u)
  .transform((token) => token.toLowerCase());
export const pushLiveActivityIdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/u);
export const pushLiveActivityRegistrationInputSchema = z.strictObject({
  token: apnsActivityTokenSchema,
  environment: apnsEnvironmentSchema,
  bundleId: quietBundleIdSchema,
});
export type PushLiveActivityRegistrationInput = z.input<
  typeof pushLiveActivityRegistrationInputSchema
>;

/**
 * The key this device opens its previews with: 32 random bytes, AES-256-GCM. `id` is the
 * base64url of the first 16 bytes of the key's SHA-256. It stays the same while the device stays
 * paired, so registering again returns the same key.
 */
export const pushPreviewKeySchema = z.strictObject({
  id: base64url(22),
  key: base64url(43),
  algorithm: z.literal("A256GCM"),
});
export type PushPreviewKey = z.infer<typeof pushPreviewKeySchema>;

/** Why the installation sends no notifications right now. */
export const pushUnavailableReasonSchema = z.enum([
  /** The instance is not linked to a Quiet account (#319), so the relay would not accept it. */
  "not-linked",
  /** The installation could not tell whether it is linked; it holds notifications until it can. */
  "link-unknown",
  /** The device gateway has not told the installation which devices are paired yet. */
  "devices-unknown",
  /** The relay refused the installation's signed requests; it tries again every few minutes. */
  "relay-refused",
  /** The relay, or the account link it needs, could not be reached; notifications wait and retry. */
  "relay-unreachable",
]);
export type PushUnavailableReason = z.infer<typeof pushUnavailableReasonSchema>;

const pushKindSettingFields = {
  reply: z.boolean(),
  "run-failed": z.boolean(),
  approval: z.boolean(),
  question: z.boolean(),
  pairing: z.boolean(),
} satisfies Record<PushNotificationKind, z.ZodBoolean>;
export const pushKindSettingsSchema = z.strictObject(pushKindSettingFields);

/** `GET /v1/push/settings`: the owner's choices, whether pushes can go out, and this device. */
export const pushSettingsSchema = z.strictObject({
  enabled: z.boolean(),
  /**
   * The kinds the instance knows. Kinds only a newer instance knows are dropped, so apps and
   * instances of different versions keep working together.
   */
  kinds: z.object(pushKindSettingFields).partial(),
  availability: z.discriminatedUnion("status", [
    z.strictObject({ status: z.literal("available") }),
    z.strictObject({ status: z.literal("unavailable"), reason: pushUnavailableReasonSchema }),
  ]),
  /** Whether the calling device has a token registered. */
  device: z.strictObject({ registered: z.boolean() }),
});
export type PushSettings = z.infer<typeof pushSettingsSchema>;

/** `PUT /v1/push/settings`: what the owner changed. */
export const pushSettingsInputSchema = z.strictObject({
  enabled: z.boolean().optional(),
  kinds: pushKindSettingsSchema.partial().optional(),
});
export type PushSettingsInput = z.infer<typeof pushSettingsInputSchema>;

/** `PUT /v1/push/device` answers the device's preview key and the current settings. */
export const pushDeviceRegistrationSchema = z.strictObject({
  deviceId: z.string().min(1).max(512),
  previewKey: pushPreviewKeySchema,
  settings: pushSettingsSchema,
});
export type PushDeviceRegistration = z.infer<typeof pushDeviceRegistrationSchema>;

/**
 * What a sealed preview holds once opened. `threadId` is the conversation to open; a pairing
 * request has none. `avatar` is the path of the conversation's icon, which the device shows from
 * the copy its app saved, when it has one.
 */
export const notificationTargetSchema = z.strictObject({
  conversationKey: z.string().min(1).max(512),
  conversationId: z.number().int().positive().safe(),
});
export const pushPreviewSchema = z.strictObject({
  title: z.string().max(200),
  body: z.string().max(1_000),
  threadId: z.string().min(1).max(512).optional(),
  conversationTarget: notificationTargetSchema.optional(),
  avatar: z.string().min(1).max(512).optional(),
});
export type PushPreview = z.infer<typeof pushPreviewSchema>;

/** The first line of a sealed preview's additional authenticated data. */
export const PUSH_PREVIEW_AAD_LABEL = "quiet-push-preview/v1";

/**
 * A sealed preview: `v1.<key id>.<nonce>.<ciphertext and tag>`, each part base64url without
 * padding. The nonce is 12 random bytes; the last 16 bytes of the third part are the GCM tag. The
 * additional authenticated data is the UTF-8 of these lines joined by `\n`:
 * `quiet-push-preview/v1`, the key id, the event id, the kind. The plaintext is the UTF-8 JSON of
 * a `PushPreview`.
 */
export const pushSealedPreviewSchema = z
  .string()
  .max(3_000)
  .regex(/^v1\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]{22,}$/u);

/*
 * The push relay's notification contract (#322). The relay and the installation both parse with
 * these schemas. The self-hosted installation is documented in SETUP.md.
 */
export const PUSH_RELAY_NOTIFICATIONS_PATH = "/v1/notifications";
/** Entries in one relay request, one per device. */
export const PUSH_RELAY_MAX_ENTRIES = 16;
/**
 * The relay sends one event to one token once within this window. The installation stops resending
 * a notification before the window ends, so a resend after a lost answer is always deduplicated.
 */
export const PUSH_RELAY_DEDUPE_WINDOW_SECONDS = 60 * 60;

const relayIdSchema = (min: number) =>
  z.string().regex(new RegExp(`^[A-Za-z0-9_-]{${min},64}$`, "u"));

/**
 * One notification for one device. `sealed` is null for a content-free notification: the device
 * shows a text for the kind, and no plaintext ever leaves the installation.
 */
export const pushRelayNotificationSchema = z.strictObject({
  token: apnsTokenSchema,
  environment: apnsEnvironmentSchema,
  bundleId: quietBundleIdSchema,
  kind: pushNotificationKindSchema,
  /** The same for every device and every resend of one event, so the relay can deduplicate. */
  eventId: relayIdSchema(8),
  /** One per conversation, for grouping on the device. */
  threadId: relayIdSchema(1),
  /** APNs collapse id: a newer notification replaces an older one with the same id. */
  collapseId: relayIdSchema(1),
  sealed: pushSealedPreviewSchema.nullable(),
});
export type PushRelayNotification = z.infer<typeof pushRelayNotificationSchema>;

/** `POST {relay}/v1/notifications`, signed by the installation per `@quietlabs/account-link`. */
export const pushRelayRequestSchema = z.strictObject({
  notifications: z.array(pushRelayNotificationSchema).min(1).max(PUSH_RELAY_MAX_ENTRIES),
});
export type PushRelayRequest = z.input<typeof pushRelayRequestSchema>;

export const PUSH_RELAY_LIVE_ACTIVITIES_PATH = "/v1/live-activities";

/** One Live Activity update. The state is text-free by construction. */
export const pushRelayLiveActivityUpdateSchema = z.strictObject({
  token: apnsActivityTokenSchema,
  environment: apnsEnvironmentSchema,
  bundleId: quietBundleIdSchema,
  activityId: pushLiveActivityIdSchema,
  state: quietLiveActivityStateSchema,
});
export type PushRelayLiveActivityUpdate = z.infer<typeof pushRelayLiveActivityUpdateSchema>;

/** `POST {relay}/v1/live-activities`, signed by the installation like notifications. */
export const pushRelayLiveActivitiesRequestSchema = z.strictObject({
  updates: z.array(pushRelayLiveActivityUpdateSchema).min(1).max(PUSH_RELAY_MAX_ENTRIES),
});
export type PushRelayLiveActivitiesRequest = z.input<typeof pushRelayLiveActivitiesRequestSchema>;

/**
 * The relay's answer for one entry, in request order. `sent` and `duplicate` end the push,
 * `invalid-token` drops the token, `rejected` is permanent for that entry, and only `retry` is
 * worth sending again, after `retryAfter` seconds. A new status needs a new path version, since
 * installations update slowly.
 */
export const pushRelayResultSchema = z.discriminatedUnion("status", [
  z.strictObject({ token: z.string(), status: z.enum(["sent", "duplicate"]) }),
  z.strictObject({
    token: z.string(),
    status: z.enum(["invalid-token", "rejected"]),
    reason: z.string().regex(/^[A-Za-z0-9]{1,64}$/u),
  }),
  z.strictObject({
    token: z.string(),
    status: z.literal("retry"),
    retryAfter: z.number().int().nonnegative(),
  }),
]);
export type PushRelayResult = z.infer<typeof pushRelayResultSchema>;
const pushRelayResultsSchema = z.array(pushRelayResultSchema).max(PUSH_RELAY_MAX_ENTRIES);
export const pushRelayResponseSchema = z.strictObject({ results: pushRelayResultsSchema });

/**
 * `PUT /v1/internal/push/devices`, from the device gateway only: the devices paired now and the
 * pairing requests waiting for the owner. Registrations of devices missing here are deleted.
 */
export const pushInstallationRosterSchema = z.object({
  devices: z.array(z.string().min(1).max(512)).max(1_000),
  pairingRequests: z
    .array(
      z.object({
        id: z.string().min(1).max(512),
        requestedAt: z.number().int().nonnegative().nullable(),
      }),
    )
    // As many as the device gateway lets wait (`auth/owner/enrollment.rs`).
    .max(256),
});
export type PushInstallationRoster = z.infer<typeof pushInstallationRosterSchema>;

/**
 * Personal-data holds the installation key (#319), so Runtime sends relay requests through it:
 * `GET /v1/data/push/link` answers whether the instance is linked, and
 * `POST /v1/data/push/notifications` signs a `PushRelayRequest` and forwards it to the relay, and
 * `POST /v1/data/push/live-activities` does the same for a `PushRelayLiveActivitiesRequest`.
 */
export const pushLinkStateSchema = z.strictObject({ linked: z.boolean() });
export const pushForwardResultSchema = z.discriminatedUnion("status", [
  z.strictObject({ status: z.literal("answered"), results: pushRelayResultsSchema }),
  /** The instance is not linked, so nothing was sent. */
  z.strictObject({ status: z.literal("not-linked") }),
  /**
   * The relay refused the installation's signature even with a fresh certificate, for example a
   * clock far off or a relay that trusts another account API key. Nothing was sent.
   */
  z.strictObject({ status: z.literal("refused") }),
  /**
   * Over the relay's installation or account limit. Nothing was sent; resend after `retryAfter`.
   */
  z.strictObject({ status: z.literal("rate-limited"), retryAfter: z.number().int().nonnegative() }),
]);
export type PushForwardResult = z.infer<typeof pushForwardResultSchema>;
