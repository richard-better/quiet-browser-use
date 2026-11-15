import { z } from "zod";
import { timeZoneSchema } from "../shared/time-zone";

const id = z.string().min(1).max(500);
const timestamp = z.number().int().nonnegative();

export const calendarProviderSchema = z.enum(["google", "caldav"]);
export const calendarAccountIdSchema = z
  .string()
  .regex(/^(?:google|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/u);
/** Whether Quiet can only read this account's calendars, or also change events. CalDAV accounts
 * report read-write; Google accounts report the scopes Google actually granted, or null when the
 * authorization is unavailable. A single calendar the provider shares read-only still refuses
 * writes. */
export const calendarAccessSchema = z.enum(["read", "read-write"]);
export const calendarAccountSchema = z
  .object({
    id: calendarAccountIdSchema,
    provider: calendarProviderSchema,
    label: z.string().max(500),
    status: z.enum(["syncing", "ready", "error", "reconnect_required"]),
    lastSyncedAt: timestamp.nullable(),
    error: z.string().max(500).nullable(),
    access: calendarAccessSchema.nullable(),
  })
  .strict();
export const calendarStatusSchema = z
  .object({
    googleAvailable: z.boolean(),
    accounts: z.array(calendarAccountSchema).max(50),
  })
  .strict();
export const calendarSchema = z
  .object({
    id,
    accountId: calendarAccountIdSchema,
    provider: calendarProviderSchema,
    name: z.string().max(500),
    color: z.string().max(50).nullable(),
    /** Shared with the owner as free/busy only: its events are "Busy" blocks without details,
     * synced from 30 days back to a year ahead. Omitted for calendars with full event details. */
    busyOnly: z.literal(true).optional(),
    selected: z.boolean(),
    syncedAt: timestamp.nullable(),
    /** True when the last completed sync is too old, or the latest attempt failed. */
    stale: z.boolean(),
    /** Google reports complete only after one successful full local sync. Omitted by older clients. */
    coverage: z.enum(["complete", "not-synced"]).optional(),
    /** The owning account's access level; see `calendarAccountSchema.access`. */
    access: calendarAccessSchema.nullable(),
  })
  .strict();
export const calendarListSchema = z.array(calendarSchema).max(500);
export const calendarOAuthStartSchema = z.object({ authorizationUrl: z.string().url() }).strict();
/** The iOS app schemes Google may relay an OAuth callback back into. `quiet` is production,
 * `quiet-staging` and `quiet-dev` are the other app variants (see apps/mobile/app.config.ts). */
export const googleOAuthAppSchemeSchema = z.enum(["quiet", "quiet-staging", "quiet-dev"]);
export const GOOGLE_OAUTH_APP_SCHEMES = googleOAuthAppSchemeSchema.options;
export type GoogleOAuthAppScheme = z.infer<typeof googleOAuthAppSchemeSchema>;
/** `grant: "write"` (the default) asks Google for `calendar.readonly` and `calendar.events`, so
 * connecting and reconnecting allow writes; `grant: "read"` asks only for `calendar.readonly`.
 * `surface` picks which redirect URI Google is sent to:
 * "web" (default) completes in the browser tab that started it; "app" relays through the Web
 * origin back into the named app scheme, and requires `appScheme`. */
export const calendarOAuthStartInputSchema = z
  .object({
    grant: z.enum(["read", "write"]).optional(),
    surface: z.enum(["web", "app"]).optional(),
    appScheme: googleOAuthAppSchemeSchema.optional(),
  })
  .strict()
  .refine((value) => (value.surface === "app") === (value.appScheme !== undefined), {
    message: "appScheme is required for the app surface and must be omitted otherwise.",
  });
export const calendarOAuthCompleteInputSchema = z
  .object({ callbackUrl: z.string().url().max(4_000) })
  .strict();
export const calendarCalDavConnectInputSchema = z
  .object({
    url: z
      .string()
      .trim()
      .url()
      .max(2_000)
      .refine((value) => {
        const url = new URL(value);
        return (
          !url.username &&
          !url.password &&
          !url.hash &&
          (url.protocol === "https:" ||
            (url.protocol === "http:" &&
              ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)))
        );
      }, "Use an HTTPS CalDAV server URL."),
    username: z.string().trim().min(1).max(500),
    password: z.string().min(1).max(4_096),
    label: z.string().trim().min(1).max(200).optional(),
  })
  .strict();
