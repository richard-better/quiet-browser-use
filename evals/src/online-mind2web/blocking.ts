/**
 * Whether a live site let a run in: the signatures of the bot checks and access walls that
 * Online-Mind2Web's sites put up, and the rule that turns what a run met into `blocked`. A
 * blocked run is the site's refusal, not the agent's failure, so the report counts it apart.
 *
 * The evidence is the same for every arm: one model-free load of the start page before the task's
 * runs (`preflight.ts`), and the harness's own look at the agent's page at every model request
 * (`observer.ts`): its URL, title and the start of its text.
 */

/** One look at a page: by the preflight, or by the observer during a run. */
export type PageLook = {
  url: string;
  title: string;
  /** The start of the page's visible text, when the look could read it. */
  text?: string;
  /** The main document's HTTP status, when known. */
  status?: number;
};

/**
 * Titles that only bot checks and access walls use (Cloudflare, Akamai, Imperva and Distil,
 * PerimeterX, and the generic ones). Compared whole, ignoring case and surrounding space.
 */
const CHALLENGE_TITLES = [
  "just a moment...",
  "attention required! | cloudflare",
  "access denied",
  "pardon our interruption",
  "are you a robot?",
  "robot or human?",
  "human verification",
  "security check",
  "verify you are human",
  "access to this page has been denied",
  "you have been blocked",
  "client challenge",
];

/** URLs a challenge page is served at (Cloudflare, DataDome, Google, Radware, Imperva, PerimeterX). */
const CHALLENGE_URLS = [
  /\/cdn-cgi\/challenge-platform\//,
  /captcha-delivery\.com/,
  /^https?:\/\/(?:www\.)?google\.[a-z.]+\/sorry\//,
  /validate\.perfdrive\.com/,
  /_Incapsula_Resource/,
  /\/px-captcha/,
];

/**
 * What challenge pages say to the visitor. Each phrase is the wall's own wording, which an
 * ordinary page does not use; a page that merely mentions a captcha does not match.
 */
const CHALLENGE_PHRASES = [
  "checking your browser before accessing",
  "needs to review the security of your connection before proceeding",
  "verify you are human by completing the action below",
  "enable javascript and cookies to continue",
  "our systems have detected unusual traffic from your computer network",
  "request unsuccessful. incapsula incident id",
  "press & hold to confirm you are",
  "press and hold to confirm you are",
  "please verify you are a human",
  "sorry, we just need to make sure you're not a robot",
  "you've been blocked by network security",
  "access to this page has been denied",
  "please enable js and disable any ad blocker",
  "pardon our interruption",
  "you don't have permission to access",
  "protected by anubis",
  "making sure you're not a bot",
  "download audio captcha",
];

/** HTTP statuses a site refuses a client with: unauthorized, forbidden, too many requests. */
const REFUSALS = new Set([401, 403, 429]);

const normalize = (text: string) =>
  text.toLowerCase().replace(/[‘’]/g, "'").replace(/\s+/g, " ").trim();

/** The bot check or access wall a page shows, named by what matched, if it shows one. */
export function challengeOf(look: PageLook): string | undefined {
  if (look.status !== undefined && REFUSALS.has(look.status)) return `HTTP ${look.status}`;
  const title = normalize(look.title);
  if (CHALLENGE_TITLES.includes(title)) return `title "${look.title.trim()}"`;
  const url = CHALLENGE_URLS.find((pattern) => pattern.test(look.url));
  if (url) return `URL ${look.url}`;
  return phraseIn(look.text ?? "");
}

/** The first challenge phrase a text contains, if any. */
export function phraseIn(text: string): string | undefined {
  const normalized = normalize(text);
  const phrase = CHALLENGE_PHRASES.find((candidate) => normalized.includes(candidate));
  return phrase ? `text "${phrase}"` : undefined;
}

/**
 * A page that stands in for the one asked for: Chromium's own error page, a server error, or a
 * page that is gone (404, 410), as an outdated task's start page can be.
 */
export function isErrorPage(look: PageLook) {
  const status = look.status;
  return (
    look.url.startsWith("chrome-error://") ||
    (status !== undefined && (status >= 500 || status === 404 || status === 410))
  );
}

/** Second-level labels under which a country's sites register (`example.co.uk`). */
const SECOND_LEVEL = new Set(["co", "com", "org", "net", "ac", "gov", "edu", "ne", "or"]);

/** The site a URL belongs to: its registrable domain, approximately (`shop.example.co.uk` is `example.co.uk`). */
export function siteOf(url: string): string | undefined {
  let host: string;
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    return undefined;
  }
  if (!host) return undefined;
  const labels = host.split(".");
  if (/^\d+$/.test(labels.at(-1)!) || labels.length <= 2) return host;
  const keep = labels.at(-1)!.length === 2 && SECOND_LEVEL.has(labels.at(-2)!) ? 3 : 2;
  return labels.slice(-keep).join(".");
}

/** The preflight's load of a task's start page, with no agent and no model. */
export type Preflight = {
  /** False when the page did not load at all: DNS, connection, timeout, or a server error. */
  reachable: boolean;
  /** The challenge the start page showed, if it showed one. */
  challenge?: string;
  look?: PageLook;
  error?: string;
};

export type Access = {
  /** The site answered: the preflight loaded it, or the agent's browser showed one of its pages. */
  reachable: boolean;
  /** A bot check or access wall was seen: by the preflight, on the agent's page, or in its tools' text. */
  botCheck: boolean;
  /** Where the bot check was seen, for the record. */
  challenges: string[];
  /** The agent's browser showed a page of the task's site that was neither a wall nor an error. */
  reachedSite: boolean;
  /**
   * The site kept the agent out: it was unreachable, the agent's last page was a wall, or a wall
   * was seen and the agent never reached a page of the site past it.
   */
  blocked: boolean;
};

/**
 * Whether a run was blocked, from the preflight, the observer's looks at the agent's page in
 * order, and the text the environment showed the model. The text can only add to `botCheck`:
 * pages carry challenge scripts and words in their markup, so text alone never shows that the
 * site was reached or that the agent got past a wall.
 */
export function accessOf(
  website: string,
  preflight: Preflight | undefined,
  looks: readonly PageLook[],
  environment: readonly string[],
): Access {
  const site = siteOf(website);
  const challenges: string[] = [];
  if (preflight?.challenge) challenges.push(`preflight: ${preflight.challenge}`);
  const walls = looks.map((look) => challengeOf(look));
  for (const [index, wall] of walls.entries())
    if (wall) challenges.push(`look ${index + 1}: ${wall}`);
  const phrase = phraseIn(environment.join("\n"));
  if (phrase) challenges.push(`model input: ${phrase}`);
  const onSite = (look: PageLook) => site !== undefined && siteOf(look.url) === site;
  const reachedSite = looks.some(
    (look, index) => onSite(look) && !walls[index] && !isErrorPage(look),
  );
  const reachable = reachedSite || (preflight?.reachable ?? false);
  const lastIndex = looks.findLastIndex((look) => !look.url.startsWith("about:"));
  const endedOnWall = lastIndex >= 0 && walls[lastIndex] !== undefined;
  const botCheck = challenges.length > 0;
  return {
    reachable,
    botCheck,
    challenges,
    reachedSite,
    blocked: !reachable || endedOnWall || (botCheck && !reachedSite),
  };
}
