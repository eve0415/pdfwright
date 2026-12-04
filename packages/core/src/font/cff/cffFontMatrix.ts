import type { CffLayout, CffOperator } from './cffTable.ts';

// Adobe Technical Note #5176, Table 9: the escaped FontMatrix operator (12 7) defaults to [0.001 0 0 0.001 0 0].
const FONT_MATRIX = 1207;
const DEFAULT_FONT_MATRIX = [0.001, 0, 0, 0.001, 0, 0] as const;

type FontMatrix = readonly [number, number, number, number, number, number];

const matrixOf = (operators: ReadonlyMap<number, CffOperator>): FontMatrix | undefined => {
  const operands = operators.get(FONT_MATRIX)?.operands;
  return operands === undefined ? undefined : [operands[0] ?? 0, operands[1] ?? 0, operands[2] ?? 0, operands[3] ?? 0, operands[4] ?? 0, operands[5] ?? 0];
};

// The linear part of the matrix that applies `first`, then `second`, as PostScript's concat composes them.
const concat = (first: FontMatrix, second: FontMatrix): FontMatrix => [
  first[0] * second[0] + first[1] * second[2],
  first[0] * second[1] + first[1] * second[3],
  first[2] * second[0] + first[3] * second[2],
  first[2] * second[1] + first[3] * second[3],
  0,
  0,
];

const untranslated = (matrix: FontMatrix | undefined): boolean => matrix === undefined || (matrix[4] === 0 && matrix[5] === 0);

/** Reads the effective FontMatrix by Font DICT index, or undefined when either matrix translates the outline. */
export const cffFontMatrixReader = (layout: CffLayout): ((index: number) => FontMatrix | undefined) => {
  const top = matrixOf(layout.topDict);
  return index => {
    const dict = layout.fontDicts[index];
    if (dict === undefined || !untranslated(top)) {
      return undefined;
    }
    const own = layout.keying === 'cid' ? matrixOf(dict.operators) : undefined;
    if (!untranslated(own)) {
      return undefined;
    }
    return own === undefined ? (top ?? DEFAULT_FONT_MATRIX) : top === undefined ? own : concat(own, top);
  };
};

// A FontMatrix entry within a thousandth of 1 / unitsPerEm of the value expected, so that a FontMatrix written with few digits passes.
const near = (value: number, expected: number, unitsPerEm: number): boolean => Math.abs(value - expected) <= 1e-3 * (1 / unitsPerEm);

/** Whether a FontMatrix's b and c, which shear the outline, are each within a thousandth of 1 / unitsPerEm of zero. */
export const shearsWithinTolerance = (matrix: FontMatrix, unitsPerEm: number): boolean => near(matrix[1], 0, unitsPerEm) && near(matrix[2], 0, unitsPerEm);

/** Whether each effective FontMatrix scales the outline by 1 / unitsPerEm within a thousandth and neither matrix translates it. */
export const hasUnitsPerEmScale = (layout: CffLayout, unitsPerEm: number): boolean => {
  const scale = 1 / unitsPerEm;
  const matrixFor = cffFontMatrixReader(layout);
  return layout.fontDicts.every((_dict, index) => {
    const matrix = matrixFor(index);
    return matrix !== undefined && near(matrix[0], scale, unitsPerEm) && near(matrix[3], scale, unitsPerEm) && shearsWithinTolerance(matrix, unitsPerEm);
  });
};
