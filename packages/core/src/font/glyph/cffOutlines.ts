import type { Matrix } from '../../content/matrix.ts';
import type { CffCharset, CffEncoding, CffPredefinedExpert } from '../cff/cffCharset.ts';
import type { CffLayout, CffOperator } from '../cff/cffTable.ts';
import type { CharstringVisitor } from '../cff/charstring.ts';
import type { GlyphPath, OutlineWork } from './glyphPath.ts';

import { multiply } from '../../content/matrix.ts';
import { ParseError } from '../../error/parseError.ts';
import { readCffCharset, readCffEncoding } from '../cff/cffCharset.ts';
import { FONT_MATRIX } from '../cff/cffFormat.ts';
import { checkCffTable, fdIndexOf } from '../cff/cffTable.ts';
import { CharstringRefusalError, walkGlyph } from '../cff/charstring.ts';
import { STANDARD_ENCODING } from '../encoding/simpleEncodings.ts';

import { GlyphPathBuilder } from './glyphPath.ts';

// Adobe Technical Note #5176, Table 9: FontMatrix defaults to [0.001 0 0 0.001 0 0].
const DEFAULT_FONT_MATRIX = [0.001, 0, 0, 0.001, 0, 0] as const satisfies Matrix;

const matrixOf = (operators: ReadonlyMap<number, CffOperator>): Matrix | undefined => {
  const operands = operators.get(FONT_MATRIX)?.operands;
  return operands === undefined ? undefined : [operands[0] ?? 0, operands[1] ?? 0, operands[2] ?? 0, operands[3] ?? 0, operands[4] ?? 0, operands[5] ?? 0];
};

/** A CFF glyph's outline in charstring units, its advance width in those units, and the FontMatrix that maps them to text space. */
export interface CffGlyph {
  readonly path: GlyphPath;
  readonly advance: number;
  readonly matrix: Matrix;
}

/** The outlines, charset and built-in encoding of a CFF font program. */
export interface CffOutlines {
  readonly layout: CffLayout;
  readonly glyphCount: number;
  readonly charset: CffCharset | CffPredefinedExpert;
  /** The built-in encoding of a name-keyed font, read on the first call, or the ParseError readCffEncoding threw for a damaged one, returned on every call rather than thrown; undefined for a CID-keyed font. */
  readonly encoding: () => CffEncoding | CffPredefinedExpert | ParseError | undefined;
  /**
   * The outline of a glyph from 0 to glyphCount − 1, walked by walkGlyph in its lenient mode, each moveto closing the contour before it.
   * The seac form of endchar in a name-keyed font draws the accent, the glyph StandardEncoding names by `achar`, moved by (adx, ady), and then the base glyph `bchar`, after the glyph's own path, as FreeType does.
   * The points of the path and the steps of each charstring walked are added to `work`, the steps also when the glyph is refused.
   * `budget`, no limit by default, caps the steps of those walks together, below the limit walkGlyph gives each; a glyph that passes it is refused with kind `steps` at the step past it.
   * Throws CharstringRefusalError for a glyph walkGlyph refuses, a seac in a CID-keyed font, inside a seac component or naming a character the font lacks, and ResourceLimitError past the outline limits of GlyphPathBuilder.
   */
  readonly outline: (glyph: number, work?: OutlineWork, budget?: number) => CffGlyph;
}

/**
 * Reads a CFF font program, bare (FontFile3 with Subtype Type1C or CIDFontType0C, ISO 32000-1:2008, Table 126) or the `CFF ` table of an OpenType font, whose glyph count `maxpGlyphs` then checks; checkCffTable checks its structure in its lenient mode, so that a fault no outline depends on does not lose the font, and readCffCharset reads its charset.
 * A glyph's FontMatrix is the Top DICT's in a name-keyed font and, in a CID-keyed one, its Font DICT's followed by the Top DICT's (Adobe Technical Note #5176, 18), or whichever of the two is present; [0.001 0 0 0.001 0 0] when neither is.
 * Throws what checkCffTable and readCffCharset throw for a damaged table.
 */
export const readCffOutlines = (table: Uint8Array, maxpGlyphs?: number): CffOutlines => cffOutlinesOf(table, checkCffTable(table, maxpGlyphs, 'lenient'));

