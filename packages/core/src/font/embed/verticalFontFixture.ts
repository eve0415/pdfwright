// A font for vertical text: 1000 units to the em, vhea and vmtx, and a GSUB table whose vert lookups differ by script and language system.

import type { SyntheticCffOptions } from '../../testing/syntheticCff.ts';
import type { SyntheticFontOptions } from '../../testing/syntheticTrueType.ts';

import { syntheticGsub } from '../../testing/syntheticGsub.ts';

export const verticalCffOptions: SyntheticCffOptions = {
  name: 'VerticalCff-Regular',
  characters: [
    [0x41, 1],
    [0x42, 2],
  ],
  os2: { typoAscender: 800 },
  vertical: true,
  glyphs: [
    { advance: 1000 },
    { advance: 600, box: [20, -100, 570, 500], vertical: { advance: 1000, topSideBearing: 100 } },
    { advance: 800, box: [80, 0, 530, 750], vertical: { advance: 1000, topSideBearing: -50 } },
  ],
};

/** Glyph IDs of the font, by the character each draws; the `vert` glyphs are vertical alternates. */
export const VERTICAL_GLYPHS = {
  ka: 1,
  comma: 2,
  commaVert: 3,
  bar: 4,
  barVertKana: 5,
  barVertHani: 6,
  kan: 7,
  latinA: 8,
  exclamation: 9,
  voicedMark: 10,
  ga: 11,
  digitOne: 12,
} as const;

// A glyph's vertical origin is its yMax plus its top side bearing: 880 for every glyph but 1 (800) and ！ (800). A is 600 wide and 1250 high; 1 is 500 wide.
// ー's alternate is glyph 5 under kana and DFLT and glyph 6 under hani and under kana's JAN language system, so that the script and language chosen decide the glyph.
export const verticalFontOptions: SyntheticFontOptions = {
  name: 'Vertical-Regular',
  unitsPerEm: 1000,
  glyphs: [
    { advance: 1000, box: [100, -120, 900, 880] },
    { advance: 1000, box: [50, -120, 950, 880] },
    { advance: 1000, box: [100, -100, 300, 100], vertical: { advance: 1000, topSideBearing: 780 } },
    { advance: 1000, box: [700, 600, 900, 800], vertical: { advance: 1000, topSideBearing: 80 } },
    { advance: 1000, box: [50, 300, 950, 400], vertical: { advance: 1000, topSideBearing: 480 } },
    { advance: 1000, box: [450, -100, 550, 800], vertical: { advance: 1000, topSideBearing: 80 } },
    { advance: 1000, box: [400, -100, 600, 800], vertical: { advance: 1000, topSideBearing: 80 } },
    { advance: 1000, box: [50, -120, 950, 880] },
    { advance: 600, box: [0, 0, 600, 700], vertical: { advance: 1250, topSideBearing: 180 } },
    { advance: 1000, box: [450, -100, 550, 800] },
    { advance: 0, box: [800, 600, 950, 850], vertical: { advance: 0, topSideBearing: 30 } },
    { advance: 1000, box: [50, -120, 950, 880] },
    { advance: 500, box: [50, 0, 450, 700], vertical: { advance: 1000, topSideBearing: 100 } },
  ],
  characters: [
    [0x31, 12],
    [0x41, 8],
    [0x30_01, 2],
    [0x30_4b, 1],
    [0x30_4c, 11],
    [0x30_99, 10],
    [0x30_fc, 4],
    [0x6f_22, 7],
    [0xff_01, 9],
  ],
  gsub: syntheticGsub({
    scripts: [
      { tag: 'DFLT', defaultLangSys: { features: [0] } },
      { tag: 'hani', defaultLangSys: { features: [1] } },
      { tag: 'kana', defaultLangSys: { features: [0] }, languages: [['JAN ', { features: [1] }]] },
    ],
    features: [
      { tag: 'vert', lookups: [0] },
      { tag: 'vert', lookups: [1] },
    ],
    lookups: [
      { subtables: [{ format: 2, coverage: { format: 1, glyphs: [2, 4] }, substitutes: [3, 5] }] },
      { subtables: [{ format: 2, coverage: { format: 1, glyphs: [2, 4] }, substitutes: [3, 6] }] },
    ],
  }),
};
