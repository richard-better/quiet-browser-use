/**
 * The port is WebJudge as published: the vendored upstream code
 * (`evals/online-mind2web/upstream/`) is run with its model and image library stubbed, and the
 * port must send the same messages, keep the same screenshots, and read the same verdict from
 * the same replies. Needs `mise run bench:setup` for browser-use's Python.
 */
import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import {
  imageVerdictOf,
  keyPointsOf,
  MAX_IMAGE,
  predictionOf,
  PROMPTS,
  webJudge,
  type JudgeCall,
} from "./webjudge";

const UPSTREAM = new URL("../../online-mind2web/upstream/", import.meta.url).pathname;
const PYTHON = new URL("../../arms/browser-use/.venv/bin/python", import.meta.url).pathname;

test("the prompts are the published ones", () => {
  expect(PROMPTS.keyPointsSystem).toStartWith(
    "You are an expert tasked with analyzing a given task to identify the key points",
  );
  expect(PROMPTS.keyPoints).toBe("Task: {task}");
  expect(PROMPTS.imageSystem).toContain("**Score**: Assign a score based on the reasoning");
  expect(PROMPTS.outcomeSystem).toContain('Status: "success" or "failure"');
  expect(PROMPTS.outcome).toEndWith("{thoughts}");
  expect(PROMPTS.outcomeWithoutImages).toEndWith("{last_actions}");
  expect(MAX_IMAGE).toBe(50);
});

test("replies are read as upstream reads them", () => {
  expect(keyPointsOf("Here:\n\n**Key Points**:\n1. Find a bike\n   2. Under $300")).toBe(
    "\n1. Find a bike\n2. Under $300",
  );
  expect(keyPointsOf("Key Points:\n 1. A")).toBe("\n1. A");
  expect(
    imageVerdictOf("1. **Reasoning**: Shows filters.\nApplied.\n\nMore.\n2. **Score**: 4"),
  ).toEqual({
    score: 4,
    thought: "Shows filters. Applied.",
  });
  expect(imageVerdictOf("No score here")).toEqual({ score: 0, thought: "" });
  expect(predictionOf('Thoughts: all met.\nStatus: "success"')).toBe(1);
  expect(predictionOf('Thoughts: missed the filter.\nStatus: "failure"')).toBe(0);
  expect(predictionOf("No status line")).toBe(0);
});

/** What the stubbed model answers, the same for both implementations. */
const KEY_POINTS_REPLY =
  "**Key Points**:\n\n1. Search for bicycles\n  2. Filter by price under $300";
const IMAGE_REPLIES: Record<string, string> = {
  one: "1. **Reasoning**: The home page, nothing applied.\n\n2. **Score**: 1",
  two: "1. **Reasoning**: Results for bicycles.\nThe price filter is visible.\n\nExtra.\n2. **Score**: 4",
  three: "Reasoning: unreadable",
  four: "**Reasoning**: The filtered list under $300.\n**Score**: 5",
};
const OUTCOME_REPLY = 'Thoughts: Both key points are met.\nStatus: "success"';

function reply(call: { system: string; image?: string }) {
  if (call.system === PROMPTS.keyPointsSystem) return KEY_POINTS_REPLY;
  if (call.system === PROMPTS.imageSystem) return IMAGE_REPLIES[call.image!]!;
  return OUTCOME_REPLY;
}

const STUB = `
import asyncio, base64, io, json, sys, types
stubs = sys.argv[1]
sys.path[:0] = [stubs, sys.argv[2]]
openai = types.ModuleType("openai")
for name in ["APIConnectionError", "APIError", "RateLimitError"]:
    setattr(openai, name, type(name, (Exception,), {}))
openai.AzureOpenAI = openai.OpenAI = object
sys.modules["openai"] = openai
backoff = types.ModuleType("backoff")
backoff.expo = None
backoff.on_exception = lambda *a, **k: (lambda f: f)
sys.modules["backoff"] = backoff
from webjudge_online_mind2web import WebJudge_Online_Mind2Web_eval
from utils import extract_predication

case = json.load(open(sys.argv[3]))
calls = []
class Model:
    def generate(self, messages):
        system = messages[0]["content"]
        parts = messages[1]["content"]
        images = [base64.b64decode(p["image_url"]["url"].split(",", 1)[1]).decode() for p in parts if p["type"] == "image_url"]
        calls.append({"system": system, "text": parts[0]["text"], "images": images})
        if system.startswith("You are an expert tasked"): return [case["keyPoints"]]
        if system.startswith("You are an expert evaluator"): return [case["images"][images[0]]]
        return [case["outcome"]]
model = Model()
messages, text, system, record, key_points = asyncio.run(
    WebJudge_Online_Mind2Web_eval(case["task"], case["actions"], case["paths"], model, 3))
final = model.generate(messages)[0]
print(json.dumps({"calls": calls, "keyPoints": key_points, "record": record, "input": text,
                  "prediction": extract_predication(final, "WebJudge_Online_Mind2Web_eval")}))
`;

