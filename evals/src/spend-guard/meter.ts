import { calls, count, formatUsd } from "./format";
import { costOf, priceOf, type TokenUsage, UNKNOWN_MODEL_PRICE } from "./prices";

/** Thrown, after the run's spend is printed, when a call would cross the cap. */
export class SpendCapReached extends Error {
  override name = "SpendCapReached";
}

type ModelSpend = { calls: number; metered: number; usd: number } & Required<TokenUsage>;

/** A call's hold on the cap, from its admission until it settles. */
export type Reservation = { model: string; usd: number; bound: TokenUsage };

type Waiting = {
  reservation: Reservation;
  admit(reservation: Reservation | undefined): void;
  refuse(error: SpendCapReached): void;
};

function usdOf(model: string, usage: TokenUsage) {
  return costOf(priceOf(model) ?? UNKNOWN_MODEL_PRICE, usage);
}

/**
 * The run's spend so far and what is reserved for calls in flight. A call is reserved at the most
 * it can bill, so the spend it settles at cannot take the run past the cap.
 */
export class SpendMeter {
  readonly #cap: number;
  readonly #models = new Map<string, ModelSpend>();
  readonly #waiting: Waiting[] = [];
  #reserved = 0;
  #inFlight = 0;

  constructor(cap: number) {
    this.#cap = cap;
  }

  get cap() {
    return this.#cap;
  }

  get spent() {
    let usd = 0;
    for (const model of this.#models.values()) usd += model.usd;
    return usd;
  }

  /** The spend on models from `provider` (`ModelPrice.provider`); unknown models count as none. */
  spentOn(provider: string) {
    let usd = 0;
    for (const [model, spend] of this.#models)
      if (priceOf(model)?.provider === provider) usd += spend.usd;
    return usd;
  }

  get calls() {
    let calls = 0;
    for (const model of this.#models.values()) calls += model.calls;
    return calls;
  }

  /**
   * Holds `bound`, the most a call can bill, against the cap. Resolves once spend so far, the
   * calls in flight and this call fit under the cap, waiting for calls in flight to settle if
   * they must; rejects with `SpendCapReached` when the call would cross the cap even after they
   * have. Calls are admitted in the order they asked. Resolves undefined, holding nothing, when
   * `signal` aborts before the call is admitted.
   */
  reserve(
    model: string,
    bound: TokenUsage,
    signal?: AbortSignal,
  ): Promise<Reservation | undefined> {
    const reservation = { model, usd: usdOf(model, bound), bound };
    if (signal?.aborted) return Promise.resolve(undefined);
    return new Promise((admit, refuse) => {
      const waiting: Waiting = {
        reservation,
        admit: (admitted) => {
          signal?.removeEventListener("abort", abandon);
          admit(admitted);
        },
        refuse: (error) => {
          signal?.removeEventListener("abort", abandon);
          refuse(error);
        },
      };
      const abandon = () => {
        this.#waiting.splice(this.#waiting.indexOf(waiting), 1);
        waiting.admit(undefined);
        this.#admitWaiting();
      };
      signal?.addEventListener("abort", abandon);
      this.#waiting.push(waiting);
      this.#admitWaiting();
    });
  }

  /**
   * `reserve` without waiting: the reservation when the call fits now, undefined when it would
   * have to wait, and `SpendCapReached` thrown when it would cross the cap even after waiting.
   */
  tryReserve(model: string, bound: TokenUsage): Reservation | undefined {
    const reservation = { model, usd: usdOf(model, bound), bound };
    if (this.#crossesCap(reservation)) throw this.#refusal(reservation);
    if (this.#waiting.length || !this.#fits(reservation)) return undefined;
    this.#hold(reservation);
    return reservation;
  }

  #crossesCap(reservation: Reservation) {
    return this.spent + reservation.usd > this.#cap;
  }

  #fits(reservation: Reservation) {
    return this.spent + this.#reserved + reservation.usd <= this.#cap;
  }

  #refusal({ model, usd }: Reservation) {
    return new SpendCapReached(
      `The next ${model} call (up to ${formatUsd(usd)}) would take this run past its ` +
        `${formatUsd(this.#cap)} spend cap.`,
    );
  }

  #hold(reservation: Reservation) {
    this.#reserved += reservation.usd;
    this.#inFlight += 1;
  }

  #admitWaiting() {
    for (let next = this.#waiting[0]; next; next = this.#waiting[0]) {
      if (this.#crossesCap(next.reservation)) {
        this.#waiting.shift();
        next.refuse(this.#refusal(next.reservation));
      } else if (!this.#fits(next.reservation)) return;
      else {
        this.#waiting.shift();
        this.#hold(next.reservation);
        next.admit(next.reservation);
      }
    }
  }

  /** Records a call from the usage it reported, else at `unreported`: its bound unless given. */
  settle(reservation: Reservation, reported?: TokenUsage, unreported = reservation.bound) {
    this.#record(reservation.model, reported ?? unreported, reported !== undefined);
    this.release(reservation);
  }

  /** Lets go of a reservation for a call that was never sent. */
  release(reservation: Reservation) {
    this.#reserved = Math.max(0, this.#reserved - reservation.usd);
    this.#inFlight = Math.max(0, this.#inFlight - 1);
    this.#admitWaiting();
  }

  /**
   * Records a call made outside this process at `usage`, or throws `SpendCapReached` when spend
   * so far, the calls in flight and this call together would cross the cap.
   */
  charge(model: string, usage: TokenUsage) {
    const usd = usdOf(model, usage);
    if (this.spent + this.#reserved + usd > this.#cap)
      throw new SpendCapReached(
        `The next ${model} call (about ${formatUsd(usd)}) would take this run past its ` +
          `${formatUsd(this.#cap)} spend cap.`,
      );
    this.#record(model, usage, false);
  }

  #record(model: string, usage: TokenUsage, metered: boolean) {
    const entry = this.#models.get(model) ?? {
      calls: 0,
      metered: 0,
      usd: 0,
      inputTokens: 0,
      cachedInputTokens: 0,
      outputTokens: 0,
    };
    entry.calls += 1;
    if (metered) entry.metered += 1;
    entry.inputTokens += usage.inputTokens;
    entry.cachedInputTokens += Math.min(usage.cachedInputTokens ?? 0, usage.inputTokens);
    entry.outputTokens += usage.outputTokens;
    entry.usd += usdOf(model, usage);
    this.#models.set(model, entry);
  }

  summary(): string {
    const lines = [...this.#models].map(
      ([model, spend]) =>
        `  ${model}: ${calls(spend.calls)}, ${count.format(spend.inputTokens)} input` +
        (spend.cachedInputTokens ? ` (${count.format(spend.cachedInputTokens)} cached)` : "") +
        " / " +
        `${count.format(spend.outputTokens)} output tokens, ${formatUsd(spend.usd)}` +
        (spend.metered === spend.calls
          ? ""
          : ` (${calls(spend.calls - spend.metered)} at ${spend.calls - spend.metered === 1 ? "its" : "their"} estimate)`) +
        (priceOf(model) ? "" : " (price unknown)"),
    );
    const inFlight = this.#inFlight
      ? `, plus up to ${formatUsd(this.#reserved)} for ${calls(this.#inFlight)} still in flight`
      : "";
    return [
      `Paid spend: ${formatUsd(this.spent)} over ${calls(this.calls)}${inFlight} (cap ${formatUsd(this.#cap)}).`,
      ...lines,
    ].join("\n");
  }
}
