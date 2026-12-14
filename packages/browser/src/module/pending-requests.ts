import type { Request } from "patchright";
import type { Scrubber } from "../scrubber";
import { endpoint } from "./failed-requests";

const MOST_REPORTED = 3;

/**
 * The requests a page was still waiting on, newest last, at most a few and each once. A request
 * open longer than `stillFor` is a long poll or a stream, which the page shows nothing more for
 * when it ends.
 */
export function pendingRequestLines(
  pending: ReadonlyMap<Request, number>,
  scrubber: Scrubber,
  now: number,
  stillFor: number,
) {
  const lines = new Set<string>();
  for (const [request, began] of pending)
    if (now - began < stillFor) lines.add(endpoint(request, scrubber));
  return [...lines].slice(-MOST_REPORTED);
}
