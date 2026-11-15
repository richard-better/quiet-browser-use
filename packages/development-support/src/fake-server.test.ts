import { afterEach, expect, test } from "bun:test";
import { matchesFakeRoute, serveFake } from "./fake-server";

const servers: ReturnType<typeof serveFake>[] = [];
afterEach(() => {
  for (const server of servers.splice(0)) void server.stop(true);
});

function completionsFake() {
  const bodies: unknown[] = [];
  const server = serveFake(["POST /v1/chat/completions", "POST /runs/*"], {
    async fetch(request) {
      bodies.push(await request.json());
      return Response.json({ answered: true });
    },
  });
  servers.push(server);
  return { server, bodies };
}

test("a simulator app's call for its bundler gets a 404 and never reaches the fake", async () => {
  const { server, bodies } = completionsFake();

  const stray = await fetch(new URL("/message?role=ios", server.url));

  expect(stray.status).toBe(404);
  expect(bodies).toEqual([]);
});

test("a fake's own request reaches it with its body", async () => {
  const { server, bodies } = completionsFake();

  const answer = await fetch(new URL("/v1/chat/completions", server.url), {
    method: "POST",
    body: JSON.stringify({ model: "fixture" }),
  });

  expect(answer.status).toBe(200);
  expect(await answer.json()).toEqual({ answered: true });
  expect(bodies).toEqual([{ model: "fixture" }]);
});

test("a route needs both its method and its path", () => {
  const routes = ["POST /v1/chat/completions", "POST /runs/*"] as const;

  expect(matchesFakeRoute(routes, "GET", "/v1/chat/completions")).toBe(false);
  expect(matchesFakeRoute(routes, "POST", "/symbolicate")).toBe(false);
  expect(matchesFakeRoute(routes, "POST", "/v1/chat/completions/more")).toBe(false);
  expect(matchesFakeRoute(routes, "POST", "/runs")).toBe(false);
  expect(matchesFakeRoute(routes, "POST", "/runs/1/tools?x=1")).toBe(true);
  expect(matchesFakeRoute(routes, "POST", "http://127.0.0.1:1/v1/chat/completions")).toBe(true);
});
