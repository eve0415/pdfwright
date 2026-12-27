import type { CMapProvider } from './cmap/cmapProvider.ts';
import type { FontGlyph, FontModel } from './fontModel.ts';

import { describe, expect, it, vi } from 'vitest';

import { currentMeter } from '../operation/operation.ts';
import { inOperation } from '../testing/inOperation.ts';
import { latin1Bytes, streamBody } from '../testing/pdfBuilder.ts';

import { CMap } from './cmap/cmap.ts';
import { CODESPACE_2, descriptorObject, fontOf, glyphsOf, HELVETICA_WIDTHS, SIMPLE_WIDTHS, warningCodes, warningsOf } from './testing/fontModels.ts';

// A ToUnicode or Encoding CMap stream with one bfchar for each count, mapping codes 0000 onwards to destinations of that many code units.
const bfcharStream = (...counts: ReadonlyArray<number>): string =>
  streamBody(
    '',
    `1 begincodespacerange <0000> <FFFF> endcodespacerange ${String(counts.length)} beginbfchar ${counts.map((count, index) => `<${String(index).padStart(4, '0')}> <${'4e00'.repeat(count)}>`).join(' ')} endbfchar`,
  );
const IDENTITY_ORDERING = '/Type/Font/Subtype/CIDFontType0/BaseFont/Test/CIDSystemInfo<</Registry(Adobe)/Ordering(Identity)/Supplement 0>>';
const identityType0 = (entries: string): string => `<</Type/Font/Subtype/Type0/BaseFont/Test${entries}/DescendantFonts[<<${IDENTITY_ORDERING}>>]>>`;

// A Type 0 font whose Encoding and ToUnicode CMaps share the codespace ranges, the Encoding mapping by cidrange and the ToUnicode by two bfchar entries.
const codeLengthsFont = (codespaces: string, encodingRanges: string, toUnicodeChars: string): FontModel =>
  fontOf(identityType0('/Encoding 13 0 R/ToUnicode 12 0 R'), [
    { number: 12, body: streamBody('', `${codespaces} 2 beginbfchar ${toUnicodeChars} endbfchar`) },
    { number: 13, body: streamBody('', `${codespaces} 2 begincidrange ${encodingRanges} endcidrange`) },
  ]);

// Each glyph's ToUnicode text as its font gives it, read in order in one operation, with the processed bytes that read charged.
const chargedReads = (...reads: ReadonlyArray<readonly [FontModel, FontGlyph | undefined]>): Array<[string | undefined, number]> =>
  inOperation(() =>
    reads.map(([font, glyph]) => {
      const before = currentMeter().used;
      const text = glyph === undefined ? 'no glyph' : font.toUnicodeText(glyph);
      return [text, currentMeter().used - before];
    }),
  );

