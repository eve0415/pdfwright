import type { OpenTypeFont } from '@pdfwright/core';

import { parseOpenTypeFont } from '@pdfwright/core';

import { syntheticCff } from '../../../core/src/testing/syntheticCff.ts';
import { i16, syntheticTrueType, u16 } from '../../../core/src/testing/syntheticTrueType.ts';

// At 1,024 units to the em every coordinate below is a multiple of 1/16 em, so a label at 16 or 64 points is exact in binary.
const UNITS_PER_EM = 1024;

// The OpenType glyf entry of one contour of four on-curve points, (64, 0), (192, 0), (192, 704) and (64, 704), whose header xMin is 64: the generator writes a glyph's left side bearing as the xMin of its box, so the box that writes 192 to hmtx goes with these bytes for an lsb that differs from xMin by 128.
const SHIFTED = [...i16(1, 64, 0, 192, 704), ...u16(3, 0), 0x01, 0x01, 0x01, 0x01, ...i16(64, 128, 0, -128), ...i16(0, 0, 704, 0)];

/**
 * A TrueType font for outlined labels, at 1,024 units to the em:
 * - `o` (glyph 1), two contours of quadratic curves, the inner one wound the other way, so that it is a counter under the nonzero rule;
 * - `=` (glyph 2), a composite of the bar `_` (glyph 5) placed twice, 256 units apart;
 * - `x` (glyph 3), a base for U+0323 (glyph 4), a mark below, and U+0301 (glyph 6), a mark above, each left of its own origin, the mark above 64 units higher than it is placed, so that placing it moves its origin down;
 * - a space (glyph 7), with no outline;
 * - `l` (glyph 8), whose hmtx left side bearing is 192 and whose glyf xMin is 64, so that it is drawn 128 units right of its contour's points (OpenType 1.9.1, glyf, Phantom Points);
 * - .notdef (glyph 0), a rectangle.
 */
export const labelTrueTypeProgram = (): Uint8Array =>
  syntheticTrueType({
    name: 'Label-TrueType',
    unitsPerEm: UNITS_PER_EM,
    glyphs: [
      { advance: 512, box: [64, 0, 448, 768] },
      {
        advance: 448,
        box: [0, 0, 384, 384],
        contours: [
          [
            [192, 0, true],
            [0, 0, false],
            [0, 192, true],
            [0, 384, false],
            [192, 384, true],
            [384, 384, false],
            [384, 192, true],
            [384, 0, false],
          ],
          [
            [192, 96, true],
            [288, 96, false],
            [288, 192, true],
            [288, 288, false],
            [192, 288, true],
            [96, 288, false],
            [96, 192, true],
            [96, 96, false],
          ],
        ],
      },
      {
        advance: 512,
        box: [64, 64, 448, 448],
        components: [
          { glyph: 5, offset: [0, 0], words: true },
          { glyph: 5, offset: [0, 256], words: true },
        ],
      },
      { advance: 512, box: [64, 0, 448, 640] },
      { advance: 0, box: [-320, -192, -192, -64] },
      { advance: 512, box: [64, 64, 448, 192] },
      { advance: 0, box: [-320, 768, -192, 896] },
      { advance: 256 },
      { advance: 384, box: [192, 0, 320, 704], data: SHIFTED },
    ],
    characters: [
      [0x6f, 1],
      [0x3d, 2],
      [0x78, 3],
      [0x3_23, 4],
      [0x5f, 5],
      [0x3_01, 6],
      [0x20, 7],
      [0x6c, 8],
    ],
  });

/** `labelTrueTypeProgram`, parsed. */
export const labelTrueType = (): OpenTypeFont => parseOpenTypeFont(labelTrueTypeProgram());

// Adobe Technical Note #5177, 3.2: a Type 2 integer operand from −1131 to 1131.
const operand = (value: number): Array<number> => {
  if (value >= -107 && value <= 107) {
    return [value + 139];
  }
  const magnitude = Math.abs(value) - 108;
  return [(magnitude >> 8) + (value > 0 ? 247 : 251), magnitude & 0xff];
};
const operands = (...values: ReadonlyArray<number>): Array<number> => values.flatMap(operand);

// Adobe Technical Note #5177, 4.1 and 4.4: rmoveto (21), rlineto (5), rrcurveto (8) and endchar (14). An outer square from (64, 0) to (576, 512), anticlockwise, and a counter from (192, 128) to (448, 384), clockwise, whose bottom side is a cubic curve from (448, 128) through the control points (384, 48) and (240, 112), which are not symmetric, back to (192, 128).
const COUNTER = [
  ...operands(64, 0),
  21,
  ...operands(512, 0, 0, 512, -512, 0),
  5,
  ...operands(128, -384),
  21,
  ...operands(0, 256, 256, 0, 0, -256),
  5,
  ...operands(-64, -80, -144, 64, -48, 16),
  8,
  14,
];

/** A CFF font for outlined labels, at 1,024 units to the em, whose `あ` (glyph 1) is a square with a square counter whose bottom side is a cubic curve. */
export const labelCffProgram = (): Uint8Array =>
  syntheticCff({
    name: 'Label-CFF',
    unitsPerEm: UNITS_PER_EM,
    glyphs: [{ advance: 512 }, { advance: 640, box: [64, 0, 576, 512], data: COUNTER }],
    characters: [[0x30_42, 1]],
  });

/** `labelCffProgram`, parsed. */
export const labelCff = (): OpenTypeFont => parseOpenTypeFont(labelCffProgram());
