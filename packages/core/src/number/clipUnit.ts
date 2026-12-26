/** The number of 0 to 1 nearest `value`; NaN stays NaN. */
export const clipUnit = (value: number): number => Math.min(1, Math.max(0, value));
