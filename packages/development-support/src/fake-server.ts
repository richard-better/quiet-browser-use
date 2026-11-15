/** Fake HTTP servers for tests, which answer only the requests they fake. */

type FakeMethod = "DELETE" | "GET" | "PATCH" | "POST" | "PUT";

/** A method and path a fake answers, as `POST /v1/chat/completions`. A final `*` matches any rest. */
export type FakeRoute = `${FakeMethod} /${string}`;

type FakeServerOptions = {
  /** Reuse only a port reserved by this test when exercising listener replacement. */
  port?: number;
  fetch(request: Request): Response | Promise<Response>;
  idleTimeout?: number;
};

/** Whether a fake that answers `routes` answers this method and URL, whose path may be relative. */
export function matchesFakeRoute(routes: readonly FakeRoute[], method: string, url: string) {
  const { pathname } = new URL(url, "http://fake.test");
  return routes.some((route) => {
    const space = route.indexOf(" ");
    if (route.slice(0, space) !== method) return false;
    const path = route.slice(space + 1);
    return path.endsWith("*") ? pathname.startsWith(path.slice(0, -1)) : pathname === path;
  });
}

/**
 * Serves a fake on a loopback port the system lends, and sends a 404 to any request outside
 * `routes` before the fake sees it. A client elsewhere on the machine may still be calling that
 * port, such as a simulator's app looking for its Metro bundler with `GET /message?role=ios`, and
 * a fake must not read that call as one of the requests its test scripts or counts.
 */
export function serveFake(routes: readonly FakeRoute[], options: FakeServerOptions) {
  return Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    ...options,
    fetch(request) {
      return matchesFakeRoute(routes, request.method, request.url)
        ? options.fetch(request)
        : new Response("Not found", { status: 404 });
    },
  });
}
