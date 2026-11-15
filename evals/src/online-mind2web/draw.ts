/**
 * Draws the Online-Mind2Web suite's tasks and writes `evals/online-mind2web/selection.json`.
 * No model is called; each drawn task's start page is loaded once, headless, to check that it is
 * reachable without a bot check (`preflight.ts`).
 *
 * ```sh
 * mise exec -- bun evals/src/online-mind2web/draw.ts --dataset=<Online_Mind2Web.json>
 * ```
 *
 * The rule, recorded in the file it writes:
 * - Leave out every task of the Quiet monorepo's Online-Mind2Web selection
 *   (`packages/browser/evals/datasets/online-mind2web-40.json`), by its id before any update
 *   suffix, and every other task on those tasks' sites: Quiet's browser was hill-climbed on them.
 * - Shuffle the rest with a seeded generator, then walk the order and take a task when its
 *   level's quota is not yet full, no task of its site is taken, and its start page loads
 *   without a bot check. The quotas follow the dataset's levels (80 easy, 141 medium, 79 hard of
 *   300), scaled to 30 tasks.
 */
import { readFile, writeFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { chromium } from "patchright";
import { z } from "zod";
import { siteOf } from "./blocking";
import { gitBlobId, SELECTION_PATH, taskRecord, type Selection } from "./dataset";
import { preflight } from "./preflight";

const EXCLUDED_FROM = "packages/browser/evals/datasets/online-mind2web-40.json";
const ROOT = new URL("../../../", import.meta.url).pathname;

const { values } = parseArgs({
  options: {
    dataset: { type: "string" },
    seed: { type: "string", default: "20261115" },
    easy: { type: "string", default: "8" },
    medium: { type: "string", default: "14" },
    hard: { type: "string", default: "8" },
    out: { type: "string", default: SELECTION_PATH },
  },
  strict: true,
});
if (!values.dataset) throw new Error("Pass --dataset=<Online_Mind2Web.json>.");

/** mulberry32: a small seeded generator, so the draw is the same on every machine. */
function seededRandom(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

const bytes = await readFile(values.dataset);
const records = z.array(taskRecord).parse(JSON.parse(bytes.toString("utf8")));
const baseId = (id: string) => id.split("_")[0]!;
const excludedIds = new Set(
  z
    .object({ tasks: z.array(z.object({ task_id: z.string() })) })
    .parse(JSON.parse(await readFile(`${ROOT}${EXCLUDED_FROM}`, "utf8")))
    .tasks.map((task) => baseId(task.task_id)),
);
const excludedSites = new Set(
  records
    .filter((record) => excludedIds.has(baseId(record.task_id)))
    .map((record) => siteOf(record.website)!),
);

const seed = Number(values.seed);
const random = seededRandom(seed);
const order = records.toSorted((a, b) => a.task_id.localeCompare(b.task_id));
for (let index = order.length - 1; index > 0; index--) {
  const other = Math.floor(random() * (index + 1));
  [order[index], order[other]] = [order[other]!, order[index]!];
}

const quota = {
  easy: Number(values.easy),
  medium: Number(values.medium),
  hard: Number(values.hard),
};
const taken: Selection["tasks"] = [];
const passedOver: Selection["passedOver"] = [];
const sites = new Set<string>();
const browser = await chromium.launch({ headless: true });
try {
  for (const record of order) {
    const site = siteOf(record.website)!;
    if (excludedIds.has(baseId(record.task_id)) || excludedSites.has(site)) continue;
    if (taken.filter((task) => task.level === record.level).length >= quota[record.level]) continue;
    if (sites.has(site)) continue;
    const check = await preflight(record.website, browser);
    const summary = {
      reachable: check.reachable,
      ...(check.look?.status === undefined ? {} : { status: check.look.status }),
      ...(check.look?.title ? { title: check.look.title.slice(0, 120) } : {}),
      ...(check.challenge ? { challenge: check.challenge } : {}),
      ...(check.error ? { error: check.error.split("\n")[0]!.slice(0, 200) } : {}),
    };
    console.error(
      JSON.stringify({ task_id: record.task_id, level: record.level, site, ...summary }),
    );
    if (!check.reachable || check.challenge) {
      passedOver.push({
        task_id: record.task_id,
        reason: check.challenge
          ? `bot check on the start page: ${check.challenge}`
          : `start page unreachable: ${summary.error ?? `status ${summary.status}`}`,
      });
      continue;
    }
    sites.add(site);
    taken.push({ task_id: record.task_id, level: record.level, site, preflight: summary });
    if (taken.length === quota.easy + quota.medium + quota.hard) break;
  }
} finally {
  await browser.close();
}

const selection: Selection = {
  source: {
    dataset: "osunlp/Online-Mind2Web",
    url: "https://huggingface.co/datasets/osunlp/Online-Mind2Web",
    revision: "eacad896a84dc5b65e29b0b06e4699ab0544d701",
    file: "Online_Mind2Web.json",
    gitBlob: gitBlobId(bytes),
    licence:
      "CC BY 4.0 (dataset); the judge's code is MIT (github.com/OSU-NLP-Group/Online-Mind2Web)",
    citation: [
      "Xue et al., An Illusion of Progress? Assessing the Current State of Web Agents, arXiv:2504.01382, 2025",
      "Deng et al., Mind2Web: Towards a Generalist Agent for the Web, NeurIPS 2023",
    ],
  },
  drawn: new Date().toISOString().slice(0, 10),
  seed,
  rule: `Left out the ${excludedIds.size} tasks of ${EXCLUDED_FROM} (by id before any update suffix) and every task on their ${excludedSites.size} sites, where Quiet's browser was hill-climbed. Shuffled the rest with mulberry32(seed) from task-id order, then took tasks in that order while their level's quota was open, their site was not yet taken, and their start page loaded headless with no bot check (one load, no model).`,
  perLevel: quota,
  excluded: { from: EXCLUDED_FROM, taskIds: excludedIds.size, sites: [...excludedSites].sort() },
  tasks: taken,
  passedOver,
};
const total = quota.easy + quota.medium + quota.hard;
if (taken.length !== total)
  throw new Error(`Only ${taken.length} of ${total} tasks qualified; nothing written.`);
await writeFile(values.out, JSON.stringify(selection, null, 2) + "\n");
console.log(`Wrote ${taken.length} tasks to ${values.out}.`);
