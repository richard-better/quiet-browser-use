export function flightPage(raw: string) {
  const url = URL.parse(raw);
  return (
    !!url &&
    !url.username &&
    !url.password &&
    url.origin === "https://www.google.com" &&
    /^\/travel\/flights(?:\/search)?\/?$/.test(url.pathname)
  );
}
export function navigationAllowed(raw: string) {
  const url = URL.parse(raw);
  if (!url || url.username || url.password) return false;
  if (flightPage(raw)) return true;
  if (url.origin === "https://consent.google.com") {
    const targets = url.searchParams.getAll("continue");
    return targets.length === 0 || (targets.length === 1 && flightPage(targets[0]!));
  }
  if (
    url.origin !== "https://www.google.com" ||
    url.pathname !== "/sgsync" ||
    url.searchParams.get("sg_fe") !== "flights"
  )
    return false;
  const targets = url.searchParams.getAll("url");
  return targets.length === 1 && flightPage(targets[0]!);
}

import type { BrowserContext, Request } from "patchright";
export async function restrictFlights(context: BrowserContext, record: (event: object) => void) {
  function log(req: Request, info: object) {
    const { hostname, pathname } = new URL(req.url());
    record({
      type: "network",
      hostname,
      pathname: pathname.slice(0, 120),
      resource: req.resourceType(),
      ...info,
    });
  }
  context.on("requestfailed", (req) => log(req, { failure: req.failure()?.errorText }));
  context.on("response", (res) => {
    const req = res.request();
    if (
      req.isNavigationRequest() ||
      res.status() >= 400 ||
      ["xhr", "fetch"].includes(req.resourceType())
    )
      log(req, { status: res.status(), contentType: res.headers()["content-type"]?.split(";")[0] });
  });
  await context.route("**/*", async (route) => {
    const req = route.request();
    if (
      req.isNavigationRequest() &&
      !req.frame().parentFrame() &&
      !(
        flightPage(req.url()) ||
        (req.method() === "GET" && navigationAllowed(req.url())) ||
        (new URL(req.url()).origin === "https://consent.google.com" && navigationAllowed(req.url()))
      )
    ) {
      log(req, { blocked: true });
      return route.abort();
    }
    return route.fallback();
  });
}