export const calendarSelectionInputSchema = z
  .object({ calendarIds: z.array(id).max(500) })
  .strict();
export const calendarEventSchema = z
  .object({
    calendarId: id,
    uid: z.string().max(1_000),
    title: z.string().max(10_000),
    description: z.string().max(100_000).nullable(),
    location: z.string().max(10_000).nullable(),
    /** A UTC timestamp such as 2026-09-15T08:00:00Z, or local time with its offset when the query
     * named a time zone; a date for all-day events. */
    start: z.string().max(40),
    /** Exclusive end, in the same form as `start`. */
    end: z.string().max(40),
    /** Stored endpoint zones; absent/null means unavailable, and all-day events have none. */
    timeZone: z.string().max(200).nullable().optional(),
    endTimeZone: z.string().max(200).nullable().optional(),
    allDay: z.boolean(),
    status: z.enum(["confirmed", "tentative", "cancelled"]),
    organizer: z.string().max(1_000).nullable(),
    url: z.string().max(2_000).nullable(),
    /** The event's guests and the response each gave. Null when Quiet could not read them, which
     * is not the same as an event without guests. */
    attendees: z
      .array(
        z
          .object({
            email: z.string().max(254),
            name: z.string().max(500).nullable(),
            response: z.enum(["accepted", "declined", "tentative", "delegated", "needs-action"]),
          })
          .strict(),
      )
      .max(500)
      .nullable(),
  })
  .strict();
export const calendarQueryInputSchema = z
  .object({
    start: z.string().min(10).max(40),
    end: z.string().min(10).max(40),
    calendarIds: z.array(id).max(500).optional(),
    /** Reads dates and times without an offset in this zone, and returns event times in it. */
    timeZone: timeZoneSchema.optional(),
  })
  .strict();
export const calendarQuerySchema = z
  .object({
    events: z.array(calendarEventSchema).max(5_000),
    truncated: z.boolean(),
    calendars: calendarListSchema,
    /** Queried calendars whose synced events Quiet could not read, for example a recurrence it
     * cannot expand. The result says nothing about them; the other calendars are complete. */
    unreadableCalendarIds: z.array(id).max(500).default([]),
    /** Events Quiet could not read, such as a series whose repeat rule it cannot expand. They
     * are left out; everything else in their calendar is in the result. */
    unreadableEvents: z
      .array(z.object({ calendarId: id, title: z.string().max(1_000).nullable() }).strict())
      .max(500)
      .default([]),
  })
  .strict();
/** A date (2026-09-15) for an all-day event; for a timed one a timestamp with an offset, or a
 * local time (2026-09-15T18:00) together with `timeZone`. */
const eventTime = z.string().min(10).max(40);
const eventUid = z.string().min(1).max(1_000);
/** Guests are invited by email address; the calendar provider emails them the invitation. */
const attendees = z.array(z.email().max(254).toLowerCase()).max(50);
export const calendarEventCreateInputSchema = z
  .object({
    calendarId: id,
    /** Stable across retries of the same logical create. */
    idempotencyKey: z.string().min(1).max(200).optional(),
    title: z.string().trim().min(1).max(1_000),
    /** Both dates for an all-day event (exclusive end), or both times for a timed one. */
    start: eventTime,
    end: eventTime,
    /** Google stores this zone for both endpoints. CalDAV and all-day events refuse it. */
    timeZone: timeZoneSchema.optional(),
    description: z.string().max(20_000).optional(),
    location: z.string().max(2_000).optional(),
    attendees: attendees.optional(),
  })
  .strict();
