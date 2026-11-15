import { paidRunFailure } from "./failure";
import { decidePaidRun, type PlannedCalls, readSpendCap, SPEND_CAP_FLAG } from "./estimate";
import { SpendCapReached, SpendMeter } from "./meter";
import { install } from "./metering";

export type PaidRunOptions = {
  /** What the run is, for its messages: "Reviewer replay (clef-harm, tune split x 3 runs)". */
  name: string;
  plan: readonly PlannedCalls[];
  /** Structured finalization for collectors whose producers share an external authority. */
  managed?: {
    install(stop: (error: Error) => void): () => void;
    summary(): string;
  };
};

/** A started, capped run. */
export type PaidRun = {
  /** The approved cap in US dollars. Managed producers share one authority, not a copy per child. */
  cap: number;
  readonly signal: AbortSignal;
  close(): void;
  /**
   * Counts calls made outside this process (a local stack, an installation, a container) at
   * their estimate, before they are made: it stops the run instead when they would cross the cap.
   */
  charge(calls: PlannedCalls): void;
};

type GuardState = { run: PaidRun | undefined };

declare global {
  // One run per process, even if this module is loaded twice under different paths.
  var quietSpendGuard: GuardState | undefined;
}

function guardState(): GuardState {
  globalThis.quietSpendGuard ??= { run: undefined };
  return globalThis.quietSpendGuard;
}

/** Exit status for a run refused for lack of a cap. */
const SPEND_REFUSED_EXIT_CODE = 2;
/** Exit status for a run stopped at its cap. */
const SPEND_CAP_EXIT_CODE = 3;

/**
 * Starts a run that makes paid calls. Without a cap it prints the estimate and exits with
 * `SPEND_REFUSED_EXIT_CODE`; with one it meters the process's paid requests, exits with
 * `SPEND_CAP_EXIT_CODE` before a call would cross the cap, and prints the spend on exit.
 * A managed collector supplies shared producer accounting, observes signal instead of abrupt
 * exit, and calls close after its independent finalizers finish.
 * Call it after parsing arguments and before building any paid client.
 */
export function startPaidRun(options: PaidRunOptions): PaidRun {
  const state = guardState();
  if (state.run) {
    if (options.managed) throw new Error("A managed paid run requires a fresh process.");
    return state.run;
  }
  const cap = readSpendCap(process.argv, process.env);
  const decision = decidePaidRun(options.name, options.plan, cap);
  console.error(decision.message);
  if (!decision.allowed || cap === undefined) process.exit(SPEND_REFUSED_EXIT_CODE);
  const meter = new SpendMeter(cap);
  let summarized = false;
  const controller = new AbortController();
  const summary = () => options.managed?.summary() ?? meter.summary();
  const stop = (error: Error) => {
    if (options.managed) {
      controller.abort(error);
      return;
    }
    if (!(error instanceof SpendCapReached)) throw error;
    summarized = true;
    console.error(`${error.message} Stopping.\n${summary()}`);
    process.exit(SPEND_CAP_EXIT_CODE);
  };
  const close = options.managed
    ? options.managed.install(stop)
    : (() => {
        install(meter, stop);
        return () => {};
      })();
  process.once("exit", () => {
    if (summarized) return;
    summarized = true;
    try {
      console.error(summary());
    } catch {
      console.error("Paid model accounting summary unavailable.");
      if (!process.exitCode) process.exitCode = 1;
    }
  });
  const run: PaidRun = {
    cap,
    signal: controller.signal,
    close() {
      if (summarized) return;
      summarized = true;
      const failures: Error[] = [];
      try {
        console.error(summary());
      } catch (error) {
        failures.push(paidRunFailure(error));
        console.error("Paid model accounting summary unavailable.");
      } finally {
        try {
          close();
        } catch (error) {
          failures.push(paidRunFailure(error));
        }
      }
      if (failures.length) throw new AggregateError(failures, "Paid run finalization failed.");
    },
    charge({ model, calls, ...estimate }) {
      if (options.managed)
        throw new Error(
          "Shared-authority calls must reserve at their producer, not charge estimates again.",
        );
      try {
        for (let call = 0; call < calls; call++) meter.charge(model, estimate);
      } catch (error) {
        if (error instanceof SpendCapReached) stop(error);
        throw error;
      }
    },
  };
  state.run = run;
  return run;
}

/** The started run; throws when a paid client is built without one. */
export function requirePaidRun(client: string): PaidRun {
  const run = guardState().run;
  if (!run)
    throw new Error(
      `${client} makes paid calls, and this process has not started a guarded run. Call ` +
        "startPaidRun from @quietlabs/development-support/spend-guard first, so the run prints " +
        `its estimate and needs ${SPEND_CAP_FLAG}.`,
    );
  return run;
}
