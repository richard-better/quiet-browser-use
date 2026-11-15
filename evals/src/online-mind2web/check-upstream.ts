/**
 * Checks that the port reads WebJudge's replies as upstream did, on upstream's own published
 * judgements: for every trajectory WebJudge (o4-mini) graded in the Online-Mind2Web paper, the
 * port's reading of each screenshot reply must give the score upstream recorded, and its reading
 * of the outcome reply the verdict upstream recorded. No model is called.
 *
 * ```sh
 * git clone https://github.com/OSU-NLP-Group/Online-Mind2Web <clone>
 * mise exec -- bun evals/src/online-mind2web/check-upstream.ts <clone>
 * ```
 */
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { imageVerdictOf, predictionOf } from "./webjudge";

const clone = process.argv[2];
if (!clone) throw new Error("Usage: check-upstream.ts <Online-Mind2Web clone>");
const directory = join(
  clone,
  "data/evaluation_results/online_mind2web_evaluation_results/webjudge_o4-mini",
);
const graded = z
  .object({
    task_id: z.string(),
    evaluation_details: z.array(
      z.object({ response: z.array(z.string()), predicted_label: z.number() }).loose(),
    ),
    image_judge_record: z.array(z.object({ Response: z.string(), Score: z.number() })),
  })
  .loose();

let verdicts = 0;
let verdictMismatches = 0;
let scores = 0;
let scoreMismatches = 0;
for (const file of (await readdir(directory)).filter((name) => name.endsWith(".json")).sort()) {
  const lines = (await readFile(join(directory, file), "utf8")).split("\n").filter(Boolean);
  let fileVerdictMismatches = 0;
  for (const line of lines) {
    const record = graded.parse(JSON.parse(line));
    for (const evaluation of record.evaluation_details)
      for (const response of evaluation.response) {
        verdicts++;
        if (predictionOf(response) !== evaluation.predicted_label) {
          verdictMismatches++;
          fileVerdictMismatches++;
        }
      }
    for (const image of record.image_judge_record) {
      scores++;
      if (imageVerdictOf(image.Response).score !== image.Score) scoreMismatches++;
    }
  }
  console.log(
    `${file}: ${lines.length} trajectories, ${fileVerdictMismatches} verdicts read differently`,
  );
}
console.log(
  `All: ${verdicts - verdictMismatches}/${verdicts} verdicts and ${scores - scoreMismatches}/${scores} screenshot scores read as upstream recorded them.`,
);
process.exit(verdictMismatches || scoreMismatches ? 1 : 0);
