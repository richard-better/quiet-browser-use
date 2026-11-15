import { resolve } from "node:path";
import { getBuiltinModels } from "@earendil-works/pi-ai/providers/all";
import {
  withEvalModelOwner,
  dispatchEvalModel,
} from "@quietlabs/development-support/model-budget-scope";
import {
  paidRunFailure,
  type PaidRunOptions,
  type PlannedCalls,
} from "@quietlabs/development-support/spend-guard";
import { budgetBootstrap } from "./bootstrap";
import { EvalBudgetLedger } from "./ledger";
import { installEvalBudgetGate } from "./gate";

/** Attach only to a generation started explicitly under the deny-unbound producer preload. */
export function travelModelBudget(
  stateRoot: string,
  source: { gitSha: string; dirtyDiffHash: string; generation: string; modelBudget?: unknown },
  cap: number,
) {
  const bootstrap = budgetBootstrap.parse(source.modelBudget);
  if (
    bootstrap.identity.stateRoot !== resolve(stateRoot) ||
    bootstrap.identity.generation !== source.generation ||
    bootstrap.identity.sourceSha !== source.gitSha ||
    bootstrap.identity.sourceDiff !== source.dirtyDiffHash ||
    bootstrap.path !== resolve(stateRoot, "model-budget", `${source.generation}.sqlite`)
  )
    throw new Error(
      "The isolated Runtime model budget does not match its source generation. Restart eval:travel:up.",
    );
  const ledger = EvalBudgetLedger.open(bootstrap.path, bootstrap.identity);
  let runId: string;
  try {
    ledger.register({ role: "collector" });
    runId = ledger.bind(cap);
  } catch (error) {
    ledger.close();
    throw error;
  }
  let closed = false;
  let admissionClosed = false;
  let notify: (error: Error) => void = () => {};
  const stop = (error: Error) => {
    admissionClosed = true;
    ledger.stop(runId, error.message);
  };
  const managed: NonNullable<PaidRunOptions["managed"]> = {
    install(onStop) {
      notify = onStop;
      const failed = (error: Error) => {
        try {
          stop(error);
        } catch (failure) {
          onStop(
            new AggregateError(
              [error, paidRunFailure(failure)],
              "Model admission could not be fenced.",
            ),
          );
          return;
        }
        onStop(error);
      };
      const gate = installEvalBudgetGate(ledger, failed);
      const heartbeat = setInterval(() => {
        try {
          if (admissionClosed) return;
          const report = ledger.report(runId);
          if (report.state === "active") ledger.heartbeat(runId);
          else onStop(new Error(report.reason ?? "The shared model budget stopped."));
        } catch (error) {
          failed(paidRunFailure(error));
        }
      }, 1000);
      heartbeat.unref();
      return () => {
        if (closed) return;
        closed = true;
        clearInterval(heartbeat);
        try {
          ledger.finish(runId);
        } finally {
          try {
            gate.close();
          } finally {
            // Late stream readers may still settle their original receipts after admission closes.
            process.once("exit", () => ledger.close());
          }
        }
      };
    },
    summary() {
      const report = ledger.report(runId);
      return `Model spend accounting: $${report.spentUsd.toFixed(6)}, plus up to $${report.heldUsd.toFixed(6)} held; cap $${report.capUsd.toFixed(6)} (${report.state}). Pinned list-price proxy; uncertain provider usage retains its bound.`;
    },
  };
  return {
    managed,
    stop,
    beginCase(caseId: string, plan: readonly PlannedCalls[]) {
      try {
        ledger.beginCase(runId, caseId, plan);
      } catch (cause) {
        const error = paidRunFailure(cause);
        try {
          stop(error);
        } finally {
          notify(error);
        }
        throw error;
      }
    },
    claim(
      caseId: string,
      identity: { ownerId: string; datasetId: string; conversationKey: string },
    ) {
      try {
        ledger.claim(
          runId,
          caseId,
          JSON.stringify([identity.ownerId, identity.datasetId, identity.conversationKey]),
        );
      } catch (cause) {
        const error = paidRunFailure(cause);
        try {
          stop(error);
        } finally {
          notify(error);
        }
        throw error;
      }
    },
    endCase(caseId: string) {
      ledger.closeCase(runId, caseId);
    },
    report() {
      return ledger.report(runId);
    },
    judge<T>(
      caseId: string,
      spec: string,
      signal: AbortSignal | undefined,
      operation: (signal: AbortSignal | undefined) => T,
    ): T {
      const model = [...getBuiltinModels("openai-codex"), ...getBuiltinModels("google")].find(
        (model) => `${model.provider}/${model.id}` === spec,
      );
      if (!model) throw new Error(`Unsupported bounded judge model: ${spec}.`);
      return withEvalModelOwner({ kind: "judge", runId, caseId }, () =>
        dispatchEvalModel(model, signal, operation),
      );
    },
  };
}

export { createEvalModelBudget } from "./generation";