/** Changes one existing event. Omitted fields keep their value; null clears a text field. Guests
 * not named in `addAttendees` or `removeAttendees` stay invited with their responses. */
export const calendarEventUpdateInputSchema = z
  .object({
    calendarId: id,
    uid: eventUid,
    title: z.string().trim().min(1).max(1_000).optional(),
    start: eventTime.optional(),
    end: eventTime.optional(),
    /** Google stores this zone for both endpoints. CalDAV refuses explicit zone writes.
     * Without new times, changes the display zone while preserving instants. All-day refuses it. */
    timeZone: timeZoneSchema.optional(),
    description: z.string().max(20_000).nullable().optional(),
    location: z.string().max(2_000).nullable().optional(),
    addAttendees: attendees.min(1).optional(),
    removeAttendees: attendees.min(1).optional(),
  })
  .strict()
  .refine((value) => (value.start === undefined) === (value.end === undefined), {
    message: "Pass start and end together.",
  })
  .refine(
    (value) =>
      [
        value.title,
        value.start,
        value.timeZone,
        value.description,
        value.location,
        value.addAttendees,
        value.removeAttendees,
      ].some((field) => field !== undefined),
    { message: "Pass at least one field to change." },
  )
  .refine(
    (value) => !value.addAttendees?.some((address) => value.removeAttendees?.includes(address)),
    { message: "Do not add and remove the same attendee." },
  );
export const calendarEventDeleteInputSchema = z.object({ calendarId: id, uid: eventUid }).strict();
export const calendarEventWriteSchema = z
  .object({
    calendarId: id,
    uid: eventUid,
  })
  .strict();

export const calendarOAuthClientRedirectUrisSchema = z
  .object({ web: z.string().url(), appCallback: z.string().url() })
  .strict();
export const calendarOAuthClientStatusSchema = z
  .object({
    configured: z.boolean(),
    /** Never the secret. */
    clientId: z.string().max(500).nullable(),
    redirectUris: calendarOAuthClientRedirectUrisSchema,
    /** False when the Web origin cannot receive a Google OAuth callback; see the reason. */
    redirectUrisValid: z.boolean(),
    redirectUrisInvalidReason: z.string().max(500).nullable(),
    /** Why the iOS app cannot complete Google sign-in through the app callback; null when it can. */
    appCallbackInvalidReason: z.string().max(500).nullable(),
    updatedAt: timestamp.nullable(),
  })
  .strict();
export const calendarOAuthClientInputSchema = z
  .object({
    clientId: z
      .string()
      .trim()
      .min(1)
      .max(500)
      .refine(
        (value) => value.endsWith(".apps.googleusercontent.com"),
        "Enter the OAuth client id ending in .apps.googleusercontent.com.",
      ),
    clientSecret: z.string().min(1).max(500),
  })
  .strict();

export type CalendarAccount = z.infer<typeof calendarAccountSchema>;
export type CalendarStatus = z.infer<typeof calendarStatusSchema>;
export type Calendar = z.infer<typeof calendarSchema>;
export type CalendarOAuthStartInput = z.infer<typeof calendarOAuthStartInputSchema>;
export type CalendarEvent = z.infer<typeof calendarEventSchema>;
export type CalendarCalDavConnectInput = z.infer<typeof calendarCalDavConnectInputSchema>;
export type CalendarQueryInput = z.infer<typeof calendarQueryInputSchema>;
export type CalendarQuery = z.infer<typeof calendarQuerySchema>;
export type CalendarEventCreateInput = z.infer<typeof calendarEventCreateInputSchema>;
export type CalendarEventUpdateInput = z.infer<typeof calendarEventUpdateInputSchema>;
export type CalendarEventDeleteInput = z.infer<typeof calendarEventDeleteInputSchema>;
export type CalendarEventWrite = z.infer<typeof calendarEventWriteSchema>;
export type CalendarOAuthClientStatus = z.infer<typeof calendarOAuthClientStatusSchema>;