/** The outlines of a CFF font program whose structure checkCffTable has already checked into `layout`, as readCffOutlines reads them; throws what readCffCharset throws for a damaged charset. */
export const cffOutlinesOf = (table: Uint8Array, layout: CffLayout): CffOutlines => {
  const glyphCount = layout.charStrings.count;
  const charset = readCffCharset(table, layout);
  const top = matrixOf(layout.topDict);
  const matrices = layout.fontDicts.map(dict => {
    const own = layout.keying === 'cid' ? matrixOf(dict.operators) : undefined;
    return own === undefined ? (top ?? DEFAULT_FONT_MATRIX) : top === undefined ? own : multiply(own, top);
  });
  let encoding: CffEncoding | CffPredefinedExpert | ParseError | undefined;

  // What one outline is drawn into: its path, and the steps its walks have taken and may take together.
  interface Drawing {
    readonly builder: GlyphPathBuilder;
    readonly budget: number;
    steps: number;
  }

  const walk = (glyph: number, drawing: Drawing, dx: number, dy: number, inSeac: boolean): number => {
    const { builder, steps: before } = drawing;
    let accented: readonly [number, number, number, number] | undefined;
    const visitor: CharstringVisitor = {
      moveTo: (x, y) => {
        builder.moveTo(x + dx, y + dy);
      },
      lineTo: (x, y) => {
        builder.lineTo(x + dx, y + dy);
      },
      curveTo: (x1, y1, x2, y2, x3, y3) => {
        builder.cubicTo(x1 + dx, y1 + dy, x2 + dx, y2 + dy, x3 + dx, y3 + dy);
      },
      seac: (adx, ady, bchar, achar) => {
        accented = [adx, ady, bchar, achar];
      },
      steps: count => {
        drawing.steps = before + count;
      },
    };
    const { width } = walkGlyph(table, layout, glyph, visitor, drawing.budget - before, 'lenient');
    builder.close();
    if (accented !== undefined) {
      const [adx, ady, bchar, achar] = accented;
      // Adobe Technical Note #5177, Appendix C: seac composes two glyphs of StandardEncoding, and it is defined for name-keyed fonts only.
      const component = (code: number): number => {
        const name = Number.isInteger(code) ? STANDARD_ENCODING[code] : undefined;
        const found = name === undefined || charset.kind !== 'charset' ? undefined : charset.glyphNamed(name);
        if (inSeac || layout.keying === 'cid' || found === undefined) {
          throw new CharstringRefusalError('seac', `glyph ${String(glyph)} composes a character seac cannot draw from this font`, 0, 0);
        }
        return found;
      };
      const accent = component(achar);
      const base = component(bchar);
      walk(accent, drawing, dx + adx, dy + ady, true);
      walk(base, drawing, dx, dy, true);
    }
    return width;
  };

  return {
    layout,
    glyphCount,
    charset,
    encoding: () => {
      if (layout.keying === 'cid') {
        return undefined;
      }
      if (charset.kind !== 'charset') {
        return charset;
      }
      if (encoding === undefined) {
        try {
          encoding = readCffEncoding(table, layout, charset);
        } catch (error) {
          if (!(error instanceof ParseError)) {
            throw error;
          }
          encoding = error;
        }
      }
      return encoding;
    },
    outline: (glyph, work = { points: 0, components: 0, steps: 0 }, budget = Number.POSITIVE_INFINITY) => {
      if (!Number.isInteger(glyph) || glyph < 0 || glyph >= glyphCount) {
        throw new CharstringRefusalError('invalid', `glyph ${String(glyph)} is not one of the program's ${String(glyphCount)} glyphs`, 0, 0);
      }
      const drawing: Drawing = { builder: new GlyphPathBuilder(), budget, steps: 0 };
      let advance: number;
      try {
        advance = walk(glyph, drawing, 0, 0, false);
      } finally {
        work.steps += drawing.steps;
      }
      const path = drawing.builder.build();
      work.points += path.points.length / 2;
      return { path, advance, matrix: matrices[fdIndexOf(table, layout, glyph)] ?? DEFAULT_FONT_MATRIX };
    },
  };
};
