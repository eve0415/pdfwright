import type { DrawFont } from '../font/drawFont.ts';
import type { FontGlyph } from '../font/fontModel.ts';
import type { Matrix } from '../number/matrix.ts';

import { multiply, multiplyAt } from '../number/matrix.ts';

/**
 * A glyph a text paint draws or a text clip adds: what the renderer reads of its font (DrawFont), which holds no font model, the glyph as the font model reads the code, and the matrix that maps its glyph space, scaled by the font matrix to text space units, to page space: the text rendering matrix Trm = [Tfs × Th, 0, 0, Tfs, 0, Trise] × Tm × CTM (ISO 32000-1:2008, 9.4.4).
 * In vertical writing the text position is the glyph's origin 1, and the matrix first moves origin 0 there by the position vector's negative (9.2.4), when the font gives one.
 */
export interface DrawGlyph {
  readonly font: DrawFont;
  readonly glyph: FontGlyph;
  readonly matrix: Matrix;
  /** False after a glyph whose displacement is unknown or a string that could not be split, until a text-positioning operator sets the position again; the matrix then places the glyph where the position was last known. */
  readonly positionKnown: boolean;
}

/** The glyphs of one text paint: the glyphs the string showed, and the font and the text state that `drawGlyphAt` places each with. */
export interface DrawGlyphs {
  readonly font: DrawFont;
  readonly shown: ShownGlyphs;
  /** [Tfs×Th 0 0 Tfs 0 Trise] of ISO 32000-1:2008, 9.4.4. */
  readonly textScale: Matrix;
  readonly ctm: Matrix;
  readonly writingMode: 0 | 1;
}

/** Glyph `index` of a text paint with its text rendering matrix, Trm = [Tfs×Th 0 0 Tfs 0 Trise] × Tm × CTM (ISO 32000-1:2008, 9.4.4), from its origin 0, which vertical writing puts at −v from the text position (9.2.4); undefined past the last glyph. */
export const drawGlyphAt = ({ font, shown, textScale, ctm, writingMode }: DrawGlyphs, index: number): DrawGlyph | undefined => {
  const glyph = shown.glyphs[index];
  if (glyph === undefined) {
    return undefined;
  }
  const matrix = multiply(textScale, multiplyAt(shown.textMatrices, 6 * index, ctm));
  const vertical = writingMode === 1 ? glyph.vertical : undefined;
  return {
    font,
    glyph,
    matrix: vertical === undefined ? matrix : multiply([1, 0, 0, 1, -vertical.vx, -vertical.vy], matrix),
    positionKnown: shown.positionKnown[index] === 1,
  };
};

/**
 * The glyphs one string shows, with the text matrix in force when each is painted, packed so that a string of n glyphs holds the font's array of its glyphs, 6 × n numbers and n bytes, rather than an object and a matrix for each glyph.
 * Glyph i's text matrix is `textMatrices[6i]` to `textMatrices[6i + 5]`, [a b c d e f] as ISO 32000-1:2008, 8.3.4 writes it.
 */
export interface ShownGlyphs {
  readonly glyphs: ReadonlyArray<FontGlyph>;
  readonly textMatrices: Float64Array;
  /** For each glyph, 0 after a glyph whose displacement is unknown or a string that could not be split, until a text-positioning operator sets the position again, and 1 otherwise. */
  readonly positionKnown: Uint8Array;
}

export const NO_SHOWN_GLYPHS: ShownGlyphs = { glyphs: [], textMatrices: new Float64Array(0), positionKnown: new Uint8Array(0) };
