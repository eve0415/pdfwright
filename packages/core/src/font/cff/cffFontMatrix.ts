import type { Matrix } from '../../content/matrix.ts';
import type { CffLayout, CffOperator } from './cffTable.ts';

import { multiply } from '../../content/matrix.ts';

import { FONT_MATRIX } from './cffFormat.ts';

// Adobe Technical Note #5176, Table 9: FontMatrix defaults to [0.001 0 0 0.001 0 0].
const DEFAULT_FONT_MATRIX: Matrix = [0.001, 0, 0, 0.001, 0, 0];

const matrixOf = (operators: ReadonlyMap<number, CffOperator>): Matrix | undefined => {
  const operands = operators.get(FONT_MATRIX)?.operands;
  return operands === undefined ? undefined : [operands[0] ?? 0, operands[1] ?? 0, operands[2] ?? 0, operands[3] ?? 0, operands[4] ?? 0, operands[5] ?? 0];
};

const untranslated = (matrix: Matrix | undefined): boolean => matrix === undefined || (matrix[4] === 0 && matrix[5] === 0);

/** A glyph's effective FontMatrix, and whether neither matrix it is composed of translates the outline, which their product alone does not show, since two translations can cancel. */
export interface CffFontMatrix {
  readonly matrix: Matrix;
  readonly untranslated: boolean;
}

/**
 * Reads the FontMatrix of the glyphs of each Font DICT, by the index fdIndexOf gives.
 * It is the Top DICT's in a name-keyed font and, in a CID-keyed one, its Font DICT's followed by the Top DICT's (Adobe Technical Note #5176, 18), or whichever of the two is present; [0.001 0 0 0.001 0 0] when neither is.
 */
export const cffFontMatrixReader = (layout: CffLayout): ((index: number) => CffFontMatrix) => {
  const top = matrixOf(layout.topDict);
  return index => {
    const dict = layout.keying === 'cid' ? layout.fontDicts[index] : undefined;
    const own = dict === undefined ? undefined : matrixOf(dict.operators);
    const matrix = own === undefined ? (top ?? DEFAULT_FONT_MATRIX) : top === undefined ? own : multiply(own, top);
    return { matrix, untranslated: untranslated(top) && untranslated(own) };
  };
};

// A FontMatrix entry within a thousandth of 1 / unitsPerEm of the value expected, so that a FontMatrix written with few digits passes.
const near = (value: number, expected: number, unitsPerEm: number): boolean => Math.abs(value - expected) <= 1e-3 * (1 / unitsPerEm);

/** Whether a FontMatrix's b and c, which shear the outline, are each within a thousandth of 1 / unitsPerEm of zero. */
export const shearsWithinTolerance = (matrix: Matrix, unitsPerEm: number): boolean => near(matrix[1], 0, unitsPerEm) && near(matrix[2], 0, unitsPerEm);

/** Whether each effective FontMatrix scales the outline by 1 / unitsPerEm within a thousandth and neither matrix translates it. */
export const hasUnitsPerEmScale = (layout: CffLayout, unitsPerEm: number): boolean => {
  const scale = 1 / unitsPerEm;
  const matrixFor = cffFontMatrixReader(layout);
  return layout.fontDicts.every((_dict, index) => {
    const found = matrixFor(index);
    if (!found.untranslated) {
      return false;
    }
    const { matrix } = found;
    return near(matrix[0], scale, unitsPerEm) && near(matrix[3], scale, unitsPerEm) && shearsWithinTolerance(matrix, unitsPerEm);
  });
};