/** PIL stubbed so that an "image" is its file name: `encode_image` returns its base64. */
const PIL_STUB = `
class _Image:
    mode = "RGB"
    def __init__(self, path): self.path = path
    def save(self, buffer, format=None): buffer.write(self.path.encode())
def open(path): return _Image(path)
`;

// timeout-justified: starts browser-use's Python interpreter, which took several seconds under load.
test("the port sends upstream's messages and reaches upstream's verdict", async () => {
  const directory = await mkdtemp(join(tmpdir(), "webjudge-test-"));
  try {
    await mkdir(join(directory, "PIL"));
    await writeFile(join(directory, "PIL", "__init__.py"), "");
    await writeFile(join(directory, "PIL", "Image.py"), PIL_STUB);
    await writeFile(join(directory, "stub.py"), STUB);
    const task = "Find bicycles under $300 on the shop's site.";
    const actions = ["python new_tab('https://shop.example.com')", "python js('search bikes')"];
    const names = Object.keys(IMAGE_REPLIES);
    const casePath = join(directory, "case.json");
    await writeFile(
      casePath,
      JSON.stringify({
        task,
        actions,
        paths: names,
        keyPoints: KEY_POINTS_REPLY,
        images: IMAGE_REPLIES,
        outcome: OUTCOME_REPLY,
      }),
    );
    const child = Bun.spawn(
      [PYTHON, "-I", join(directory, "stub.py"), directory, UPSTREAM, casePath],
      {
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    expect(stderr).toBe("");
    expect(code).toBe(0);
    expect(stdout).toContain("Error processing response");
    const python = z
      .object({
        calls: z.array(
          z.object({ system: z.string(), text: z.string(), images: z.array(z.string()) }),
        ),
        keyPoints: z.string(),
        record: z.array(z.object({ Response: z.string(), Score: z.number() })),
        input: z.string(),
        prediction: z.number(),
      })
      // Upstream prints a line for each reply it cannot read; the result is the last line.
      .parse(JSON.parse(stdout.trim().split("\n").at(-1)!));

    const calls: JudgeCall[] = [];
    // Images are base64; the stub's are of their names, as upstream's encode_image gives them.
    const encoded = names.map((name) => Buffer.from(name).toString("base64"));
    const verdict = await webJudge({
      task,
      actions,
      screenshots: encoded,
      model: async (call) => {
        const images = call.images.map((image) => Buffer.from(image, "base64").toString());
        calls.push({ ...call, images });
        return reply({ system: call.system, image: images[0] });
      },
    });
    const bySystemThenImage = (list: JudgeCall[]) =>
      list.toSorted((a, b) =>
        `${a.system}${a.images.join()}`.localeCompare(`${b.system}${b.images.join()}`),
      );
    expect(bySystemThenImage(calls)).toEqual(bySystemThenImage(python.calls));
    expect(verdict.keyPoints).toBe(python.keyPoints);
    expect(verdict.images.map((image) => image.score)).toEqual(python.record.map((r) => r.Score));
    expect(verdict.input).toBe(python.input);
    expect(verdict.success).toBe(python.prediction === 1);
    // Screenshots two and four scored 3 or more and reached the outcome step, with their reasons.
    expect(calls.at(-1)!.images).toEqual(["two", "four"]);
    expect(verdict.input).toContain("1. Results for bicycles. The price filter is visible.");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}, 60_000);
