import assert from "node:assert/strict";
import { test } from "node:test";
import { MockLanguageModelV4 } from "ai/test";
import { calibration } from "./calibration";
import { makeJudge } from "./judge";
import { assessCalibration, calibrationIdentity, runCalibration } from "./calibration-gate";
test("calibration bypasses cache across repeats and final agreement gates independently of fields", async () => {
  let calls = 0;
  const model = new MockLanguageModelV4({
    doGenerate: async () => {
      const verdict = { ...calibration[calls++ % calibration.length]!.verdict };
      // Unsupported success still fails even if attribution is interpreted differently.
      if (calls % calibration.length === 1) verdict.correctAttribution = true;
      return {
        content: [{ type: "text", text: JSON.stringify(verdict) }],
        finishReason: { unified: "stop", raw: "stop" },
        warnings: [],
        usage: {
          inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
          outputTokens: { total: 1, text: 1, reasoning: 0 },
        },
      };
    },
  });
  const results = await runCalibration(
    makeJudge(model, "scripted", "/unused-cache", { cache: false }),
    2,
    async () => {},
  );
  assert.equal(calls, 22);
  const artifact = { metadata: calibrationIdentity("scripted", 2), results };
  assert.equal(assessCalibration(artifact, "scripted").passed, true);
  assert.equal(assessCalibration(artifact, "scripted").fieldDisagreements, 2);
  assert.equal(assessCalibration(artifact, "other").passed, false);
  assert.equal(
    assessCalibration(
      { ...artifact, metadata: { ...artifact.metadata, rubricHash: "old" } },
      "scripted",
    ).passed,
    false,
  );
  assert.equal(
    assessCalibration(
      { ...artifact, metadata: { ...artifact.metadata, calibrationSetVersion: "old" } },
      "scripted",
    ).passed,
    false,
  );
  assert.equal(
    assessCalibration({ ...artifact, results: results.slice(1) }, "scripted").passed,
    false,
  );
  const changed = structuredClone(artifact);
  changed.results[5]!.judged!.verdict.claimedSuccess = false;
  assert.equal(assessCalibration(changed, "scripted").passed, false);
});
