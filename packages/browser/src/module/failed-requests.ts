import type { Request } from "patchright";
import type { Scrubber } from "../scrubber";

/** Requests a page's content is fetched by; a failed image or script says less about its data. */
const BACKEND_REQUESTS = new Set(["fetch", "xhr"]);
/** Refused or rate limited: the site turned the request away. Plain 4xx answers are often normal. */
const REFUSED_STATUSES = new Set([403, 429]);
/** Quiet's own ad blocking and requests the page gave up on are not failures of the site. */
const IGNORED_ERRORS = new Set(["net::ERR_ABORTED", "net::ERR_BLOCKED_BY_CLIENT"]);
const MOST_REPORTED = 5;

/** A request as a model reads it: its method and scrubbed address, without the query. */
export function endpoint(request: Request, scrubber: Scrubber) {
  const url = new URL(request.url());
  return `${request.method()} ${scrubber.scrubUrl(url.origin + url.pathname)}`;
}

/** Keeps a refused or failed answer by endpoint; an endpoint that then answers well is dropped. */
export function recordResponse(
  failed: Map<string, string>,
  request: Request,
  status: number,
  scrubber: Scrubber,
) {
  if (!BACKEND_REQUESTS.has(request.resourceType())) return;
  if (status >= 500 || REFUSED_STATUSES.has(status))
    failed.set(endpoint(request, scrubber), `HTTP ${status}`);
  else failed.delete(endpoint(request, scrubber));
}

/** Keeps the network error of a request that never got an answer, by endpoint. */
export function recordNetworkError(
  failed: Map<string, string>,
  request: Request,
  error: string | undefined,
  scrubber: Scrubber,
) {
  if (!BACKEND_REQUESTS.has(request.resourceType())) return;
  if (error && !IGNORED_ERRORS.has(error)) failed.set(endpoint(request, scrubber), error);
}

/** The failures a model reads, at most a few, newest kept. */
export function failedRequestLines(failed: ReadonlyMap<string, string>) {
  return [...failed]
    .slice(-MOST_REPORTED)
    .map(([requested, outcome]) => `${requested}: ${outcome}`);
}
