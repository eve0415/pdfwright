import type { Matrix } from '../content/matrix.ts';

/** The inverse of an affine matrix, or undefined for a singular one: the 2 × 2 part is divided by its largest entry first, as the stroke scale is, so that its determinant neither underflows to 0 nor overflows for a matrix whose scale is a double, and the translation is mapped back through the inverse. */
export const inverse = ([a, b, c, d, e, f]: Matrix): Matrix | undefined => {
  const largest = Math.max(Math.abs(a), Math.abs(b), Math.abs(c), Math.abs(d));
  if (largest === 0 || !Number.isFinite(largest)) {
    return undefined;
  }
  const [na, nb, nc, nd] = [a / largest, b / largest, c / largest, d / largest];
  const determinant = na * nd - nb * nc;
  if (determinant === 0) {
    return undefined;
  }
  const ia = nd / determinant / largest;
  const ib = -nb / determinant / largest;
  const ic = -nc / determinant / largest;
  const id = na / determinant / largest;
  const inverted: Matrix = [ia, ib, ic, id, -(e * ia + f * ic), -(e * ib + f * id)];
  return inverted.every(value => Number.isFinite(value)) ? inverted : undefined;
};
