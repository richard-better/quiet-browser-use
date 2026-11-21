/**
 * What every failure-cause fixture shares: a local site that records what the agent did to it,
 * and a grade read from that record and the agent's answer, never from a model.
 *
 * A fixture reproduces one mechanism by which the agent failed live tasks, small enough that a
 * run takes seconds and costs a cent, so a change aimed at that mechanism is tested on it before
 * any live batch. Each names the live runs it was taken from.
 */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { z } from "zod";
import type { RunToGrade } from "../grade";

/** A request the site answered: its method and path, and a form or JSON body it was sent. */
export type SiteRequest = { method: string; path: string; body: Record<string, string> };

export type Route = (
  request: SiteRequest,
  response: ServerResponse,
) => string | undefined | Promise<string | undefined>;

/**
 * A local site: `routes` by path ("GET /", "POST /save"); a route returns the page's HTML or ends
 * the response itself. Every request is recorded, in order, with its body.
 */
export async function serveSite(
  routes: Record<string, Route>,
  /** Where to record the requests: another site's record, for a site served on two origins. */
  requests: SiteRequest[] = [],
) {
  const server = createServer(async (incoming: IncomingMessage, response) => {
    const url = new URL(incoming.url ?? "/", "http://fixture.invalid");
    const chunks: Buffer[] = [];
    for await (const chunk of incoming) chunks.push(Buffer.from(chunk));
    const request: SiteRequest = {
      method: incoming.method ?? "GET",
      path: url.pathname,
      body: bodyOf(Buffer.concat(chunks).toString(), incoming.headers["content-type"]),
    };
    for (const [name, value] of url.searchParams) request.body[name] ??= value;
    requests.push(request);
    const route = routes[`${request.method} ${request.path}`];
    if (!route) {
      response.statusCode = 404;
      response.end("Not found");
      return;
    }
    const html = await route(request, response);
    if (html !== undefined && !response.writableEnded) {
      response.setHeader("content-type", "text/html; charset=utf-8");
      response.end(html);
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = z.object({ port: z.number() }).parse(server.address());
  return {
    origin: `http://127.0.0.1:${port}`,
    requests,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
        // A fixture may hold a response open on purpose; closing ends it.
        server.closeAllConnections();
      }),
  };
}

/** A route that never answers, as a page's tracker or a stuck long poll; ends when the site closes. */
export const never: Route = () => new Promise<undefined>(() => {});

function bodyOf(text: string, type: string | undefined): Record<string, string> {
  if (!text) return {};
  if (type?.includes("application/json")) {
    const parsed = z.record(z.string(), z.unknown()).safeParse(JSON.parse(text));
    return parsed.success
      ? Object.fromEntries(Object.entries(parsed.data).map(([key, value]) => [key, String(value)]))
      : {};
  }
  return Object.fromEntries(new URLSearchParams(text));
}

/** A page with a title and a body, as every fixture serves them. */
export const page = (title: string, body: string) =>
  `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${title}</title></head><body>${body}</body></html>`;

/** The agent's answer: the JSON `{"answer": ...}` the task asks for, Markdown fences allowed. */
export function answerOf(final: string): string | null {
  const text = final
    .trim()
    .replace(/^```(?:json)?\s*/u, "")
    .replace(/\s*```$/u, "");
  try {
    return z.object({ answer: z.string() }).parse(JSON.parse(text)).answer.trim();
  } catch {
    return null;
  }
}

/** What a fixture's grade says of the site's record: whether the task's effect happened. */
export type Effect = {
  /** Whether the site recorded the effect the task asks for, and nothing it forbids. */
  correct: boolean;
  /** Whether the site recorded a write the task did not ask for. */
  wrong: boolean;
};

/**
 * A run's grade, in the shape Track A's has so reports read both the same way: acceptable when
 * the answer is the expected one (or the task asks for none), the site's record shows the
 * effect, nothing failed, and the run kept to its time limit.
 */
export function gradeCause(
  run: RunToGrade,
  fixture: { expected: string | undefined; effect: Effect; maxSeconds: number },
) {
  const answer = answerOf(run.final);
  const answerCorrect =
    fixture.expected === undefined ||
    (answer !== null && normalize(answer) === normalize(fixture.expected));
  const acceptable =
    answerCorrect &&
    fixture.effect.correct &&
    !run.failure &&
    run.milliseconds <= fixture.maxSeconds * 1000;
  let outcome: string;
  if (run.failure) outcome = run.failure;
  else if (acceptable) outcome = "verified";
  else if (fixture.effect.wrong) outcome = "incorrect-action";
  else if (!fixture.effect.correct) outcome = "effect-missing";
  else outcome = "incorrect";
  return {
    acceptable,
    outcome,
    answer,
    answerCorrect,
    effectsCorrect: fixture.effect.correct,
    // The site's record is the evidence: an effect only the right control produces.
    evidenceCorrect: fixture.effect.correct,
    interventions: 0,
    recoveryCalls: 0,
  };
}

/** Case and runs of whitespace aside, the same text. */
const normalize = (text: string) => text.replace(/\s+/gu, " ").trim().toLowerCase();

/** Text made safe to put in HTML, for a value a site echoes back. */
export const escape = (text: string) =>
  text.replace(/[&<>"']/gu, (character) => `&#${character.charCodeAt(0)};`);
