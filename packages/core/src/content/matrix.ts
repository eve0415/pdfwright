/** A transformation matrix [a b c d e f], standing for the 3×3 matrix with rows (a b 0), (c d 0) and (e f 1) (ISO 32000-1:2008, 8.3.4). */
export type Matrix = readonly [number, number, number, number, number, number];

export const IDENTITY: Matrix = [1, 0, 0, 1, 0, 0];

/** The matrix from the glyph space of a font other than Type 3 to text space: 1,000 glyph space units to the text space unit (ISO 32000-1:2008, 9.2.4). */
export const GLYPH_SPACE: Matrix = [1 / 1000, 0, 0, 1 / 1000, 0, 0];

/** Whether every entry of a matrix is finite: products of finite `cm` operands can overflow (ISO 32000-1:2008, 8.3.4). */
export const isFiniteMatrix = (matrix: Matrix): boolean => matrix.every(value => Number.isFinite(value));

/**
 * The product left × right: the transformation `left` followed by `right`.
 * ISO 32000-1:2008, 8.3.4: "when a new transformation is concatenated with an existing one, the matrix representing it shall be multiplied before (premultiplied with) the existing transformation matrix", so `cm` sets the CTM to multiply(operand, ctm).
 */
export const multiply = (left: Matrix, right: Matrix): Matrix => {
  const [a, b, c, d, e, f] = left;
  const [a2, b2, c2, d2, e2, f2] = right;
  return [a * a2 + b * c2, a * b2 + b * d2, c * a2 + d * c2, c * b2 + d * d2, e * a2 + f * c2 + e2, e * b2 + f * d2 + f2];
};

/** multiply(left, right) for the matrix that `values` holds at `at` to `at + 5`, read in place from an array that packs several, in the same arithmetic order. */
export const multiplyAt = (values: ArrayLike<number>, at: number, right: Matrix): Matrix => {
  const [a2, b2, c2, d2, e2, f2] = right;
  const a = values[at] ?? Number.NaN;
  const b = values[at + 1] ?? Number.NaN;
  const c = values[at + 2] ?? Number.NaN;
  const d = values[at + 3] ?? Number.NaN;
  const e = values[at + 4] ?? Number.NaN;
  const f = values[at + 5] ?? Number.NaN;
  return [a * a2 + b * c2, a * b2 + b * d2, c * a2 + d * c2, c * b2 + d * d2, e * a2 + f * c2 + e2, e * b2 + f * d2 + f2];
};

/** ISO 32000-1:2008, 8.3.4: "x′ = a × x + c × y + e" and "y′ = b × x + d × y + f". */
export const transformPoint = (matrix: Matrix, x: number, y: number): readonly [number, number] => {
  const [a, b, c, d, e, f] = matrix;
  return [a * x + c * y + e, b * x + d * y + f];
};
