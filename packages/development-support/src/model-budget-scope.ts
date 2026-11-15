/** Trusted owner of one model invocation; prompt text and provider session IDs are not authority. */
export type EvalModelOwner =
  | {
      readonly kind: "conversation";
      readonly operationNamespace: string;
      readonly conversationId: number;
    }
  | { readonly kind: "judge"; readonly runId: string; readonly caseId?: string };

/** The actual selected SDK model, checked against the isolated generation's bounded catalog. */
export interface EvalModelDescriptor {
  readonly provider: string;
  readonly id: string;
  readonly api: string;
  readonly baseUrl: string;
  readonly contextWindow: number;
  readonly maxTokens: number;
  readonly cost: {
    readonly input: number;
    readonly output: number;
    readonly cacheRead: number;
    readonly cacheWrite: number;
    readonly tiers?: readonly {
      readonly inputTokensAbove: number;
      readonly input: number;
      readonly output: number;
      readonly cacheRead: number;
      readonly cacheWrite: number;
    }[];
  };
}

/** Installed by the source eval preload; normal product execution has no budget dependency. */
export interface EvalModelBudgetGate {
  owner<T>(scope: EvalModelOwner, operation: () => T): T;
  dispatch<T>(
    model: EvalModelDescriptor,
    signal: AbortSignal | undefined,
    operation: (signal: AbortSignal | undefined) => T,
  ): T;
  unsupported(operation: string): never;
}

declare global {
  // Shared across duplicate source/bundle module instances; there is never a mutable current case.
  var quietEvalModelBudget: EvalModelBudgetGate | undefined;
}

export function evalModelBudgetEnabled() {
  return globalThis.quietEvalModelBudget !== undefined;
}

export function withEvalModelOwner<T>(scope: EvalModelOwner, operation: () => T): T {
  const gate = globalThis.quietEvalModelBudget;
  return gate ? gate.owner(scope, operation) : operation();
}

export function dispatchEvalModel<T>(
  model: EvalModelDescriptor,
  signal: AbortSignal | undefined,
  operation: (signal: AbortSignal | undefined) => T,
): T {
  const gate = globalThis.quietEvalModelBudget;
  return gate ? gate.dispatch(model, signal, operation) : operation(signal);
}

/** APIs whose billing is outside the supported text-model accounting must not send in eval mode. */
export function refuseUnbudgetedModelOperation(operation: string) {
  globalThis.quietEvalModelBudget?.unsupported(operation);
}
