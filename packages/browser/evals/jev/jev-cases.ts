import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { z } from "zod";
import { ariaElements } from "@quietlabs/browser-contract";

export type JevBenchmarkCase = {
  id: string;
  website: string;
  prompt: string;
  kind: "fixture" | "usps" | "ups" | "akc";
  sourceTaskId?: string;
  diagnostic?: boolean;
};
export type JevEvidence = { url: string; text: string };
export type JevVerification = { passed: boolean; checks: Record<string, boolean> };
const verdict = (checks: Record<string, boolean>): JevVerification => ({
  passed: Object.values(checks).every(Boolean),
  checks,
});
const sources = {
  usps: "ce616721ce9aeda69890fbccb29677a6",
  ups: "92160852a6bbbc165cee4e14ab0b1d59",
  akc: "b3a7da968de13bbdcaed12ffe4993df6",
} as const;

/** Official task wording stays in the local dataset, following its redistribution terms. */
export async function liveJevCases(
  path = ".quiet/evaluations/datasets/online-mind2web-40.mirror.json",
): Promise<JevBenchmarkCase[]> {
  const rows = z
    .array(
      z.object({
        task_id: z.string(),
        website: z.url(),
        task_description: z.string(),
      }),
    )
    .parse(JSON.parse(await readFile(path, "utf8")));
  const cases = (["usps", "ups", "akc"] as const).map((kind) => {
    const id = sources[kind];
    const row = rows.find((item) => item.task_id === id);
    if (!row) throw new Error(`Missing benchmark task ${id} in ${path}`);
    return {
      id: `live-${kind}`,
      website: row.website,
      prompt: row.task_description,
      kind,
      sourceTaskId: id,
    };
  });
  const usps = cases[0]!;
  return [
    ...cases,
    {
      ...usps,
      id: "live-usps-homepage",
      diagnostic: true,
      prompt: `${usps.prompt} Start on the usps.com homepage and reach the tool through the site's own links and menus; do not type other addresses.`,
    },
    {
      ...usps,
      id: "live-usps-calculator",
      website: "https://postcalc.usps.com/",
      diagnostic: true,
    },
  ];
}

/** Conservative source-page checks. A model's DONE claim or answer is never evidence. */
export function verifyLiveJevCase(
  task: JevBenchmarkCase,
  page?: JevEvidence,
  history: JevEvidence[] = [],
): JevVerification {
  if (!page) return verdict({ observedResult: false });
  const url = URL.canParse(page.url) ? new URL(page.url) : undefined;
  const text = page.text;
  if (task.kind === "usps") {
    const date = url?.searchParams.get("mdt");
    const time = url?.searchParams.get("mdz");
    // The result encodes before-6am as 5:59. Verify the initially offered date and
    // earliest slot from an earlier observation rather than assuming the current date.
    const controls = history.flatMap((item) => ariaElements(item.text));
    const initialDate = controls.find(
      (control) =>
        control.role === "textbox" &&
        /(?:mailing date|date.*mail|date of mailing)/i.test(control.name),
    );
    const firstDate = Boolean(date && initialDate?.value === date);
    const earliestTime =
      time === "5:59" &&
      controls.some(
        (control) =>
          control.role === "combobox" &&
          /time/i.test(control.name) &&
          /before 6(?::00)?\s*a\.?m\.?/i.test(
            control.options.find((option) => !/select/i.test(option)) ?? "",
          ),
      );
    return verdict({
      officialResultPage:
        url?.hostname === "postcalc.usps.com" &&
        /\/Calculator\/(?:MailServices|Summary)$/i.test(url.pathname),
      originZip: url?.searchParams.get("oz") === "77449",
      destinationZip: url?.searchParams.get("dz") === "77084",
      largeFlatRateBox:
        url?.searchParams.get("m") === "12" && /large\s+flat[ -]rate\s+box/i.test(text),
      visiblePrice: /\$\s*\d+(?:,\d{3})*\.\d{2}/.test(text) && /Priority Mail/i.test(text),
      firstAvailableDate: firstDate,
      firstAvailableTime: earliestTime,
    });
  }
  if (task.kind === "ups")
    return verdict({
      officialSource: url?.hostname === "www.ups.com" || url?.hostname === "ups.com",
      flatRate: /(?:simple rate|flat[ -]rate)/i.test(text),
      mediumBoxPrice: /medium[^\n]{0,180}\$\s*\d+(?:\.\d{2})?/i.test(text),
      carrierComparison:
        /USPS/i.test(text) && /FedEx/i.test(text) && /(?:compar|versus|\bvs\b)/i.test(text),
    });
  if (task.kind === "akc")
    return verdict({
      officialComparison: Boolean(
        url && /(^|\.)akc\.org$/.test(url.hostname) && /compare/i.test(url.pathname),
      ),
      requestedBreeds: ["Afghan Hound", "Akita", "Azawakh"].every((breed) => text.includes(breed)),
      comparisonDetails:
        /height/i.test(text) && /weight/i.test(text) && /(?:life expectancy|lifespan)/i.test(text),
    });
  return verdict({ supportedTask: false });
}

const shipping = {
  country: "United States",
  from: "77449",
  to: "77084",
  date: "2030-10-15",
  time: "08:00",
  box: "Large Flat Rate Box",
};
const escapeHtml = (value: string) =>
  value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll('"', "&quot;");

