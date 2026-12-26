import { describe, expect, it, vi } from 'vitest';

import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { pdfReference } from '../object/pdfObject.ts';
import { inOperation } from '../testing/inOperation.ts';
import { latin1Bytes, streamBody } from '../testing/pdfBuilder.ts';

import { fontDocument } from './testing/fontDocument.ts';
import {
  CID_FONT_TYPE2,
  CODESPACE_2,
  FontCache,
  fontOf,
  glyphsOf,
  JAPAN1,
  pick,
  providerOf,
  shownBy,
  type0Font,
  warningCodes,
  warningsOf,
} from './testing/fontModels.ts';

describe('composite fonts', () => {
  it('refuses a composite string longer than its glyph budget and accepts one exactly at it', () => {
    const font = fontOf('<</Type/Font/Subtype/Type0/BaseFont/Test/Encoding/Identity-H/DescendantFonts[12 0 R]>>', [
      { number: 12, body: '<</Type/Font/Subtype/CIDFontType2/BaseFont/Test/CIDSystemInfo<</Registry(Adobe)/Ordering(Identity)/Supplement 0>>/DW 1000>>' },
    ]);
    const shown = Uint8Array.of(0, 65, 0, 66);
    const atBudget = inOperation(() => font.glyphs(shown, 2, { checks: 0 }));
    expect(atBudget.kind === 'glyphs' ? pick(atBudget.glyphs, 'cid') : atBudget.kind).toStrictEqual([65, 66]);
    expect(() => inOperation(() => font.glyphs(shown, 1, { checks: 0 }))).toThrow(ResourceLimitError);
    expect(() => inOperation(() => font.glyphs(shown, 1, { checks: 0 }))).toThrow(expect.objectContaining({ reason: 'max-glyphs' }));
  });

  it('counts the codespace checks of two fonts that share a predefined CMap in the one count they are given', () => {
    // 2000 one-code ranges in blocks of 100: the miss FFFF costs 4000 checks and the code 0000 costs 1, and splitting fails once the count passes 10,000,000.
    const ranges = Array.from({ length: 2000 }, (_, index) => `<${index.toString(16).padStart(4, '0')}>`.repeat(2));
    const wide = Array.from(
      { length: 20 },
      (_, block) => `100 begincodespacerange ${ranges.slice(block * 100, block * 100 + 100).join(' ')} endcodespacerange`,
    ).join('\n');
    const cache = new FontCache(
      fontDocument([
        { number: 10, body: type0Font('/Wide', CID_FONT_TYPE2) },
        { number: 11, body: type0Font('/Wide', CID_FONT_TYPE2) },
      ]),
      providerOf({ Wide: wide }),
      'least-recently-used',
    );
    const [first, second] = [cache.font(pdfReference(10, 0), '10.0'), cache.font(pdfReference(11, 0), '11.0')];
    const codespace = { checks: 9_992_000 };
    const shown = [first, second].map(font => {
      const result = inOperation(() => font.glyphs(Uint8Array.of(0xff, 0xff), Number.POSITIVE_INFINITY, codespace));
      return result.kind === 'glyphs' ? pick(result.glyphs, 'code') : result.kind;
    });
    expect([shown, codespace.checks]).toStrictEqual([[[0xff_ff], [0xff_ff]], 10_000_000]);
    expect(() => inOperation(() => first.glyphs(Uint8Array.of(0x00, 0x00), Number.POSITIVE_INFINITY, codespace))).toThrow(ResourceLimitError);
    expect(() => inOperation(() => first.glyphs(Uint8Array.of(0x00, 0x00), Number.POSITIVE_INFINITY, codespace))).toThrow(
      expect.objectContaining({ reason: 'codespace-checks' }),
    );
  });

  it('splits Identity-H strings into 2-byte CIDs and reads widths from W in both forms and DW', () => {
    const font = fontOf(type0Font('/Identity-H', CID_FONT_TYPE2));
    const glyphs = glyphsOf(font, Uint8Array.of(0x00, 0x41, 0x00, 0x42, 0x00, 0x96, 0x00, 0x20, 0x00, 0x00));
    expect(pick(glyphs, 'cid')).toStrictEqual([0x41, 0x42, 0x96, 0x20, 0]);
    expect(pick(glyphs, 'width')).toStrictEqual([0.5, 0.6, 0.7, 0.9, 0.9]);
    // A two-byte <0020> never takes word spacing (9.3.3).
    expect(pick(glyphs, 'wordSpace')).toStrictEqual([false, false, false, false, false]);
    expect(pick(glyphs, 'notdef')).toStrictEqual([false, false, false, false, true]);
  });

  it('maps CIDs to glyph indices through a CIDToGIDMap stream and flags glyph 0', () => {
    const map = streamBody('', '\u0000\u0000\u0000\u0007\u0000\u0000');
    const font = fontOf(type0Font('/Identity-H', `${CID_FONT_TYPE2}/CIDToGIDMap 12 0 R`), [{ number: 12, body: map }]);
    const glyphs = glyphsOf(font, Uint8Array.of(0x00, 0x01, 0x00, 0x02, 0x00, 0x09));
    expect(pick(glyphs, 'gid')).toStrictEqual([7, 0, 0]);
    expect(pick(glyphs, 'notdef')).toStrictEqual([false, true, true]);
  });

  it('applies word spacing to a single-byte code 32 of an embedded CMap', () => {
    const cmap = streamBody(
      '/Type/CMap/CMapName/Mixed',
      '2 begincodespacerange <00> <7F> <8000> <FFFF> endcodespacerange 2 begincidrange <00> <7F> 1 <8000> <FFFF> 200 endcidrange',
    );
    const font = fontOf(type0Font('12 0 R', CID_FONT_TYPE2), [{ number: 12, body: cmap }]);
    const glyphs = glyphsOf(font, Uint8Array.of(0x20, 0x80, 0x20));
    expect(pick(glyphs, 'cid')).toStrictEqual([33, 232]);
    expect(pick(glyphs, 'wordSpace')).toStrictEqual([true, false]);
  });

  it('names an embedded CMap by its parsed name when the CMapName entry cannot be read', () => {
    const cmap = streamBody(
      '/Type/CMap/CMapName 13 0 R',
      '/CMapName /Parsed def 1 begincodespacerange <00> <FF> endcodespacerange 1 begincidrange <00> <FF> 1 endcidrange',
    );
    const font = fontOf(type0Font('12 0 R', CID_FONT_TYPE2), [
      { number: 12, body: cmap },
      { number: 13, body: '<</A [ 1 2' },
    ]);
    const glyphs = glyphsOf(font, Uint8Array.of(0x41));
    expect([font.encoding, pick(glyphs, 'cid')]).toStrictEqual([
      { kind: 'cmap', name: latin1Bytes('Parsed'), predefined: false, embedded: true, writingMode: 0, available: true },
      [66],
    ]);
  });

  it('reports a string in a predefined CMap no provider supplies or one supplies empty, and reads it with a provider', () => {
    const font = type0Font('/UniJIS-UTF16-H', '/Type/Font/Subtype/CIDFontType0/BaseFont/Test/CIDSystemInfo<</Registry(Adobe)/Ordering(Japan1)/Supplement 6>>');
    const without = fontOf(font);
    expect([shownBy(without, Uint8Array.of(0x5c, 0x71)), ...without.warnings.map(warning => warning.code)]).toStrictEqual([
      { kind: 'cmap-unavailable', cmap: 'UniJIS-UTF16-H' },
      'cmap-unavailable',
      'cmap-unavailable',
    ]);
    const empty = fontOf(font, [], providerOf({ 'UniJIS-UTF16-H': '', 'Adobe-Japan1-UCS2': '' }));
    expect([shownBy(empty, Uint8Array.of(0x5c, 0x71)), ...empty.warnings.map(warning => warning.code)]).toStrictEqual([
      { kind: 'cmap-unavailable', cmap: 'UniJIS-UTF16-H' },
      'cmap-unavailable',
      'cmap-unavailable',
    ]);
    const files = {
      'UniJIS-UTF16-H':
        '/CIDSystemInfo 3 dict dup begin /Registry (Adobe) def /Ordering (Japan1) def /Supplement 6 def end def 1 begincodespacerange <0000> <FFFF> endcodespacerange 1 begincidchar <5c71> 2030 endcidchar',
      'Adobe-Japan1-UCS2': '1 begincodespacerange <0000> <FFFF> endcodespacerange 1 beginbfchar <07ee> <5c71> endbfchar',
    };
    const glyphs = glyphsOf(fontOf(font, [], providerOf(files)), Uint8Array.of(0x5c, 0x71));
    expect([...pick(glyphs, 'cid'), ...pick(glyphs, 'encodingText')]).toStrictEqual([2030, '山']);
  });

  it('builds the text a collection map gives a CID when it is first read, not when the code is shown, and once however often it is read', () => {
    // Each CID from 1 maps to 511 A followed by A, B, C… (9.10.3, bfrange: the last byte of the destination is incremented).
    const files = {
      'Adobe-Japan1-UCS2': `1 begincodespacerange <0000> <FFFF> endcodespacerange 1 beginbfrange <0001> <FFFF> <${'0041'.repeat(512)}> endbfrange`,
    };
    const cidFont = '/Type/Font/Subtype/CIDFontType0/BaseFont/Test/CIDSystemInfo<</Registry(Adobe)/Ordering(Japan1)/Supplement 6>>';
    const cids = Array.from({ length: 300 }, (_, index) => index + 1);
    using fromCharCode = vi.spyOn(String, 'fromCharCode');
    const textsBuilt = (): number => fromCharCode.mock.calls.filter(call => call.length === 512).length;
    const glyphs = glyphsOf(fontOf(type0Font('/Identity-H', cidFont), [], providerOf(files)), Uint8Array.from(cids.flatMap(cid => [cid >> 8, cid & 0xff])));
    const shown = textsBuilt();
    const texts = pick(glyphs, 'encodingText');
    const read = textsBuilt();
    pick(glyphs, 'encodingText');
    expect([shown, read, textsBuilt(), texts]).toStrictEqual([0, 300, 300, cids.map(cid => 'A'.repeat(511) + String.fromCodePoint(0x40 + cid))]);
  });

  it('consumes an invalid code by the codespace rules and selects CID 0 for it', () => {
    const cmap = streamBody('/Type/CMap', '1 begincodespacerange <8000> <80FF> endcodespacerange 1 begincidrange <8000> <80FF> 1 endcidrange');
    const glyphs = glyphsOf(fontOf(type0Font('12 0 R', CID_FONT_TYPE2), [{ number: 12, body: cmap }]), Uint8Array.of(0x90, 0x00, 0x80, 0x01));
    expect([...pick(glyphs, 'valid'), ...pick(glyphs, 'cid')]).toStrictEqual([false, true, 0, 2]);
  });

  it('selects a valid code its character mapping, else its notdef mapping, else CID 0', () => {
    // ISO 32000-1:2008, 9.7.6.3: a code with neither mapping selects CID 0.
    const cmap = streamBody('/Type/CMap', `${CODESPACE_2} 1 begincidchar <0041> 7 endcidchar 1 beginnotdefrange <0041> <0042> 9 endnotdefrange`);
    const glyphs = glyphsOf(fontOf(type0Font('12 0 R', CID_FONT_TYPE2), [{ number: 12, body: cmap }]), Uint8Array.of(0, 0x41, 0, 0x42, 0, 0x43));
    expect([pick(glyphs, 'valid'), pick(glyphs, 'cid')]).toStrictEqual([
      [true, true, true],
      [7, 9, 0],
    ]);
  });

  it('derives vertical metrics from DW2, whose default is [880 -1000], with the position vector at half the width', () => {
    const glyphs = glyphsOf(fontOf(type0Font('/Identity-V', CID_FONT_TYPE2)), Uint8Array.of(0x00, 0x41, 0x00, 0x20));
    // ISO 32000-1:2008, 9.7.4.3, EXAMPLE 2: "v = (w0 ÷ 2, 880)" and "w1 = (0, – 1000)".
    expect(pick(glyphs, 'vertical')).toStrictEqual([
      { w1: -1, vx: 0.25, vy: 0.88 },
      { w1: -1, vx: 0.45, vy: 0.88 },
    ]);
    const custom = glyphsOf(fontOf(type0Font('/Identity-V', `${CID_FONT_TYPE2}/DW2[900 -1100]`)), Uint8Array.of(0x00, 0x41));
    expect(pick(custom, 'vertical')).toStrictEqual([{ w1: -1.1, vx: 0.25, vy: 0.9 }]);
  });

  it('reads W2 in both of its forms', () => {
    const font = fontOf(type0Font('/Identity-V', `${CID_FONT_TYPE2}/W2[65[-1000 250 772 -950 300 800]100 200 -900 500 900]`));
    const glyphs = glyphsOf(font, Uint8Array.of(0x00, 0x41, 0x00, 0x42, 0x00, 0x96, 0x00, 0x20));
    expect(pick(glyphs, 'vertical')).toStrictEqual([
      { w1: -1, vx: 0.25, vy: 0.772 },
      { w1: -0.95, vx: 0.3, vy: 0.8 },
      { w1: -0.9, vx: 0.5, vy: 0.9 },
      { w1: -1, vx: 0.45, vy: 0.88 },
    ]);
  });

  it('takes the writing mode from the CMap, whatever its name says', () => {
    const cmap = streamBody('/Type/CMap/CMapName/Custom-H', '/CMapName /Custom-H def /WMode 1 def 1 begincodespacerange <0000> <FFFF> endcodespacerange');
    const writingModes = [
      fontOf(type0Font('12 0 R', CID_FONT_TYPE2), [{ number: 12, body: cmap }]),
      fontOf(type0Font('/Identity-V', CID_FONT_TYPE2)),
      fontOf(type0Font('/Identity-H', CID_FONT_TYPE2)),
    ].map(font => font.writingMode);
    expect(writingModes).toStrictEqual([1, 1, 0]);
  });

  it('takes the writing mode of a predefined CMap no provider supplies from the end of its name', () => {
    // 9.7.5.2, NOTE 1: "CMaps whose names end in H specify horizontal writing mode; those ending in V specify vertical writing mode."
    const cidFont = '/Type/Font/Subtype/CIDFontType0/BaseFont/Test/CIDSystemInfo<</Registry(Adobe)/Ordering(Japan1)/Supplement 6>>';
    expect([fontOf(type0Font('/UniJIS-UTF16-V', cidFont)).writingMode, fontOf(type0Font('/UniJIS-UTF16-H', cidFont)).writingMode]).toStrictEqual([1, 0]);
  });
});

