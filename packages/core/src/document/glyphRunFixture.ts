import type { GlyphCluster, PositionedGlyph } from '../font/embed/glyphRun.ts';
import type { TrueTypeFont } from '../font/fontFile/parseTrueTypeFont.ts';

import { parseTrueTypeFont } from '../font/fontFile/parseTrueTypeFont.ts';
import { syntheticTrueType } from '../testing/syntheticTrueType.ts';

export const glyphFont: TrueTypeFont = parseTrueTypeFont(
  syntheticTrueType({
    name: 'Positioned-Regular',
    unitsPerEm: 1000,
    glyphs: [
      { advance: 500 },
      { advance: 480, box: [0, 0, 400, 700] },
      { advance: 260, box: [0, 0, 180, 500] },
      { advance: 650, box: [0, 0, 600, 700] },
      { advance: 700, box: [0, 0, 650, 700] },
      { advance: 680, box: [0, 0, 600, 650] },
    ],
    characters: [
      [0x66, 1],
      [0x69, 2],
      [0x41, 4],
      [0x56, 5],
      [0xfb_01, 3],
    ],
  }),
);

export const hebrewFont: TrueTypeFont = parseTrueTypeFont(
  syntheticTrueType({
    name: 'Hebrew-Regular',
    unitsPerEm: 2048,
    glyphs: [{ advance: 1024 }, { advance: 768, box: [0, 0, 700, 1400] }, { advance: 512, box: [0, 0, 470, 1400] }],
    characters: [
      [0x05_d0, 1],
      [0x05_d1, 2],
    ],
  }),
);

export const positioned = (glyphId: number, xAdvance: number, yAdvance = 0, xOffset = 0, yOffset = 0): PositionedGlyph => ({
  glyphId,
  xAdvance,
  yAdvance,
  xOffset,
  yOffset,
});

export const ligaturePair: ReadonlyArray<GlyphCluster> = [
  { text: 'fi', glyphs: [positioned(3, 650)] },
  { text: 'A', glyphs: [positioned(4, 610)] },
  { text: 'V', glyphs: [positioned(5, 680)] },
];
