/**
 * What the model reads of a page on its first look, and how big it is: the `browser_observe` text
 * of every part of the Track-A fixtures, the failure-cause fixtures and a few live pages, as the
 * `quiet` arm presents it. A change to the observation is measured with it before and after.
 *
 *   mise exec -- bun --no-env-file evals/src/observation-size.ts [--offline] [--only=<name>,...]
 *     [--dump=<directory>] [--json=<file>]
 *
 * `--dump` writes each page's parts as `<name>.txt`; `--json` writes the table. Live pages are
 * read as they are today, so compare runs taken minutes apart, not days.
 */
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { BrowserModelContext, type BrowserResult } from "@quietlabs/browser-contract";
import { startTestBrowserService } from "@quietlabs/browser/testing/service";
import { CAUSES } from "./causes";
import { taskSchema, trackAFixture } from "./track-a/fixture";
import dataset from "../datasets/track-a.json" with { type: "json" };

const LIVE = {
  hn: "https://news.ycombinator.com/",
  wikipedia: "https://en.wikipedia.org/wiki/Budapest",
  github: "https://github.com/microsoft/playwright",
  books: "https://books.toscrape.com/",
  bbc: "https://www.bbc.com/news",
};

const { values } = parseArgs({
  options: {
    offline: { type: "boolean", default: false },
    only: { type: "string" },
    dump: { type: "string" },
    json: { type: "string" },
  },
});
const only = values.only?.split(",");

type Site = { name: string; url: string; close?: () => Promise<void> };

async function* sites(): AsyncGenerator<Site> {
  const families = new Set<string>();
  for (const task of taskSchema.array().parse(dataset.tasks)) {
    if (families.has(task.family)) continue;
    families.add(task.family);
    const fixture = await trackAFixture(task);
    yield { name: `track-a/${task.family}`, url: fixture.origin, close: fixture.close };
  }
  for (const cause of CAUSES) {
    const started = await cause.start();
    yield { name: `causes/${cause.name}`, url: started.site.origin, close: started.site.close };
  }
  if (!values.offline)
    for (const [name, url] of Object.entries(LIVE)) yield { name: `live/${name}`, url };
}

/** Lines that are only a wrapper: no name, value or text of their own, whatever they carry. */
const WRAPPER =
  /^\s*- (generic|group|none|presentation|table|rowgroup|row|cell|list|listitem)( \[[^\]]*\])*:?$/u;

type Row = {
  name: string;
  parts: number;
  firstChars: number;
  firstLines: number;
  totalChars: number;
  totalLines: number;
  presentedChars: number;
  wrappers: number;
  urls: number;
  cursors: number;
  /** Where the first dialog line is: part and line within it. */
  dialog?: string;
  error?: string;
};

const directory = await mkdtemp(join(tmpdir(), "observation-size-"));
const service = await startTestBrowserService({
  stateDirectory: directory,
  identities: ["temporary"],
  headless: true,
});
const rows: Row[] = [];
try {
  if (values.dump) await mkdir(values.dump, { recursive: true });
  for await (const site of sites()) {
    if (only && !only.some((name) => site.name.includes(name))) {
      await site.close?.();
      continue;
    }
    const browser = service.capability("observation-size");
    try {
      const context = new BrowserModelContext();
      const opened = await browser.execute("browser_open", {
        url: site.url,
        identity: "temporary",
      });
      if (!opened.tab || !opened.observation) throw new Error(opened.message ?? opened.status);
      const presented = context.present(opened);
      const texts: string[] = [];
      let result: BrowserResult = opened;
      for (;;) {
        const observation = result.observation;
        if (!observation) throw new Error(result.message ?? result.status);
        texts.push(observation.text);
        if (observation.nextPage === undefined) break;
        result = await browser.execute("browser_observe", {
          tab: opened.tab,
          page: observation.nextPage,
        });
      }
      const all = texts.join("\n");
      const lines = all.split("\n");
      let dialog: string | undefined;
      texts.some((text, part) => {
        const at = text.split("\n").findIndex((line) => /^\s*- (alertdialog|dialog)\b/u.test(line));
        if (at !== -1) dialog = `${part}:${at + 1}`;
        return at !== -1;
      });
      rows.push({
        name: site.name,
        parts: texts.length,
        firstChars: texts[0]!.length,
        firstLines: texts[0]!.split("\n").length,
        totalChars: all.length,
        totalLines: lines.length,
        presentedChars: JSON.stringify(presented).length,
        wrappers: lines.filter((line) => WRAPPER.test(line)).length,
        urls: lines.filter((line) => /^\s*- \/url:/u.test(line)).length,
        cursors: lines.filter((line) => line.includes("[cursor=pointer]")).length,
        dialog,
      });
      if (values.dump)
        await writeFile(
          join(values.dump, `${site.name.replace("/", "-")}.txt`),
          texts.map((text, part) => `=== part ${part}\n${text}`).join("\n"),
        );
    } catch (error) {
      rows.push({
        name: site.name,
        parts: 0,
        firstChars: 0,
        firstLines: 0,
        totalChars: 0,
        totalLines: 0,
        presentedChars: 0,
        wrappers: 0,
        urls: 0,
        cursors: 0,
        error: error instanceof Error ? error.message : String(error),
      });
    } finally {
      await browser.finish().catch(() => {});
      await site.close?.();
    }
  }
} finally {
  await service.close();
  await rm(directory, { recursive: true, force: true });
}

const columns = [
  "name",
  "parts",
  "firstChars",
  "firstLines",
  "totalChars",
  "totalLines",
  "presentedChars",
  "wrappers",
  "urls",
  "cursors",
  "dialog",
] as const;
console.log(`| ${columns.join(" | ")} |`);
console.log(`|${columns.map(() => "---").join("|")}|`);
for (const row of rows)
  console.log(
    `| ${columns.map((column) => (column === "name" && row.error ? `${row.name} (${row.error})` : (row[column] ?? ""))).join(" | ")} |`,
  );
if (values.json) await writeFile(values.json, JSON.stringify(rows, null, 2));
