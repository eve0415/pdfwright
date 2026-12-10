/** The default of renderPage's `keptStateScaleBytes`: 33,554,432 (32 MiB), at which every bound it scales is its own default. */
export const DEFAULT_KEPT_STATE_SCALE_BYTES = 33_554_432;

/**
 * `bound`, a non-negative safe integer of at most 2^24 that a renderPage call's state kept across paints is held to by default, scaled by `keptStateScaleBytes / DEFAULT_KEPT_STATE_SCALE_BYTES` and rounded down: `bound` itself at the default, 0 at 0.
 * It is computed exactly in integers: with keptStateScaleBytes = q × 2^25 + r, the result is q × bound + ⌊r × bound / 2^25⌋, and both products stay below 2^53 for any safe integer `keptStateScaleBytes`.
 */
export const scaledBound = (bound: number, keptStateScaleBytes: number): number => {
  const whole = Math.floor(keptStateScaleBytes / DEFAULT_KEPT_STATE_SCALE_BYTES);
  const rest = keptStateScaleBytes - whole * DEFAULT_KEPT_STATE_SCALE_BYTES;
  return whole * bound + Math.floor((rest * bound) / DEFAULT_KEPT_STATE_SCALE_BYTES);
};

/** scaledBound for a count of entries, kept at least 1, so that a cache scaled down still holds the entry it was given. */
export const scaledCount = (count: number, keptStateScaleBytes: number): number => Math.max(1, scaledBound(count, keptStateScaleBytes));
