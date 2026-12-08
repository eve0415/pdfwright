/** The default of renderPage's `maxKeptBytes`: 33,554,432 (32 MiB), at which every bound it scales is its own default. */
export const DEFAULT_KEPT_BYTES = 33_554_432;

/**
 * `bound`, a non-negative safe integer of at most 2^24 that a renderPage call's state kept across paints is held to by default, scaled by `keptBytes / DEFAULT_KEPT_BYTES` and rounded down: `bound` itself at the default, 0 at 0.
 * It is computed exactly in integers: with keptBytes = q × 2^25 + r, the result is q × bound + ⌊r × bound / 2^25⌋, and both products stay below 2^53 for any safe integer `keptBytes`.
 */
export const scaledBound = (bound: number, keptBytes: number): number => {
  const whole = Math.floor(keptBytes / DEFAULT_KEPT_BYTES);
  const rest = keptBytes - whole * DEFAULT_KEPT_BYTES;
  return whole * bound + Math.floor((rest * bound) / DEFAULT_KEPT_BYTES);
};

/** scaledBound for a count of entries, kept at least 1, so that a cache scaled down still holds the entry it was given. */
export const scaledCount = (count: number, keptBytes: number): number => Math.max(1, scaledBound(count, keptBytes));