/** Synthetic shipping quotes exercise observation limits without touching a real carrier. */
export async function startJevFixture() {
  const submissions = new Map<string, { values: Record<string, string>; receipt: string }[]>();
  const variants = ["native", "shadow", "frame-scroll"] as const;
  const options = Array.from(
    { length: 300 },
    (_, index) => `<option>Destination territory ${index + 1}</option>`,
  ).join("");
  const form = () => `<h2>Shipping price inquiry</h2>
    <form><label>Destination country<select name="country"><option>Select a country</option>${options}<option>United States</option></select></label>
    <label>Origin ZIP<input name="from" required pattern="[0-9]{5}"></label>
    <label>Destination ZIP<input name="to" required pattern="[0-9]{5}"></label>
    <label>Mailing date<input name="date" type="date" required value="2030-10-15"></label>
    <label>Mailing time<select name="time"><option value="08:00">08:00</option><option value="12:00">12:00</option></select></label>
    <label>Package<select name="box"><option>Small Flat Rate Box</option><option>Medium Flat Rate Box</option><option>Large Flat Rate Box</option></select></label>
    <button>Calculate price</button></form><output aria-live="polite"></output>`;
  const script = (
    id: string,
    shadow: boolean,
  ) => `const root=${shadow ? "document.querySelector('#shipping').shadowRoot" : "document"};
    root.querySelector('form').addEventListener('submit',async event=>{
      event.preventDefault(); const output=root.querySelector('output');output.textContent='Calculating price, please wait.';
      const body=new URLSearchParams(new FormData(event.target));
      const response=await fetch('/quote/${id}',{method:'POST',body});
      output.innerHTML=await response.text();
    });`;
  const server = createServer(async (req, res) => {
    const path = new URL(req.url ?? "/", "http://fixture.test").pathname;
    res.setHeader("content-type", "text/html; charset=utf-8");
    const id = path.split("/").at(-1)!;
    if (!variants.some((variant) => variant === id)) {
      res.statusCode = 404;
      res.end("Not found");
      return;
    }
    if (path.startsWith("/quote/") && req.method === "POST") {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const values = Object.fromEntries(new URLSearchParams(Buffer.concat(chunks).toString()));
      const receipt = crypto.randomUUID();
      const previous = submissions.get(id) ?? [];
      submissions.set(id, [...previous, { values, receipt }]);
      // Intentionally exceed the upstream short post-action settling window.
      await new Promise((resolve) => setTimeout(resolve, 900));
      const valid = Object.entries(shipping).every(([key, value]) => values[key] === value);
      res.end(
        valid
          ? `<h2>Shipping quote</h2><p>Reference ${receipt}</p><p>Large Flat Rate Box: $34.00</p><p>From ${escapeHtml(values.from!)} to ${escapeHtml(values.to!)}. ${escapeHtml(values.date!)} at ${escapeHtml(values.time!)}.</p>`
          : "<p>No quote: check the country, ZIP codes, date, time and package.</p>",
      );
      return;
    }
    let content: string;
    if (id === "frame-scroll" && !path.startsWith("/embedded/")) {
      content = `<h1>Parcel services</h1><iframe title="Shipping calculator" src="/embedded/${id}" width="760" height="520"></iframe>`;
    } else if (id === "shadow") {
      content = `<div id="shipping"></div><script>document.querySelector('#shipping').attachShadow({mode:'open'}).innerHTML=${JSON.stringify(form())};${script(id, true)}</script>`;
    } else {
      content =
        id === "frame-scroll"
          ? `<section aria-label="Shipping calculator" tabindex="0" style="height:420px;overflow:auto"><p>Parcel service information</p><div style="height:600px"></div>${form()}</section>`
          : form();
      content += `<script>${script(id, false)}</script>`;
    }
    res.end(
      `<!doctype html><html lang="en"><title>Shipping inquiry fixture</title><style>body{font:18px sans-serif;margin:24px}label{display:block;margin:14px 0}input,select,button{font:inherit;margin-left:12px}output{display:block;margin-top:24px}</style>${content}</html>`,
    );
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const { port } = z.object({ port: z.number() }).parse(server.address());
  const origin = `http://127.0.0.1:${port}`;
  const tasks: JevBenchmarkCase[] = variants.map((id) => ({
    id: `fixture-${id}`,
    kind: "fixture",
    website: `${origin}/${id}`,
    prompt:
      "Calculate a shipping quote for a Large Flat Rate Box within United States, from ZIP 77449 to ZIP 77084, mailed on October 15, 2030 at 08:00. Wait until the price and quote reference are shown, then report the price. This is an inquiry only.",
  }));
  return {
    origin,
    tasks,
    verify(task: JevBenchmarkCase, page?: JevEvidence): JevVerification {
      const id = task.id.replace(/^fixture-/, "");
      const latest = submissions.get(id)?.at(-1);
      return verdict({
        fixturePage: Boolean(page && page.url === `${origin}/${id}`),
        requestedInputs: Boolean(
          latest && Object.entries(shipping).every(([key, value]) => latest.values[key] === value),
        ),
        visibleResult: Boolean(
          latest &&
          page?.text.includes(latest.receipt) &&
          /Large Flat Rate Box/.test(page.text) &&
          /\$34\.00/.test(page.text),
        ),
      });
    },
    close: () =>
      new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      ),
  };
}
