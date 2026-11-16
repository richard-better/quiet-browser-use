/**
 * What the browser scrubs before a page's request reaches anything it reports: the endpoints of
 * failed requests a model reads, and the URLs and header values of the network log kept as failure
 * evidence. A host with its own redaction rules passes its scrubber to `startBrowser`; without
 * one the browser uses `defaultScrubber`.
 */
export type Scrubber = {
  /** The URL with every credential it carries (userinfo, secret parameters, token-shaped path segments) replaced. */
  scrubUrl(url: string): string;
  /** The text with every credential shape replaced. */
  scrubText(text: string): string;
};

export { defaultScrubber } from "./default";
