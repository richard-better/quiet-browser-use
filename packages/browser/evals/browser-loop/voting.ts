/**
 * Narrowing and margins for the loop's choices, after OpenHuman tinycomputer: no choice offers
 * more than `MAX_OPTIONS` options, a page with more controls is narrowed in knockout rounds of
 * that size, and the operation and click target are taken as read only with a `MARGIN` lead over
 * the runner-up. Below it the question is asked again with its options relabelled in reverse and
 * the two answers are averaged. Both are on by default and switch separately through `LoopVoting`
 * (issue #316).
 */

/** The most options one choice question offers. */
export const MAX_OPTIONS = 20;
/** The lead the most probable option needs over the runner-up to be believed on one reading. */
export const MARGIN = 0.25;

export type LoopVoting = {
  /** Caps every choice at `MAX_OPTIONS`, narrowing larger ones in knockout rounds. */
  narrow: boolean;
  /** Re-asks an operation or click target below `MARGIN`, and prefers reading to a guessed click. */
  margin: boolean;
};

export const NO_LOOP_VOTING: LoopVoting = { narrow: false, margin: false };

/**
 * What the loop runs with unless a caller says otherwise. On Track A development, three times
 * over, both on finished 63% of tasks against 57% with neither (59% narrowing alone, 53% margins
 * alone), with fewer steps on the tasks it finished (issue #316).
 */
export const LOOP_VOTING: LoopVoting = { narrow: true, margin: true };

/** A choice answer's probabilities, or certainty in the chosen option when none came back. */
type Choice = { choice: string; probabilities?: Record<string, number> };

/** How far the most probable option leads the runner-up; a lone option leads by all of it. */
export function lead(answer: Choice | undefined): number {
  if (!answer) return 1;
  const [first = 0, second = 0] = Object.values(answer.probabilities ?? { [answer.choice]: 1 })
    .toSorted((a, b) => b - a)
    .slice(0, 2);
  return first - second;
}

/**
 * Splits `items` into the fewest groups of at most `MAX_OPTIONS`, as even as they can be, keeping
 * their order: a page's controls stay with their neighbours, which is the nearest thing an
 * observation has to page regions.
 */
export function knockoutGroups<T>(items: readonly T[]): T[][] {
  const count = Math.ceil(items.length / MAX_OPTIONS);
  if (count <= 1) return [[...items]];
  const size = Math.ceil(items.length / count);
  return Array.from({ length: count }, (_, index) =>
    items.slice(index * size, (index + 1) * size),
  ).filter((group) => group.length);
}

/** The averaged choice over several readings of one question, its options keyed alike. */
export function averageChoice<T extends Choice>(readings: readonly T[]): Choice {
  const totals = new Map<string, number>();
  for (const reading of readings)
    for (const [option, probability] of Object.entries(
      reading.probabilities ?? { [reading.choice]: 1 },
    ))
      totals.set(option, (totals.get(option) ?? 0) + probability / readings.length);
  const probabilities = Object.fromEntries(totals);
  const [choice] = [...totals].reduce((best, entry) => (entry[1] > best[1] ? entry : best));
  return { choice, probabilities };
}

/**
 * Relabelled options for a re-ask: `#<label>` in reverse order. A label that is a plain number
 * cannot be moved by reordering, because an object keeps integer keys in ascending order, so the
 * re-ask renames every label and `restoreLabel` reads the answer back.
 */
export function relabelReversed(criteria: Readonly<Record<string, string>>) {
  return Object.fromEntries(
    Object.entries(criteria)
      .toReversed()
      .map(([label, description]) => [`#${label}`, description]),
  );
}

export function restoreLabel(label: string): string {
  return label.startsWith("#") ? label.slice(1) : label;
}

export function restoreChoice<T extends Choice>(answer: T): T {
  return {
    ...answer,
    choice: restoreLabel(answer.choice),
    ...(answer.probabilities && {
      probabilities: Object.fromEntries(
        Object.entries(answer.probabilities).map(([label, value]) => [restoreLabel(label), value]),
      ),
    }),
  };
}
