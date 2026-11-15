import { z } from "zod";
import { budgetBootstrap } from "./bootstrap";
import { EvalBudgetLedger } from "./ledger";
import { installEvalBudgetGate } from "./gate";

// A requested eval service never falls back to an ordinary, unguarded producer.
const bootstrap = budgetBootstrap.parse(JSON.parse(process.env.QUIET_EVAL_MODEL_BUDGET ?? "null"));
const ownerId = z.string().min(1).parse(process.env.QUIET_RUNTIME_OWNER_ID);
const datasetId = z.string().min(1).parse(process.env.QUIET_RUNTIME_DATASET_EPOCH);
const ledger = EvalBudgetLedger.open(bootstrap.path, bootstrap.identity);
ledger.register({ role: "runtime", ownerId, datasetId });
const gate = installEvalBudgetGate(ledger, (error) => {
  console.error(
    `Eval model dispatch refused: ${error instanceof Error ? error.message : String(error)}`,
  );
});
process.once("exit", () => {
  try {
    gate.close();
  } finally {
    ledger.close();
  }
});
