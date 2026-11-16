import { test } from "node:test";
import assert from "node:assert/strict";
import type { BrowserInput, BrowserResult } from "@quietlabs/browser-contract";
import type { ModelMessage } from "ai";
import { collapseSupersededPages, SUPERSEDED } from "./page-history";
import { browserToolSet } from "./tool-journey";

/** The history of a run whose tools returned `results` in turn, as the loop sends it. */
async function history(results: { name: string; input: BrowserInput; result: BrowserResult }[]) {
  let next = 0;
  const { tools, endTurn } = browserToolSet({
    trace: [],
    identities: ["temporary"],
    browser: { execute: async () => results[next++]!.result },
  });
  const messages: ModelMessage[] = [{ role: "user", content: "Find the policy." }];
  for (const [index, { name, input }] of results.entries()) {
    const tool = tools[name]!;
    const output: unknown = await tool.execute!(input, {
      toolCallId: `c${index}`,
      messages: [],
      context: undefined,
    });
    endTurn();
    messages.push({
      role: "tool",
      content: [
        {
          type: "tool-result",
          toolCallId: `c${index}`,
          toolName: name,
          output: await tool.toModelOutput!({ toolCallId: `c${index}`, input, output }),
        },
      ],
    });
  }
  return messages;
}

const observed = (id: string, text: string, extra: object = {}, tab = "tab-1") => ({
  name: "browser_observe",
  input: { tab },
  result: {
    status: "succeeded" as const,
    tab,
    observation: { id, url: "http://127.0.0.1/", title: "article", text, elements: [], ...extra },
  },
});

/** Each tool result's page text as the request carries it. */
const texts = (messages: ModelMessage[]) =>
  messages.flatMap((message) =>
    message.role === "tool"
      ? message.content.flatMap((part) => {
          if (part.type !== "tool-result") return [];
          const value =
            part.output.type === "json"
              ? part.output.value
              : part.output.type === "content" && part.output.value[0]?.type === "text"
                ? JSON.parse(part.output.value[0].text)
                : undefined;
          return [(value as { observation?: { text?: string } })?.observation?.text];
        })
      : [],
  );

const article = "- paragraph: Introduction and unrelated policy history.\n".repeat(800);

test("a long page leaves the request once a later observation supersedes it", async () => {
  const opened = await history([observed("open", article)]);
  assert.deepEqual(texts(collapseSupersededPages(opened)), [article]);
  const searched = await history([
    observed("open", article),
    observed("search", "- paragraph: Cancel within 21 days. Reference REF-710."),
  ]);
  assert.deepEqual(texts(collapseSupersededPages(searched)), [
    SUPERSEDED,
    "- paragraph: Cancel within 21 days. Reference REF-710.",
  ]);
  // The history the loop keeps is untouched.
  assert.deepEqual(texts(searched), [
    article,
    "- paragraph: Cancel within 21 days. Reference REF-710.",
  ]);
});

test("a page leaves at the next observation of its tab, however small the pages", async () => {
  // Two ordinary pages, far under any budget: the first leaves as soon as the second arrives.
  const page = (name: string) => `- link "${name}" [ref=e1]:\n  - /url: /${name}\n`.repeat(150);
  const messages = await history([
    observed("list", page("list")),
    observed("detail", page("detail")),
  ]);
  assert.deepEqual(texts(collapseSupersededPages(messages)), [SUPERSEDED, page("detail")]);
});

test("another tab's page is not superseded by this tab's", async () => {
  const messages = await history([
    observed("results", article, {}, "tab-1"),
    observed("popup", article, {}, "tab-2"),
  ]);
  assert.deepEqual(texts(collapseSupersededPages(messages)), [article, article]);
});

test("each request repeats the previous one up to the page the newest supersedes", async () => {
  const steps = [
    observed("open", article),
    observed("a", '- button "Next"'),
    observed("b", '- button "Back"'),
    observed("detail", article.replaceAll("Introduction", "Details")),
    observed("c", '- button "Done"'),
  ];
  const requests: string[][] = [];
  for (let count = 1; count <= steps.length; count++)
    requests.push(
      collapseSupersededPages(await history(steps.slice(0, count))).map((message) =>
        JSON.stringify(message),
      ),
    );
  // Message 0 is the task, message n the nth observation. A request that supersedes a page
  // differs from the previous one from that page on, and only from there.
  const firstDifference = (later: string[], earlier: string[]) =>
    earlier.findIndex((message, at) => later[at] !== message);
  assert.deepEqual(
    requests.slice(1).map((request, at) => firstDifference(request, requests[at]!)),
    [1, -1, -1, 4],
  );
});

test("small pages stay, so each request begins with the whole previous one", async () => {
  const steps = Array.from({ length: 6 }, (_, at) => observed(`o${at}`, `- button "Step ${at}"`));
  let previous: string[] = [];
  for (let count = 1; count <= steps.length; count++) {
    const request = collapseSupersededPages(await history(steps.slice(0, count))).map((message) =>
      JSON.stringify(message),
    );
    assert.deepEqual(request.slice(0, previous.length), previous);
    previous = request;
  }
});

test("a page that a later observation's text is unchanged from keeps its text", async () => {
  const messages = await history([
    observed("open", article),
    observed("again", article, { textUnchangedFrom: "open" }),
  ]);
  // The later observation shows no text of its own, so the page it points to stays.
  assert.deepEqual(texts(collapseSupersededPages(messages)), [article, undefined]);
});

test("a superseded page beside a screenshot is left out and the image stays", async () => {
  const messages = await history([
    {
      ...observed("shot", article, {
        screenshot: { id: "s1", mimeType: "image/jpeg", data: "AAAA", width: 1, height: 1 },
      }),
      input: { tab: "tab-1", screenshot: true },
    },
    observed("search", "- heading: Policy details"),
  ]);
  const request = collapseSupersededPages(messages);
  assert.deepEqual(texts(request), [SUPERSEDED, "- heading: Policy details"]);
  const first = request[1]!;
  const part = first.role === "tool" ? first.content[0] : undefined;
  assert.ok(part?.type === "tool-result");
  const { output } = part;
  assert.ok(output.type === "content");
  assert.deepEqual(output.value[1], {
    type: "file",
    mediaType: "image/jpeg",
    data: { type: "data", data: "AAAA" },
  });
});
