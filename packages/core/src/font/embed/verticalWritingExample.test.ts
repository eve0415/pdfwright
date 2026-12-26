import { describe, expect, it } from 'vitest';

import { loadDocument } from '../../document/loadDocument.ts';
import { extractText } from '../../inspect/text/extractText.ts';
import { syntheticTrueType } from '../../testing/syntheticTrueType.ts';
import { VERTICAL_GLYPHS, verticalFontOptions } from '../testing/verticalFontFixture.ts';

import { writeVerticalLine } from './verticalWritingExample.ts';

describe('readme vertical writing example', () => {
  it('shows the line top to bottom with the vertical alternates of its language system', () => {
    const saved = writeVerticalLine(syntheticTrueType(verticalFontOptions), 'かー、漢');
    const glyphs = extractText(loadDocument(saved.toBytes()), 0).glyphs;
    // Under kana's JAN language system ー takes glyph 6, where the default language system gives glyph 5.
    expect(glyphs.map(glyph => [glyph.gid, glyph.text, glyph.writingMode])).toStrictEqual([
      [VERTICAL_GLYPHS.ka, 'か', 1],
      [VERTICAL_GLYPHS.barVertHani, 'ー', 1],
      [VERTICAL_GLYPHS.commaVert, '、', 1],
      [VERTICAL_GLYPHS.kan, '漢', 1],
    ]);
  });
});
