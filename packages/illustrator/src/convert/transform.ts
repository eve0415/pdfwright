import type { AffineMatrix } from './convertPageToItems.ts';

/** The accuracy every conversion keeps at the output, in points. */
export const ACCURACY = 0.01;

/** ISO 32000-1:2008, 8.3.4: the product of two matrices, `first` applied first. */
export const compose = (first: AffineMatrix, second: AffineMatrix): AffineMatrix => {
  const [a, b, c, d, e, f] = first;
  const [p, q, r, s, t, u] = second;
  return [a * p + b * r, a * q + b * s, c * p + d * r, c * q + d * s, e * p + f * r + t, e * q + f * s + u];
};

/** The sum and the difference of the singular values of the matrix's linear part, from (σ1 ± σ2)² = σ1² + σ2² ± 2σ1σ2, where σ1² + σ2² is the sum of the squares of its entries and σ1σ2 the absolute value of its determinant. */
export const singularValues = ([a, b, c, d]: AffineMatrix): { readonly sum: number; readonly difference: number } => {
  const squares = a * a + b * b + c * c + d * d;
  const determinant = Math.abs(a * d - b * c);
  return { sum: Math.sqrt(squares + 2 * determinant), difference: Math.sqrt(Math.max(0, squares - 2 * determinant)) };
};

/** The width a stroke of `width` drawn under `matrix` is written at, the mean of its pen's two axes, or undefined where `matrix` makes the pen an ellipse whose edge moves by more than 0.01 pt between those axes (ISO 32000-1:2008, 8.4.3.2). */
export const penWidth = (width: number, matrix: AffineMatrix): number | undefined => {
  const { sum, difference } = singularValues(matrix);
  return (width * difference) / 4 > ACCURACY ? undefined : (width * sum) / 2;
};
