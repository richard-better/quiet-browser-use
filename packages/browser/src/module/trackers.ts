/**
 * Hosts that only count visits and serve ads. Their requests never change what a page shows in
 * answer to an action, yet they run all the time: loading the 24 Online-Mind2Web start pages,
 * nearly every request still open a second after the document was parsed went to one of these.
 */
const TRACKER_HOSTS = [
  "google-analytics.com",
  "analytics.google.com",
  "googletagmanager.com",
  "doubleclick.net",
  "googlesyndication.com",
  "googleadservices.com",
  "adservice.google.com",
  "connect.facebook.net",
  "bat.bing.com",
  "clarity.ms",
  "hotjar.com",
  "hotjar.io",
  "snap.licdn.com",
  "px.ads.linkedin.com",
  "redditstatic.com",
  "ads-twitter.com",
  "analytics.tiktok.com",
  "go-mpulse.net",
  "akstat.io",
  "nr-data.net",
  "scorecardresearch.com",
  "quantserve.com",
  "criteo.com",
  "criteo.net",
  "taboola.com",
  "outbrain.com",
  "adnxs.com",
  "rubiconproject.com",
  "pubmatic.com",
  "amazon-adsystem.com",
  "adsrvr.org",
  "ad-delivery.net",
  "btloader.com",
  "demdex.net",
  "omtrdc.net",
  "zoominfo.com",
  "creativecdn.com",
];

/** Whether a request goes to a host that only counts visits or serves ads. */
export function isTrackerRequest(url: string) {
  let host: string;
  try {
    host = new URL(url).hostname;
  } catch {
    return false;
  }
  return TRACKER_HOSTS.some((tracker) => host === tracker || host.endsWith(`.${tracker}`));
}
