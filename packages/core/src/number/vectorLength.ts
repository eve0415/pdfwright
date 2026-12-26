// ECMA-262 leaves the results of Math.hypot, Math.pow and `**` (Number::exponentiate) implementation-approximated, and engines differ in their last bits, while they all round `+ - * /` and Math.sqrt correctly, as IEEE 754 defines them.
// Geometry therefore takes a length from vectorLength, a square as `x * x` and a cube as `x * x * x`, which reads left to right as `(x * x) * x`: keep that order when replacing `x ** 3`, since another grouping rounds differently. A power of two with an integer exponent, such as `2 ** bits`, is exact and stays.

// From here up, a square that underflowed is too small to change the sum.
const LEAST_SUM = 1e-280;

/** The length of the vector (x, y), sqrt(x × x + y × y), the same in every runtime. Where a square would overflow or underflow, the coordinates are first divided by the larger of the two. NaN when either is NaN. */
export const vectorLength = (x: number, y: number): number => {
  const sum = x * x + y * y;
  if (sum >= LEAST_SUM && sum < Infinity) {
    return Math.sqrt(sum);
  }
  const largest = Math.max(Math.abs(x), Math.abs(y));
  if (largest === 0 || largest === Infinity || Number.isNaN(largest)) {
    return largest;
  }
  const u = x / largest;
  const v = y / largest;
  return largest * Math.sqrt(u * u + v * v);
};
