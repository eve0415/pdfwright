import type { Matrix } from '../content/matrix.ts';

/** A matrix's 2 × 2 part divided by its largest entry, that entry, and the determinant of the divided part. */
interface Normalised {
  readonly largest: number;
  readonly na: number;
  readonly nb: number;
  readonly nc: number;
  readonly nd: number;
  readonly determinant: number;
}

// The 2 × 2 part of a matrix divided by its largest entry, as the stroke scale is, so that its determinant neither underflows to 0 nor overflows for a matrix whose scale is a double, with that entry and the determinant; undefined when every entry is 0 or one is not finite.
const normalised = ([a, b, c, d]: Matrix): Normalised | undefined => {
  const largest = Math.max(Math.abs(a), Math.abs(b), Math.abs(c), Math.abs(d));
  if (largest === 0 || !Number.isFinite(largest)) {
    return undefined;
  }
  const [na, nb, nc, nd] = [a / largest, b / largest, c / largest, d / largest];
  return { largest, na, nb, nc, nd, determinant: na * nd - nb * nc };
};

/** Whether an affine matrix is singular, its 2 × 2 part divided by its largest entry having a determinant of 0 (normalised as inverse normalises it), or has an entry of its 2 × 2 part that is not finite; a matrix whose inverse only overflows is not singular. */
export const singular = (matrix: Matrix): boolean => (normalised(matrix)?.determinant ?? 0) === 0;

/** The inverse of an affine matrix, or undefined for a singular one or one whose inverse is not finite: the 2 × 2 part is divided by its largest entry first, as the stroke scale is, so that its determinant neither underflows to 0 nor overflows for a matrix whose scale is a double, and the translation is mapped back through the inverse. */
export const inverse = (matrix: Matrix): Matrix | undefined => {
  const parts = normalised(matrix);
  if (parts === undefined || parts.determinant === 0) {
    return undefined;
  }
  const { largest, na, nb, nc, nd, determinant } = parts;
  const [, , , , e, f] = matrix;
  const ia = nd / determinant / largest;
  const ib = -nb / determinant / largest;
  const ic = -nc / determinant / largest;
  const id = na / determinant / largest;
  const inverted: Matrix = [ia, ib, ic, id, -(e * ia + f * ic), -(e * ib + f * id)];
  return inverted.every(value => Number.isFinite(value)) ? inverted : undefined;
};