describe('composite fonts, damaged', () => {
  it('reports a Type 0 font without an Encoding and decodes none of its strings', () => {
    const font = fontOf(`<</Type/Font/Subtype/Type0/BaseFont/Test/DescendantFonts[<<${CID_FONT_TYPE2}>>]>>`);
    expect([shownBy(font, Uint8Array.of(0, 0x41)).kind, font.encoding.kind, warningCodes(font)]).toStrictEqual([
      'undecodable',
      'unreadable',
      ['font-unreadable'],
    ]);
  });

  it.each([
    { label: 'no DescendantFonts', entry: '' },
    { label: 'an empty DescendantFonts', entry: '/DescendantFonts[]' },
    { label: 'a DescendantFonts item that is not a dictionary', entry: '/DescendantFonts[5]' },
  ])('reads the CIDs of a Type 0 font with $label and leaves its metrics unknown', ({ entry }) => {
    const font = fontOf(`<</Type/Font/Subtype/Type0/BaseFont/Test/Encoding/Identity-V${entry}>>`);
    const glyphs = glyphsOf(font, Uint8Array.of(0, 0x41));
    expect([
      font.descendant,
      font.warnings.map(warning => [warning.code, /descendant/u.test(warning.detail)]),
      pick(glyphs, 'cid'),
      pick(glyphs, 'width'),
      pick(glyphs, 'vertical'),
    ]).toStrictEqual([undefined, [['font-unreadable', true]], [0x41], [undefined], [undefined]]);
  });

  it('records the subtype and reference of a descendant CIDFont', () => {
    const referenced = fontOf('<</Type/Font/Subtype/Type0/BaseFont/Test/Encoding/Identity-H/DescendantFonts[12 0 R]>>', [
      { number: 12, body: `<<${CID_FONT_TYPE2}>>` },
    ]);
    const other = fontOf(type0Font('/Identity-H', CID_FONT_TYPE2.replace('CIDFontType2', 'CIDFontType9')));
    expect([referenced.descendant?.subtype, referenced.descendant?.reference, other.descendant?.subtype, other.descendant?.reference]).toStrictEqual([
      'CIDFontType2',
      pdfReference(12, 0),
      'other',
      undefined,
    ]);
  });

  it.each([
    { label: 'no CIDToGIDMap', entry: '', objects: [], gids: [1, 2], warnings: [] },
    { label: 'the CIDToGIDMap name Identity', entry: '/CIDToGIDMap/Identity', objects: [], gids: [1, 2], warnings: [] },
    // Table 117, CIDToGIDMap: "the glyph index for a particular CID value c shall be a 2-byte value stored in bytes 2 × c and 2 × c + 1"; the odd last byte is the high byte of CID 1.
    {
      label: 'a CIDToGIDMap stream of odd length',
      entry: '/CIDToGIDMap 12 0 R',
      objects: [{ number: 12, body: streamBody('', '\u0000\u0000\u0003') }],
      gids: [768, 0],
      warnings: [],
    },
    { label: 'a CIDToGIDMap integer', entry: '/CIDToGIDMap 5', objects: [], gids: [undefined, undefined], warnings: ['font-unreadable'] },
    {
      label: 'a CIDToGIDMap stream that cannot be decoded',
      entry: '/CIDToGIDMap 12 0 R',
      objects: [{ number: 12, body: streamBody('/Filter/Foo', '\u0000\u0001') }],
      gids: [undefined, undefined],
      warnings: ['font-unreadable'],
    },
  ])('maps CIDs to glyph indices with $label', ({ entry, objects, gids, warnings }) => {
    const font = fontOf(type0Font('/Identity-H', `${CID_FONT_TYPE2}${entry}`), objects);
    expect([pick(glyphsOf(font, Uint8Array.of(0, 1, 0, 2)), 'gid'), warningCodes(font)]).toStrictEqual([gids, warnings]);
  });

  it('gives the glyphs of a CIDFontType0 font no glyph index, whatever its CIDToGIDMap', () => {
    const font = fontOf(type0Font('/Identity-H', `${JAPAN1}/CIDToGIDMap 12 0 R`), [{ number: 12, body: streamBody('', '\u0000\u0007\u0000\u0007') }]);
    expect(pick(glyphsOf(font, Uint8Array.of(0, 1)), 'gid')).toStrictEqual([undefined]);
  });

  it.each([
    { label: 'W', entry: '/W[65[500]]', widths: [0.5, 1] },
    { label: 'W and DW', entry: '/W[65[500]]/DW 700', widths: [0.5, 0.7] },
  ])('takes the width of an unlisted CID from DW, else 1000, from $label', ({ entry, widths }) => {
    // Table 117, DW: "Default value: 1000".
    const font = fontOf(type0Font('/Identity-H', `/Type/Font/Subtype/CIDFontType2/BaseFont/Test${entry}`));
    expect(pick(glyphsOf(font, Uint8Array.of(0, 65, 0, 66)), 'width')).toStrictEqual(widths);
  });

  it.each([
    { label: 'a negative first CID', array: '[65[500] -1[600] 70[700]]' },
    { label: 'a first CID that is not an integer', array: '[65[500] 1.5[600] 70[700]]' },
    { label: 'a range whose last CID is below its first', array: '[65[500] 80 79 600 70[700]]' },
    { label: 'a range without its width', array: '[65[500] 70 72]' },
  ])('keeps the W groups before $label and reads none after it', ({ array }) => {
    const font = fontOf(type0Font('/Identity-H', `/Type/Font/Subtype/CIDFontType2/BaseFont/Test/DW 900/W${array}`));
    expect(pick(glyphsOf(font, Uint8Array.of(0, 65, 0, 70)), 'width')).toStrictEqual([0.5, 0.9]);
  });

  it.each([{ dw2: '[900]' }, { dw2: '[1 2 3]' }, { dw2: '5' }])('uses the default [880 -1000] for the malformed DW2 $dw2', ({ dw2 }) => {
    const font = fontOf(type0Font('/Identity-V', `${CID_FONT_TYPE2}/DW2 ${dw2}`));
    expect(pick(glyphsOf(font, Uint8Array.of(0, 0x41)), 'vertical')).toStrictEqual([{ w1: -1, vx: 0.25, vy: 0.88 }]);
  });

  it.each([
    {
      label: 'Identity-H over an Adobe-Japan1 descendant',
      encoding: '/Identity-H',
      cidFont: JAPAN1,
      objects: [],
      map: { name: 'Adobe-Japan1-UCS2', available: false },
      warnings: ['cmap-unavailable'],
    },
    {
      label: 'Identity-H over an Adobe-GB1 descendant',
      encoding: '/Identity-H',
      cidFont: JAPAN1.replace('Japan1', 'GB1'),
      objects: [],
      map: { name: 'Adobe-GB1-UCS2', available: false },
      warnings: ['cmap-unavailable'],
    },
    {
      label: 'Identity-H over an Adobe-CNS1 descendant',
      encoding: '/Identity-H',
      cidFont: JAPAN1.replace('Japan1', 'CNS1'),
      objects: [],
      map: { name: 'Adobe-CNS1-UCS2', available: false },
      warnings: ['cmap-unavailable'],
    },
    {
      label: 'Identity-H over an Adobe-Korea1 descendant',
      encoding: '/Identity-H',
      cidFont: JAPAN1.replace('Japan1', 'Korea1'),
      objects: [],
      map: { name: 'Adobe-Korea1-UCS2', available: false },
      warnings: ['cmap-unavailable'],
    },
    { label: 'Identity-H over an Adobe-Identity descendant', encoding: '/Identity-H', cidFont: CID_FONT_TYPE2, objects: [], map: undefined, warnings: [] },
    {
      label: 'Identity-H over a Japan1 descendant of another registry',
      encoding: '/Identity-H',
      cidFont: JAPAN1.replace('(Adobe)', '(Other)'),
      objects: [],
      map: undefined,
      warnings: [],
    },
    {
      label: 'Identity-H over a descendant whose Registry is a name',
      encoding: '/Identity-H',
      cidFont: JAPAN1.replace('(Adobe)', '/Adobe'),
      objects: [],
      map: undefined,
      warnings: [],
    },
    {
      label: 'an embedded CMap over an Adobe-Korea1 descendant',
      encoding: '12 0 R',
      cidFont: JAPAN1.replace('Japan1', 'Korea1'),
      objects: [{ number: 12, body: streamBody('/Type/CMap', CODESPACE_2) }],
      map: { name: 'Adobe-Korea1-UCS2', available: false },
      warnings: ['cmap-unavailable'],
    },
    {
      label: 'a predefined CMap over an Adobe-Identity descendant',
      encoding: '/UniJIS-UTF16-H',
      cidFont: CID_FONT_TYPE2,
      objects: [],
      map: { name: 'Adobe-Identity-UCS2', available: false },
      warnings: ['cmap-unavailable', 'cmap-unavailable'],
    },
  ])('chooses the CID-to-Unicode map of $label', ({ encoding, cidFont, objects, map, warnings }) => {
    // 9.10.2: the registry–ordering–UCS2 map serves "a predefined CMap" other than Identity-H and Identity-V, or "Adobe-GB1, Adobe-CNS1, Adobe-Japan1, or Adobe-Korea1".
    const font = fontOf(type0Font(encoding, cidFont), objects);
    expect([font.collectionMap, warningCodes(font)]).toStrictEqual([map, warnings]);
  });

  it('notes the CIDSystemInfo and Ordering a descendant names under a predefined CMap that gives its own, and loads the font when that entry cannot be read', () => {
    // GB-EUC-H gives Adobe-GB1-0, which decides the collection map; the descendant's CIDSystemInfo, object 31, names its Ordering as object 30, and object 32 cannot be parsed.
    const provider = providerOf({
      'GB-EUC-H': `/CIDSystemInfo 3 dict dup begin /Registry (Adobe) def /Ordering (GB1) def /Supplement 0 def end def ${CODESPACE_2}`,
    });
    const objects = [
      { number: 30, body: '(GB1)' },
      { number: 31, body: '<</Registry(Adobe)/Ordering 30 0 R/Supplement 0>>' },
      { number: 32, body: '<</A [ 1 2' },
    ];
    expect(
      ['31 0 R', '32 0 R', '<</Registry(Adobe)/Ordering 30 0 R/Supplement 0>>'].map(info => {
        const font = fontOf(type0Font('/GB-EUC-H', `/Type/Font/Subtype/CIDFontType2/BaseFont/Test/CIDSystemInfo ${info}/DW 500`), objects, provider);
        return [font.collectionMap, warningCodes(font), font.reads?.membership];
      }),
    ).toStrictEqual([
      [{ name: 'Adobe-GB1-UCS2', available: false }, ['cmap-unavailable'], [10, 10, 30, 31]],
      [{ name: 'Adobe-GB1-UCS2', available: false }, ['cmap-unavailable'], [10, 10, 32, 32]],
      [{ name: 'Adobe-GB1-UCS2', available: false }, ['cmap-unavailable'], [10, 10, 30, 30]],
    ]);
  });

  it('does not warn about a missing CID-to-Unicode map when a ToUnicode stream gives the text', () => {
    const toUnicode = streamBody('', `${CODESPACE_2} 1 beginbfchar <0041> <0042> endbfchar`);
    const font = fontOf(`<</Type/Font/Subtype/Type0/BaseFont/Test/Encoding/Identity-H/ToUnicode 12 0 R/DescendantFonts[<<${JAPAN1}>>]>>`, [
      { number: 12, body: toUnicode },
    ]);
    expect([font.collectionMap, warningCodes(font)]).toStrictEqual([{ name: 'Adobe-Japan1-UCS2', available: false }, []]);
  });

  it('summarises a predefined CMap by whether a provider supplied it', () => {
    const without = fontOf(type0Font('/UniJIS-UTF16-H', JAPAN1));
    const supplied = fontOf(type0Font('/UniJIS-UTF16-H', JAPAN1), [], providerOf({ 'UniJIS-UTF16-H': CODESPACE_2 }));
    const summary = { kind: 'cmap', name: latin1Bytes('UniJIS-UTF16-H'), predefined: true, embedded: false, writingMode: 0 };
    expect([without.encoding, supplied.encoding]).toStrictEqual([
      { ...summary, available: false },
      { ...summary, available: true },
    ]);
  });

  it('summarises an embedded CMap stream that cannot be decoded as unreadable', () => {
    const font = fontOf(type0Font('12 0 R', CID_FONT_TYPE2), [{ number: 12, body: streamBody('/Type/CMap/Filter/Foo', CODESPACE_2) }]);
    expect([font.encoding.kind, shownBy(font, Uint8Array.of(0, 0x41)).kind, warningCodes(font)]).toStrictEqual([
      'unreadable',
      'undecodable',
      ['font-unreadable'],
    ]);
  });

  it('reports the damage an embedded Encoding CMap holds and decodes with what it reads', () => {
    const cmap = streamBody('/Type/CMap', `${CODESPACE_2} 2 begincidrange <0010> <0001> 5 <0000> <00FF> 1 endcidrange`);
    const font = fontOf(type0Font('12 0 R', CID_FONT_TYPE2), [{ number: 12, body: cmap }]);
    expect([
      pick(glyphsOf(font, Uint8Array.of(0, 0x41)), 'cid'),
      warningsOf(font).map(warning => [warning.code, warning.detail.startsWith('the Encoding CMap')]),
    ]).toStrictEqual([[0x42], [['font-unreadable', true]]]);
  });

  it('reports ToUnicode damage before Encoding and descendant damage', () => {
    const font = fontOf('<</Type/Font/Subtype/Type0/Encoding 12 0 R/ToUnicode 13 0 R>>', [
      { number: 12, body: streamBody('', `${CODESPACE_2} 1 begincidchar <0041> -1 endcidchar`) },
      { number: 13, body: streamBody('', '1 beginbfchar <0041> <d800> endbfchar') },
    ]);
    expect(warningsOf(font)).toStrictEqual([
      { code: 'to-unicode-unreadable', detail: 'the destination <d800> has an unpaired surrogate' },
      { code: 'font-unreadable', detail: 'the Encoding CMap: a CID mapping at <0041> is malformed' },
      { code: 'font-unreadable', detail: 'the Type 0 font has no descendant CIDFont dictionary' },
    ]);
  });

  it('gives no CID for a code that only the unavailable CMap its usecmap names could map', () => {
    const cmap = streamBody('/Type/CMap', `/UniJIS-UTF16-H usecmap ${CODESPACE_2} 1 begincidchar <0041> 7 endcidchar 1 beginnotdefchar <0043> 9 endnotdefchar`);
    const font = fontOf(type0Font('12 0 R', CID_FONT_TYPE2), [{ number: 12, body: cmap }]);
    // A trailing single byte is an invalid code, which may lie in the other CMap's codespace.
    const glyphs = glyphsOf(font, Uint8Array.of(0, 0x41, 0, 0x42, 0, 0x43, 0x44));
    expect([
      pick(glyphs, 'cid'),
      pick(glyphs, 'cmapUnavailable'),
      pick(glyphs, 'width'),
      font.encoding,
      font.warnings.map(warning => [warning.code, warning.detail.includes('UniJIS-UTF16-H')]),
    ]).toStrictEqual([
      [7, undefined, 9, undefined],
      [undefined, 'UniJIS-UTF16-H', undefined, 'UniJIS-UTF16-H'],
      [0.9, undefined, 0.9, undefined],
      { kind: 'cmap', name: new Uint8Array(), predefined: false, embedded: true, writingMode: 0, available: false },
      [['cmap-unavailable', true]],
    ]);
  });
});
