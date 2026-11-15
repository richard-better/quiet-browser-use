/*
 * Redacts credential shapes from text before it reaches a model, a transcript, or a log. The
 * patterns name what Quiet hands out (placeholders) and what integrations commonly leak in
 * errors (provider keys, bearer values, tokens in query strings). Scrubbing is a backstop:
 * the proxy keeps real secrets out of untrusted processes; this keeps the shapes out of prose.
 */

const REDACTED = "[redacted]";

type Rule = { pattern: RegExp; replacement: string };

const RULES: Rule[] = [
  // Quiet placeholders, opaque and JWT shaped.
  { pattern: /\bqcp_[A-Za-z0-9_-]{8,}/gu, replacement: REDACTED },
  {
    pattern: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/gu,
    replacement: REDACTED,
  },
  // Provider keys with a recognisable prefix.
  { pattern: /\b(?:sk|rk|pk)-(?:[a-z0-9]+-)*[A-Za-z0-9_-]{16,}/gu, replacement: REDACTED },
  { pattern: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}/gu, replacement: REDACTED },
  { pattern: /\bgithub_pat_[A-Za-z0-9_]{20,}/gu, replacement: REDACTED },
  { pattern: /\bxox[abeprs]-[A-Za-z0-9-]{10,}/gu, replacement: REDACTED },
  { pattern: /\bAKIA[0-9A-Z]{16}\b/gu, replacement: REDACTED },
  { pattern: /\bAIza[0-9A-Za-z_-]{35}\b/gu, replacement: REDACTED },
  // URL userinfo: a proxy URL carries the hosted server's token as its Basic password, and
  // every installer and HTTP library echoes the whole URL back in its error text. A match
  // starts only at the beginning of a run of scheme characters, so a long run is scanned once,
  // not once per character; a leading digit, dash or dot stays inside the match.
  {
    pattern: /((?<![a-z0-9+.-])[0-9+.-]*[a-z][a-z0-9+.-]*:\/\/[^\s/?#@:]+:)[^\s/?#@]+(@)/giu,
    replacement: `$1${REDACTED}$2`,
  },
  // The hosted MCP proxy token: 32 random bytes as lower-case hex. Digests of the same shape
  // are redacted too; a hash in prose is never worth the risk of a token beside it.
  { pattern: /\b[0-9a-f]{64}\b/gu, replacement: REDACTED },
  // Bearer values in headers, logs and error text.
  { pattern: /(\bBearer\s+)[A-Za-z0-9._~+/=-]{8,}/giu, replacement: `$1${REDACTED}` },
  // Private PEM blocks. Certificates and public keys are not secrets and stay readable.
  {
    pattern:
      /-----BEGIN(?:(?!-----)[^\n])*PRIVATE(?:(?!-----)[^\n])*-----[\s\S]*?-----END(?:(?!-----)[^\n])*PRIVATE(?:(?!-----)[^\n])*-----/gu,
    replacement: REDACTED,
  },
  // Query parameters and JSON, YAML or key=value pairs whose name says they carry a secret.
  // Quotes may be backslash-escaped, as in serialized JSON nested inside a tool result.
  {
    pattern:
      /([?&#;,\s"'`(]|^)((?:access_token|refresh_token|id_token|auth_token|token|api[_-]?key|key|secret|client[_-]secret|private[_-]key|secret[_-]key|access[_-]key|session[_-]token|signing[_-]key|encryption[_-]key|password|passwd|pwd)(?:\\?["'])?\s*[=:]\s*(?:\\?["'])?)([^&\s"'`,;)\\]{4,})/giu,
    replacement: `$1$2${REDACTED}`,
  },
  // Secret command-line flags such as `--token abc` and `--password=abc`, but not
  // `--token-count 5`. `-p` means port or parents in too many tools to redact.
  {
    pattern:
      /(--(?:token|password|passwd|pwd|secret|api[_-]key|client[_-]secret|access[_-]token|refresh[_-]token|id[_-]token|auth[_-]token|private[_-]key|session[_-]token)(?![\w-]))(=|\s+)(?!-)(\S+)/giu,
    replacement: `$1$2${REDACTED}`,
  },
];

/** The text with every credential shape replaced. */
export function scrubSecrets(text: string): string {
  let result = text;
  for (const rule of RULES) result = result.replace(rule.pattern, rule.replacement);
  return result;
}

const PRIVATE_BLOCK_BEGIN = /-----BEGIN[^\n]*PRIVATE[^\n]*-----/u;
const PRIVATE_BLOCK_END = /-----END[^\n]*PRIVATE[^\n]*-----/u;

/**
 * A scrubber for text that arrives one line at a time, such as a process's stderr. Lines inside
 * a private PEM block are dropped and the block is logged once as redacted.
 */
export function lineScrubber(): (line: string) => string | undefined {
  let insidePrivateBlock = false;
  return (line) => {
    if (insidePrivateBlock) {
      if (PRIVATE_BLOCK_END.test(line)) insidePrivateBlock = false;
      return undefined;
    }
    const begin = PRIVATE_BLOCK_BEGIN.exec(line);
    if (!begin) return scrubSecrets(line);
    insidePrivateBlock = !PRIVATE_BLOCK_END.test(line.slice(begin.index));
    return `${scrubSecrets(line.slice(0, begin.index))}${REDACTED}`;
  };
}

/** A copy of the error with its message scrubbed; the class name survives, the cause does not. */
export function scrubError(error: Error): Error {
  const scrubbed = new Error(scrubSecrets(error.message));
  scrubbed.name = error.name;
  return scrubbed;
}

/** Lower-case and without `_` or `-`, so `access_token`, `access-token` and `accessToken` compare equal. */
function normalizeName(name: string): string {
  return name.toLowerCase().replace(/[_-]/gu, "");
}

// Parameter names whose values are secrets, normalized by `normalizeName`. The OAuth, SAML and
// session names identify a login without being a named credential, so they are secrets too.
const SECRET_PARAM_NAMES = new Set(
  [
    "access_token",
    "refresh_token",
    "id_token",
    "auth_token",
    "token",
    "api_key",
    "key",
    "secret",
    "client_secret",
    "private_key",
    "secret_key",
    "access_key",
    "session_token",
    "signing_key",
    "encryption_key",
    "password",
    "passwd",
    "pwd",
    "auth",
    "authorization",
    "oauth_token",
    "oauth_verifier",
    "code",
    "code_verifier",
    "state",
    "sig",
    "signature",
    "nonce",
    "otp",
    "ticket",
    "jwt",
    "hash",
    "hmac",
    "credential",
    "credentials",
    "samlresponse",
    "samlrequest",
    "relaystate",
    "session",
    "sid",
    "sessionid",
    "jsessionid",
    "phpsessid",
  ].map(normalizeName),
);

/** How many URLs may be nested in one another's parameter values; a deeper one is redacted whole. */
const MAX_NESTED_URLS = 3;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const TOKEN_CHARACTERS = /^[A-Za-z0-9_\-.~+/=]+$/u;
/** Lower-case words joined by hyphens or underscores, such as `how-to-install-2026-the-extension`. */
const SLUG_PATTERN = /^[a-z0-9]{1,15}(?:[-_][a-z0-9]{1,15})+$|^[a-z_-]+$/u;
const HEX_PATTERN = /^[0-9a-f]+$/iu;
/**
 * A final path segment that is a build's content-hashed asset, such as `main.3f2a1b0c.css` or
 * `_app-3f2a1b0c9d8e7f6a.js`. The hash must mix letters and digits, as bundler hashes do. Commit
 * SHAs and document IDs are not kept readable.
 */
const HASHED_ASSET_PATTERN =
  /^[\w.-]+[-.](?=[A-Za-z0-9]*\d)(?=[A-Za-z0-9]*[A-Za-z])[A-Za-z0-9]{8,32}\.(?:js|mjs|cjs|css|map|png|jpe?g|gif|svg|webp|avif|woff2?|ttf|ico|json|wasm)$/iu;

/**
 * Whether a decoded path segment or parameter value is a credential rather than a word or an
 * identifier. Long random strings mix character classes or are all hex; UUIDs and slugs are kept
 * because logs need them to say which page or record was requested.
 */
function looksLikeToken(value: string): boolean {
  if (value.length < 24 || !TOKEN_CHARACTERS.test(value)) return false;
  if (UUID_PATTERN.test(value) || SLUG_PATTERN.test(value)) return false;
  if (HEX_PATTERN.test(value)) return true;
  const classes = [/[a-z]/u, /[A-Z]/u, /\d/u, /[_\-.~+/=]/u].filter((check) => check.test(value));
  if (classes.length >= 3) return true;
  return /^[A-Za-z0-9]+$/u.test(value) && isBase36Token(value);
}

/**
 * Lower-case base36 ids have two character classes, so the class count above misses them. A run
 * of letters and digits with no separators is a token when its digits and letters alternate six
 * or more times, or when digits are a fifth to four fifths of it. A word with a digit or two,
 * such as `installation2026extensionguide`, stays readable.
 */
function isBase36Token(value: string): boolean {
  const switches = value.split(/(?<=\d)(?=\D)|(?<=\D)(?=\d)/u).length - 1;
  const share = value.replace(/\D/gu, "").length / value.length;
  return switches >= 6 || (share >= 0.2 && share <= 0.8);
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/** The text, or the redaction marker when its decoded form is a token. */
function redactToken(text: string): string {
  return looksLikeToken(safeDecode(text)) ? REDACTED : text;
}

/**
 * A `name=value` parameter (query, fragment or matrix) or a bare piece. A secret name redacts the
 * value; a value that is an http(s) URL is scrubbed in turn and re-encoded; a token-shaped value
 * is redacted. The text is kept as written, so `+` and existing escapes survive.
 */
function scrubAssignment(part: string, depth: number): string {
  const separator = part.indexOf("=");
  if (separator < 0) return scrubPath(part, depth);
  const value = part.slice(separator + 1);
  if (!value) return part;
  const head = part.slice(0, separator + 1);
  if (SECRET_PARAM_NAMES.has(normalizeName(safeDecode(part.slice(0, separator))))) {
    return `${head}${REDACTED}`;
  }
  const decoded = safeDecode(value);
  const nested = scrubNestedUrl(decoded, depth);
  if (nested !== undefined) return `${head}${nested}`;
  return looksLikeToken(decoded) ? `${head}${REDACTED}` : part;
}

/** The scrubbed form of a parameter value that is an http(s) URL, or undefined when it is not one or is unchanged. */
function scrubNestedUrl(decoded: string, depth: number): string | undefined {
  if (!/^https?:\/\//iu.test(decoded)) return undefined;
  if (depth >= MAX_NESTED_URLS) return REDACTED;
  const scrubbed = scrubUrlAt(decoded, depth + 1);
  return scrubbed === decoded ? undefined : encodeURIComponent(scrubbed);
}

/** One path segment. Pieces after a `;` are matrix parameters and are checked like query parameters. */
function scrubPathSegment(segment: string, depth: number): string {
  return segment
    .split(";")
    .map((piece, index) =>
      index > 0 && piece.includes("=") ? scrubAssignment(piece, depth) : redactToken(piece),
    )
    .join(";");
}

/** A `/`-separated path. A hashed build asset in the final segment is kept as it is. */
function scrubPath(path: string, depth: number): string {
  const segments = path.split("/");
  const last = segments.length - 1;
  return segments
    .map((segment, index) =>
      index === last && HASHED_ASSET_PATTERN.test(segment)
        ? segment
        : scrubPathSegment(segment, depth),
    )
    .join("/");
}

/** An `&`-separated list of parameters. */
function scrubParams(params: string, depth: number): string {
  return params
    .split("&")
    .map((part) => scrubAssignment(part, depth))
    .join("&");
}

/**
 * A fragment, which may be a route with its own query (`/auth/callback?code=...`). Both sides of
 * the last `?` are scrubbed as parameter lists, so the route's own segments are checked too.
 */
function scrubFragment(fragment: string, depth: number): string {
  const question = fragment.lastIndexOf("?");
  if (question < 0) return scrubParams(fragment, depth);
  return `${scrubParams(fragment.slice(0, question), depth)}?${scrubParams(fragment.slice(question + 1), depth)}`;
}

function scrubUrlAt(url: string, depth: number): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return scrubSecrets(url);
  }
  // Only URLs with an authority get the slashes back; `mailto:` and similar have none.
  const slashes = parsed.href.startsWith(`${parsed.protocol}//`) ? "//" : "";
  let userinfo = "";
  if (parsed.password) userinfo = `${parsed.username}:${REDACTED}@`;
  else if (parsed.username) userinfo = `${parsed.username}@`;
  const path = scrubPath(parsed.pathname, depth);
  const search = parsed.search ? `?${scrubParams(parsed.search.slice(1), depth)}` : "";
  const hash = parsed.hash ? `#${scrubFragment(parsed.hash.slice(1), depth)}` : "";
  return scrubSecrets(
    `${parsed.protocol}${slashes}${userinfo}${parsed.host}${path}${search}${hash}`,
  );
}

/**
 * A URL that is safe to log or show a model: the password in its userinfo, the values of
 * credential-named parameters, and any path segment, matrix parameter or parameter value shaped
 * like a token are replaced. Fragment routes (`#/route?name=value`) are scrubbed too, and a
 * parameter value that is itself an http(s) URL is scrubbed up to three levels deep. The rest is
 * written out again by hand, so the markers are not percent-encoded.
 *
 * Known limitation: a short path code (under 24 characters), such as `/r/Xk29fLm0`, cannot be
 * told apart from an ordinary path word by its shape, so it stays readable. Secret-named
 * parameters are redacted whatever their value.
 */
export function scrubUrl(url: string): string {
  return scrubUrlAt(url, 0);
}
