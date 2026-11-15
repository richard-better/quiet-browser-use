/** The URL schemes of Quiet's iOS builds: production, staging and development. */
export const QUIET_APP_SCHEMES = ["quiet", "quiet-staging", "quiet-dev"] as const;

/**
 * The link to one of the owner's chats, as Quiet writes it in messages and tool results:
 * `/chat/<thread id>`, with the thread id `durableThreadId` gives. It is the web app's chat route
 * and the iOS app's `/chat/[threadId]` route, and it names no scheme, so the web app and every
 * iOS build open it in place.
 */
export function chatLink(threadId: string) {
  return `/chat/${encodeURIComponent(threadId)}`;
}

/** A chat link as a deep link into the iOS build that owns `scheme`, such as `quiet://chat/<id>`. */
export function chatDeepLink(threadId: string, scheme: string) {
  return `${scheme}:/${chatLink(threadId)}`;
}

const chatLinkPattern = new RegExp(
  `^(?:(?:${QUIET_APP_SCHEMES.join("|")}):/)?/chat/([^/?#]+)(?:[?#].*)?$`,
  "u",
);

/**
 * The thread id a chat link names: `/chat/<id>`, or `quiet://chat/<id>` in any build's scheme,
 * with or without a query. Any other link, `/chat/new` included, names none.
 */
export function chatLinkThreadId(link: string): string | undefined {
  const match = chatLinkPattern.exec(link.trim());
  if (!match) return undefined;
  try {
    const threadId = decodeURIComponent(match[1]!);
    return threadId && threadId !== "new" ? threadId : undefined;
  } catch {
    return undefined;
  }
}