describe('ToUnicode CMaps', () => {
  it('maps codes through a ToUnicode stream and reports a ToUnicode name as unreadable', () => {
    const toUnicode = streamBody('', '1 begincodespacerange <00> <FF> endcodespacerange 1 beginbfchar <41> <00660069> endbfchar');
    const mapped = fontOf(`<</Type/Font/Subtype/Type1/BaseFont/Test/ToUnicode 12 0 R${HELVETICA_WIDTHS}/FontDescriptor 11 0 R>>`, [
      descriptorObject(32),
      { number: 12, body: toUnicode },
    ]);
    expect([mapped.toUnicode, ...glyphsOf(mapped, 'AB').map(glyph => inOperation(() => mapped.toUnicodeText(glyph)))]).toStrictEqual([
      'present',
      'fi',
      undefined,
    ]);
    const named = fontOf(`<</Type/Font/Subtype/Type1/BaseFont/Test/ToUnicode/Identity-H${HELVETICA_WIDTHS}/FontDescriptor 11 0 R>>`, [descriptorObject(32)]);
    expect([named.toUnicode, ...named.warnings.map(warning => warning.code)]).toStrictEqual(['unreadable', 'to-unicode-unreadable']);
  });

  it('reports the damage a ToUnicode stream holds and keeps the stream', () => {
    const overflow = streamBody('', '1 begincodespacerange <00> <FF> endcodespacerange 1 beginbfrange <01> <04> <00FD> endbfrange');
    const damaged = streamBody('', '1 begincodespacerange <00> <FF> endcodespacerange 1 beginbfchar <41> 5 endbfchar');
    const cut = streamBody('', '1 begincodespacerange <00> <FF> endcodespacerange 1 beginbfchar <41> <0042> endbfchar <zz');
    const fonts = [overflow, damaged, cut].map(stream =>
      fontOf(`<</Type/Font/Subtype/Type1/BaseFont/Test/ToUnicode 12 0 R${SIMPLE_WIDTHS}>>`, [descriptorObject(32), { number: 12, body: stream }]),
    );
    expect(fonts.map(font => [font.toUnicode, warningCodes(font)])).toStrictEqual([
      ['present', ['to-unicode-range-overflow']],
      ['present', ['to-unicode-unreadable']],
      ['present', ['to-unicode-unreadable']],
    ]);
  });

  // ISO 32000-1:2008, 9.10.3: the CMap maps the font's codes, but some producers write them at another length, and readers such as Poppler and MuPDF look them up by value.
  it.each([
    ['1-byte codes as 2-byte codes', 'simple', '2 beginbfchar <0041> <0058> <0141> <0059> endbfchar', 'AB', ['X', undefined], [2, 1]],
    ['2-byte codes as 1-byte codes', 'composite', '1 beginbfchar <41> <0058> endbfchar', '\0A\u0001A', ['X', undefined], [1, 2]],
    ['1-byte codes at two other lengths, the shorter taken', 'simple', '2 beginbfchar <000041> <0059> <0041> <0058> endbfchar', 'A', ['X'], ['2 or 3', 1]],
    ['some codes at their own length', 'simple', '2 beginbfchar <41> <0058> <0042> <0059> endbfchar', 'AB', ['X', undefined], undefined],
    ['some codes at their own length in the CMap it uses', 'simple', '/Used usecmap 1 beginbfchar <0042> <0059> endbfchar', 'AB', ['Z', undefined], undefined],
    [
      'the 1-byte codes of a CMap of 1- and 2-byte codes as 2-byte codes',
      'mixed',
      '1 beginbfchar <0041> <0058> endbfchar',
      'A\u0081A',
      ['X', undefined],
      undefined,
    ],
    ['no code', 'simple', '', 'A', [undefined], undefined],
  ] as const)('matches the codes of a ToUnicode CMap that writes %s', (_, kind, mappings, shown, texts, lengths) => {
    const toUnicode = { number: 12, body: streamBody('', `1 begincodespacerange <00> <FF> endcodespacerange ${mappings}`) };
    const mixed = {
      number: 13,
      body: streamBody('/Type/CMap', '2 begincodespacerange <00> <7F> <8100> <81FF> endcodespacerange 1 begincidrange <00> <7F> 1 endcidrange'),
    };
    const cmapProvider: CMapProvider = { cmap: () => latin1Bytes('1 begincodespacerange <00> <FF> endcodespacerange 1 beginbfchar <41> <005A> endbfchar') };
    const font =
      kind === 'simple'
        ? fontOf(`<</Type/Font/Subtype/Type1/BaseFont/Test/ToUnicode 12 0 R${SIMPLE_WIDTHS}>>`, [descriptorObject(32), toUnicode], cmapProvider)
        : fontOf(identityType0(`/ToUnicode 12 0 R/Encoding${kind === 'mixed' ? ' 13 0 R' : '/Identity-H'}`), [toUnicode, mixed]);
    expect([glyphsOf(font, shown).map(glyph => inOperation(() => font.toUnicodeText(glyph))), warningsOf(font)]).toStrictEqual([
      texts,
      lengths === undefined
        ? []
        : [
            {
              code: 'to-unicode-unreadable',
              detail: `the CMap maps codes of length ${String(lengths[0])} and the font's codes have length ${String(lengths[1])}, so they are matched by value`,
            },
          ],
    ]);
  });

  it('gives the same warnings at each read, and the one list for a font whose CMaps report nothing', () => {
    const clean = streamBody('', '1 begincodespacerange <00> <FF> endcodespacerange 1 beginbfchar <41> <0042> endbfchar');
    const damaged = streamBody('', '1 begincodespacerange <00> <FF> endcodespacerange 1 beginbfchar <41> 5 endbfchar');
    const [simple, broken] = [clean, damaged].map(stream =>
      fontOf(`<</Type/Font/Subtype/Type1/BaseFont/Test/ToUnicode 12 0 R${SIMPLE_WIDTHS}>>`, [descriptorObject(32), { number: 12, body: stream }]),
    );
    const composite = fontOf(identityType0('/Encoding/Identity-H'), []);
    const reads = [simple?.warnings, simple?.warnings, composite.warnings, composite.warnings];
    expect([reads[0] === reads[1], reads[2] === reads[3], composite.warnings, broken && warningsOf(broken), broken && warningsOf(broken)]).toStrictEqual([
      true,
      true,
      [],
      [{ code: 'to-unicode-unreadable', detail: 'a bfchar entry is not a code and a string' }],
      [{ code: 'to-unicode-unreadable', detail: 'a bfchar entry is not a code and a string' }],
    ]);
  });

  it("builds a code's ToUnicode text when it is first read, charging 2 bytes a code unit and 96 more, and nothing to read it again or for a code it does not map", () => {
    const font = fontOf(identityType0('/Encoding/Identity-H/ToUnicode 12 0 R'), [{ number: 12, body: bfcharStream(3, 1) }]);
    const [three, one, unmapped] = glyphsOf(font, Uint8Array.of(0x00, 0x00, 0x00, 0x01, 0x00, 0x02));
    const reads = inOperation(() =>
      [three, one, three, unmapped, one].map(glyph => {
        const before = currentMeter().used;
        const text = glyph === undefined ? 'no glyph' : font.toUnicodeText(glyph);
        return [text, currentMeter().used - before];
      }),
    );
    expect(reads).toStrictEqual([
      ['\u4E00\u4E00\u4E00', 102],
      ['\u4E00', 98],
      ['\u4E00\u4E00\u4E00', 0],
      [undefined, 0],
      ['\u4E00', 0],
    ]);
  });

  it('looks up each distinct code in the ToUnicode CMap once, however often its text is read, whether the CMap maps it or not', () => {
    const font = fontOf(identityType0('/Encoding/Identity-H/ToUnicode 12 0 R'), [{ number: 12, body: bfcharStream(2) }]);
    const [mapped, unmapped, other] = glyphsOf(font, Uint8Array.of(0x00, 0x00, 0x00, 0x05, 0x00, 0x06));
    const lookups = vi.spyOn(CMap.prototype, 'unicodeText');
    const reads = inOperation(() =>
      [unmapped, mapped, unmapped, other, mapped, unmapped, other].map(glyph => {
        const before = currentMeter().used;
        const text = glyph === undefined ? 'no glyph' : font.toUnicodeText(glyph);
        return [text, currentMeter().used - before];
      }),
    );
    expect([reads, lookups.mock.calls.map(([code]) => code.value)]).toStrictEqual([
      [
        [undefined, 0],
        ['\u4E00\u4E00', 100],
        [undefined, 0],
        [undefined, 0],
        ['\u4E00\u4E00', 0],
        [undefined, 0],
        [undefined, 0],
      ],
      [5, 0, 6],
    ]);
  });

  it('charges each code of a bfrange array destination for the code units of its own string, and an empty text once', () => {
    const arrayStream = streamBody('', `${CODESPACE_2} 1 beginbfrange <0000> <0001> [<${'4e00'.repeat(5)}> <4e01>] endbfrange`);
    const array = fontOf(identityType0('/Encoding/Identity-H/ToUnicode 12 0 R'), [{ number: 12, body: arrayStream }]);
    const empty = fontOf(identityType0('/Encoding/Identity-H/ToUnicode 12 0 R'), [{ number: 12, body: bfcharStream(0) }]);
    const [five, one] = glyphsOf(array, Uint8Array.of(0x00, 0x00, 0x00, 0x01));
    const [nothing] = glyphsOf(empty, Uint8Array.of(0x00, 0x00));
    expect(chargedReads([array, five], [array, one], [array, five], [empty, nothing], [empty, nothing])).toStrictEqual([
      ['\u4E00'.repeat(5), 106],
      ['\u4E01', 98],
      ['\u4E00'.repeat(5), 0],
      ['', 96],
      ['', 0],
    ]);
  });

  it('keeps apart the ToUnicode texts of codes of different lengths whose bytes give one value or would collide in a narrower key', () => {
    const oneAndTwo = codeLengthsFont(
      '2 begincodespacerange <20> <7F> <0020> <007F> endcodespacerange',
      '<20> <7F> 0 <0020> <007F> 100',
      '<41> <0058> <0041> <0059>',
    );
    const fourAndOne = codeLengthsFont(
      '2 begincodespacerange <20> <7F> <00000020> <0000007F> endcodespacerange',
      '<20> <7F> 0 <00000020> <0000007F> 100',
      '<00000041> <0058> <42> <0059>',
    );
    const [oneByte, twoBytes] = glyphsOf(oneAndTwo, Uint8Array.of(0x41, 0x00, 0x41));
    const [fourBytes, oneByteNext] = glyphsOf(fourAndOne, Uint8Array.of(0x00, 0x00, 0x00, 0x41, 0x42));
    expect(chargedReads([oneAndTwo, oneByte], [oneAndTwo, twoBytes], [fourAndOne, fourBytes], [fourAndOne, oneByteNext])).toStrictEqual([
      ['X', 98],
      ['Y', 98],
      ['X', 98],
      ['Y', 98],
    ]);
  });

  // 513 and 600 code units are past MAX_TO_UNICODE_UNITS, and 512 is at it.
  it('warns once for a ToUnicode CMap whose destinations it cut, counting them, and not for one cut nowhere or for an Encoding CMap', () => {
    const fonts = [
      fontOf(identityType0('/Encoding/Identity-H/ToUnicode 12 0 R'), [{ number: 12, body: bfcharStream(513, 512, 600) }]),
      fontOf(identityType0('/Encoding/Identity-H/ToUnicode 12 0 R'), [{ number: 12, body: bfcharStream(513) }]),
      fontOf(identityType0('/Encoding/Identity-H/ToUnicode 12 0 R'), [{ number: 12, body: bfcharStream(512) }]),
      fontOf(identityType0('/Encoding 12 0 R'), [{ number: 12, body: bfcharStream(513) }]),
      fontOf(identityType0('/Encoding 12 0 R/ToUnicode 12 0 R'), [{ number: 12, body: bfcharStream(513) }]),
    ];
    expect(fonts.map(font => font.warnings)).toStrictEqual([
      [{ code: 'to-unicode-unreadable', detail: '2 destinations are longer than 512 code units and cut to their first 512' }],
      [{ code: 'to-unicode-unreadable', detail: '1 destination is longer than 512 code units and cut to its first 512' }],
      [],
      [],
      [{ code: 'to-unicode-unreadable', detail: '1 destination is longer than 512 code units and cut to its first 512' }],
    ]);
  });
});
