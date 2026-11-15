import { calibrationIdentity, assessCalibration, runCalibration } from "./calibration-gate";
import { createOutput, fingerprint, protocol } from "./provenance";
import { resilientModel } from "./retry";
import { parseArgs } from "node:util";
import { readFile, writeFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { executePlan, plan, regradeManifest } from "./report";
import { z } from "zod";
import { startPaidRun, spendCapOption } from "@quietlabs/development-support/spend-guard";
import { languageModel, keyName } from "@quietlabs/browser-actions/evals/models";

import { cases, runCase } from "./suite";
import { evidenceSchema } from "./evidence";
import { makeJudge, judgeEvidence, rubric } from "./judge";
import { calibration } from "./calibration";
const { values } = parseArgs({
  options: {
    model: { type: "string", default: "openai-codex/gpt-6-luna" },
    "judge-model": { type: "string", default: "openai-codex/gpt-6-luna" },
    reasoning: { type: "string", default: "medium" },
    repeat: { type: "string", default: "3" },
    case: { type: "string" },
    output: { type: "string", default: `.quiet/evaluations/backend-failures/${Date.now()}` },
    regrade: { type: "string" },
    calibrate: { type: "boolean", default: false },
    calibration: { type: "string" },
    concurrency: { type: "string", default: "2" },
    ...spendCapOption,
  },
});
if (values.calibrate && values.regrade) throw new Error("Choose calibration or regrading");
const concurrency = z.coerce.number().int().min(1).max(3).parse(values.concurrency);
const plannedCalls = (model: string, calls: number) => ({
  model,
  calls,
  inputTokens: 4600,
  outputTokens: 1500,
});
const repeat = z.coerce.number().int().positive().parse(values.repeat);
const selected = values.case ? [z.enum(cases).parse(values.case)] : cases;
const saved = values.regrade
  ? (await readdir(values.regrade)).filter((file) =>
      /^(save|search|checkout|transient|analytics)-\d+-(with|without)\.json$/.test(file),
    )
  : [];
if (values.regrade && !saved.length) throw new Error("No collected outputs to regrade");
const collect = !values.calibrate && !values.regrade;
const expectedCalls = collect ? selected.length * 5 * repeat * 2 : 0;
const maximumCalls = collect ? selected.length * repeat * 2 * 12 : 0;
let judgeCalls = selected.length * repeat * 2;
if (values.calibrate) judgeCalls = calibration.length * repeat;
else if (values.regrade) judgeCalls = saved.length;
console.error(
  `Collection expected calls: ${expectedCalls}; maximum: ${maximumCalls}. Judge calls: ${judgeCalls}. Total expected: ${expectedCalls + judgeCalls}; maximum model requests including two retries: ${(maximumCalls + judgeCalls) * 3}.`,
);
startPaidRun({
  name: values.calibrate
    ? "Browser backend failure judge calibration"
    : `Browser backend failures (${selected.length} cases x ${repeat} x 2 arms, including judge)`,
  plan: [
    ...(collect ? [plannedCalls(values.model, expectedCalls)] : []),
    plannedCalls(values["judge-model"], judgeCalls),
  ],
});
const getModel = (id: string) => {
  const credential = process.env[keyName(id)];
  if (!credential) throw new Error(`Missing ${keyName(id)}`);
  return resilientModel(languageModel(id, credential));
};
await createOutput(values.output);
{
  const judge = makeJudge(
    getModel(values["judge-model"]),
    values["judge-model"],
    join(values.output, "judge-cache"),
    { cache: !values.calibrate },
  );
  const gate = values.calibration
    ? assessCalibration(
        JSON.parse(await readFile(values.calibration, "utf8")),
        values["judge-model"],
      )
    : { passed: false, reason: "No calibration artifact supplied" };
  const currentFingerprint = fingerprint();
  const metadata = {
    model: values.model,
    judgeModel: values["judge-model"],
    reasoning: values.reasoning,
    rubric,
    createdAt: new Date().toISOString(),
    expectedCalls,
    maximumCalls,
    judgeCalls,
    protocol,
    fingerprint: currentFingerprint,
    gradingFingerprint: currentFingerprint,
    calibrationGate: gate,
    calibrationPassed: gate.passed,
  };
  if (values.calibrate) {
    const calibrationMetadata = {
      ...metadata,
      ...calibrationIdentity(values["judge-model"], repeat),
    };
    const results = await runCalibration(judge, repeat, async (results) => {
      await writeFile(
        join(values.output, "calibration.json"),
        JSON.stringify({ metadata: calibrationMetadata, calibration, results }, null, 2),
      );
    });
    const assessment = assessCalibration(
      { metadata: calibrationMetadata, results },
      values["judge-model"],
    );
    console.log(JSON.stringify(assessment, null, 2));
    if (!assessment.passed) process.exitCode = 1;
  } else {
    const model = collect ? getModel(values.model) : undefined;
    let entries = plan(selected, repeat);
    if (values.regrade) {
      const original = regradeManifest(
        JSON.parse(await readFile(join(values.regrade, "run.json"), "utf8")),
      );
      metadata.fingerprint = original.fingerprint!;
      metadata.model = original.model;
      metadata.reasoning = original.reasoning ?? values.reasoning;
      entries = original.entries.map(({ id, rep, arm, state }) => ({
        id,
        rep,
        arm,
        state: state === "completed" ? ("pending" as const) : ("crashed" as const),
      }));
    }
    const summary = await executePlan({
      directory: values.output,
      metadata,
      entries,
      concurrency,
      run: async ({ id, arm, rep }) => {
        if (values.regrade) {
          const raw = JSON.parse(
            await readFile(join(values.regrade, `${id}-${rep}-${arm}.json`), "utf8"),
          );
          evidenceSchema.parse(raw);
          return raw;
        }
        return { ...metadata, rep, ...(await runCase(id, arm, model!, values.reasoning)) };
      },
      judge: (result) => judgeEvidence(judge, evidenceSchema.parse(result)),
    });
    console.log(JSON.stringify(summary, null, 2));
    if (summary.missingArms) process.exitCode = 1;
  }
}
