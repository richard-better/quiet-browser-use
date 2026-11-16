/**
 * A 95% bootstrap interval of the mean of `values`: `iterations` resamples with replacement, drawn
 * from a seeded generator so a report reads the same every time it is made.
 */
export function bootstrapCI(values: readonly number[], iterations = 10_000, seed = 0x51f15e) {
  if (!values.length) throw new Error("Cannot bootstrap an empty comparison.");
  let state = seed >>> 0;
  const random = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
  const means = Array.from({ length: iterations }, () => {
    let total = 0;
    for (let index = 0; index < values.length; index++)
      total += values[Math.floor(random() * values.length)]!;
    return total / values.length;
  }).sort((a, b) => a - b);
  return {
    low: means[Math.floor(iterations * 0.025)]!,
    high: means[Math.min(iterations - 1, Math.floor(iterations * 0.975))]!,
  };
}
