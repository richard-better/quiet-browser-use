import { resolve } from "node:path";
import { getBuiltinModels } from "@earendil-works/pi-ai/providers/all";
import { priceOf } from "@quietlabs/development-support/spend-guard";
import { EvalBudgetLedger } from "./ledger";

/** Deny-unbound authority created before an isolated source generation starts its Runtime. */
export function createEvalModelBudget(
  stateRoot: string,
  source: { gitSha: string; dirtyDiffHash: string; generation: string },
) {
  const state = resolve(stateRoot);
  const budget = {
    path: resolve(state, "model-budget", `${source.generation}.sqlite`),
    identity: {
      stateRoot: state,
      generation: source.generation,
      sourceSha: source.gitSha,
      sourceDiff: source.dirtyDiffHash,
    },
  };
  const models = [...getBuiltinModels("openai-codex"), ...getBuiltinModels("google")].filter(
    (model) => priceOf(`${model.provider}/${model.id}`),
  );
  EvalBudgetLedger.create(
    budget.path,
    budget.identity,
    models.map((model) => ({
      model: `${model.provider}/${model.id}`,
      api: model.api,
      inputTokens: model.contextWindow,
      outputTokens: model.maxTokens,
      cacheWriteUsdPerMillion: Math.max(
        model.cost.cacheWrite,
        ...(model.cost.tiers ?? []).map((tier) => tier.cacheWrite),
      ),
    })),
  ).close();
  return budget;
}
