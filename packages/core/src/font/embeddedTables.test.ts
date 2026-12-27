import type { TestObject } from '../testing/pdfBuilder.ts';
import type { FontModel } from './fontModel.ts';

import { describe, expect, it } from 'vitest';

import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { pdfReference } from '../object/pdfObject.ts';
import { inOperation } from '../testing/inOperation.ts';
import { streamBody } from '../testing/pdfBuilder.ts';
import { syntheticTrueType } from '../testing/syntheticTrueType.ts';

import { fontDocument } from './testing/fontDocument.ts';
import { CID_FONT_TYPE2, FontCache, fontFile2, fontOf, JAPAN1, type0Font } from './testing/fontModels.ts';

const PROGRAM =
  '000100000001000000000000636d6170000000000000001c0000003400000001000300010000000c000400280000000600000000000000413042ffff000000413042ffffffc4cfc40001000000000000';

const embeddedGlyphs = (font: FontModel): ReadonlyArray<number | undefined> | string => {
  const reading = inOperation(() => font.embeddedCmap());
  if (reading?.kind !== 'cmap') {
    return reading?.kind ?? 'none';
  }
  return [reading.cmap.glyph(0x41), reading.cmap.glyph(0x30_42), reading.cmap.glyph(0x42)];
};

describe('embedded TrueType programs', () => {
  it('reads the cmap table of a CIDFontType2 font program through its descendant descriptor', () => {
    const objects: ReadonlyArray<TestObject> = [
      { number: 12, body: '<</Type/FontDescriptor/FontName/Test/Flags 4/FontFile2 13 0 R>>' },
      { number: 13, body: streamBody('/Filter/ASCIIHexDecode', `${PROGRAM}>`) },
    ];
    const composite = fontOf(type0Font('/Identity-H', `${CID_FONT_TYPE2}/FontDescriptor 12 0 R`), objects);
    const simple = fontOf('<</Type/Font/Subtype/TrueType/BaseFont/Test/FontDescriptor 12 0 R>>', objects);
    expect([embeddedGlyphs(composite), embeddedGlyphs(simple)]).toStrictEqual([
      [5, 6, undefined],
      [5, 6, undefined],
    ]);
  });

  it('has no embedded cmap without a FontFile2 program and reports one that cannot be read', () => {
    const broken: ReadonlyArray<TestObject> = [
      { number: 12, body: '<</Type/FontDescriptor/FontName/Test/Flags 4/FontFile2 13 0 R>>' },
      { number: 13, body: streamBody('', 'not a font') },
    ];
    const none = fontOf(type0Font('/Identity-H', CID_FONT_TYPE2));
    const damaged = fontOf('<</Type/Font/Subtype/TrueType/BaseFont/Test/FontDescriptor 12 0 R>>', broken);
    expect([embeddedGlyphs(none), embeddedGlyphs(damaged)]).toStrictEqual(['none', 'unreadable']);
  });
});

describe('embedded TrueType programs, by font type', () => {
  const descriptor: TestObject = { number: 12, body: '<</Type/FontDescriptor/FontName/Test/Flags 4/FontFile2 13 0 R>>' };

  it('reads the glyph boxes of a simple TrueType font program once, on the first call', () => {
    const program = syntheticTrueType({
      name: 'Test',
      glyphs: [{ advance: 1000 }, { advance: 1000, box: [500, -120, 900, 700] }],
      characters: [[0x41, 1]],
      unitsPerEm: 2000,
    });
    const font = fontOf('<</Type/Font/Subtype/TrueType/BaseFont/Test/FontDescriptor 12 0 R>>', [descriptor, fontFile2(program)]);
    const bounds = inOperation(() => font.embeddedGlyphBounds());
    const cmap = inOperation(() => font.embeddedCmap());
    expect([bounds?.kind === 'bounds' ? bounds.bounds.bounds(1) : bounds?.kind, cmap?.kind === 'cmap' ? cmap.cmap.glyph(0x41) : cmap?.kind]).toStrictEqual([
      [0.25, -0.06, 0.45, 0.35],
      1,
    ]);
    expect(inOperation(() => font.embeddedGlyphBounds())).toBe(bounds);
    expect(inOperation(() => font.embeddedCmap())).toBe(cmap);
  });

  it('reads no FontFile2 program of a Type 1 font or of a CIDFontType0 descendant', () => {
    const program = syntheticTrueType({ name: 'Test', glyphs: [{ advance: 1000 }, { advance: 1000, box: [0, 0, 500, 500] }], characters: [[0x41, 1]] });
    const objects = [descriptor, fontFile2(program)];
    const type1 = fontOf('<</Type/Font/Subtype/Type1/BaseFont/Test/FontDescriptor 12 0 R>>', objects);
    const cidFontType0 = fontOf(type0Font('/Identity-H', `${JAPAN1}/FontDescriptor 12 0 R`), objects);
    const trueType = fontOf('<</Type/Font/Subtype/TrueType/BaseFont/Test/FontDescriptor 12 0 R>>', objects);
    expect(
      [type1, cidFontType0, trueType].map(font => [inOperation(() => font.embeddedCmap())?.kind, inOperation(() => font.embeddedGlyphBounds())?.kind]),
    ).toStrictEqual([
      [undefined, undefined],
      [undefined, undefined],
      ['cmap', 'bounds'],
    ]);
  });

  it('throws ResourceLimitError for a program that decodes past maxDecodedBytes', () => {
    const program = syntheticTrueType({ name: 'Test', glyphs: [{ advance: 1000 }], characters: [] });
    const load = (maxDecodedBytes: number): FontModel =>
      new FontCache(
        fontDocument([{ number: 10, body: '<</Type/Font/Subtype/TrueType/BaseFont/Test/FontDescriptor 12 0 R>>' }, descriptor, fontFile2(program)], {
          maxDecodedBytes,
        }),
        undefined,
        'least-recently-used',
      ).font(pdfReference(10, 0), '10.0');
    expect(inOperation(() => load(program.length).embeddedCmap())?.kind).toBe('cmap');
    expect(() => inOperation(() => load(program.length - 1).embeddedCmap())).toThrow(ResourceLimitError);
    expect(() => inOperation(() => load(program.length - 1).embeddedCmap())).toThrow(expect.objectContaining({ reason: 'max-decoded-bytes' }));
  });
});
