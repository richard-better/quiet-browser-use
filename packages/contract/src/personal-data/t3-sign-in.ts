/*
 * How long a T3 Code sign-in has left. T3 issues a 30-day bearer with no refresh, so the owner
 * reconnects before it ends; Quiet shows the days left and warns a run started in the last few.
 */

const DAY_MS = 86_400_000;
/** A run started with this many days left or fewer says the sign-in ends soon. */
const WARNING_DAYS = 3;

/** Whole days the sign-in has left at `now`, counting a part day as one; 0 once it ended. */
export function t3DaysLeft(expiresAt: number, now: number) {
  return Math.max(0, Math.ceil((expiresAt - now) / DAY_MS));
}

/** The days left, as the owner reads them: "12 days left", "1 day left" or "expired". */
export function t3DaysLeftText(expiresAt: number, now: number) {
  const days = t3DaysLeft(expiresAt, now);
  return days === 0 ? "expired" : `${days} ${days === 1 ? "day" : "days"} left`;
}

/**
 * What a run started now says of a sign-in in its last days, naming `machine`, or null while it
 * has longer, or no expiry.
 */
export function t3ExpiryWarning(expiresAt: number | null, now: number, machine: string) {
  if (expiresAt === null) return null;
  const days = t3DaysLeft(expiresAt, now);
  if (days > WARNING_DAYS) return null;
  const when = days === 0 ? "has ended" : `ends in ${days} ${days === 1 ? "day" : "days"}`;
  return `T3 Code's sign-in on ${machine} ${when}. Quiet pauses a task still running then until the owner reconnects T3 Code in Integrations; reconnecting now avoids that.`;
}
