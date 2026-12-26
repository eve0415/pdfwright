import type { GlyphRecord } from './positionedRunExample.ts';

import { describe, expect, it } from 'vitest';

import { loadDocument } from '../../document/loadDocument.ts';
import { extractText } from '../../inspect/text/extractText.ts';
import { syntheticTrueType } from '../../testing/syntheticTrueType.ts';

import { drawPositionedRun } from './positionedRunExample.ts';

const fontBytes = syntheticTrueType({
  name: 'Example-Regular',
  unitsPerEm: 1000,
  glyphs: [{ advance: 500 }, { advance: 650, box: [0, 0, 600, 700] }, { advance: 700, box: [0, 0, 650, 700] }, { advance: 680, box: [0, 0, 600, 650] }],
  characters: [
    [0x41, 2],
    [0x56, 3],
    [0xfb_01, 1],
  ],
});

const glyphs = (records: ReadonlyArray<GlyphRecord>) =>
  extractText(loadDocument(drawPositionedRun(fontBytes, 'xfiAV', { start: 1, end: 5 }, 'ltr', records).toBytes()), 0).glyphs.map(({ gid, text, origin }) => [
    gid,
    text,
    ...origin,
  ]);

describe('writing guide positioned run example', () => {
  // At 12 points and 1,000 units per em, the ligature advances 7.8, and A advances 7.5 of its nominal 8.4 and is raised by 1.2.
  const expected = [
    [1, 'fi', 36, 72],
    [2, 'A', 43.8, 73.2],
    [3, 'V', 51.3, 72],
  ];

  it('draws the records of harfbuzzjs 1.x at their positions', () => {
    expect(
      glyphs([
        { g: 1, cl: 1, ax: 650, ay: 0, dx: 0, dy: 0 },
        { g: 2, cl: 3, ax: 625, ay: 0, dx: 0, dy: 100 },
        { g: 3, cl: 4, ax: 680, ay: 0, dx: 0, dy: 0 },
      ]),
    ).toStrictEqual(expected);
  });

  it('draws the records of harfbuzzjs 0.x at the same positions, and refuses one without its advances', () => {
    const records = [
      { codepoint: 1, cluster: 1, xAdvance: 650, yAdvance: 0, xOffset: 0, yOffset: 0 },
      { codepoint: 2, cluster: 3, xAdvance: 625, yAdvance: 0, xOffset: 0, yOffset: 100 },
      { codepoint: 3, cluster: 4, xAdvance: 680, yAdvance: 0, xOffset: 0, yOffset: 0 },
    ];
    expect(glyphs(records)).toStrictEqual(expected);
    expect(() => glyphs([{ codepoint: 1, cluster: 1 }])).toThrow('Expected advances');
  });
});
