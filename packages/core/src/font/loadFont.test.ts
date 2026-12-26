import type { PdfDirectObject, PdfReference } from '../object/pdfObject.ts';
import type { TestObject } from '../testing/pdfBuilder.ts';
import type { CMapProvider } from './cmap/cmapProvider.ts';
import type { FontGlyph, FontModel, FontString, FontWarning } from './fontModel.ts';
import type { TrueTypeGlyphBounds } from './trueType/glyphBounds.ts';

import * as fc from 'fast-check';
import { describe, expect, it, vi } from 'vitest';

import { internalsOf } from '../document/documentInternals.ts';
import { EditedObjects } from '../document/editedObjects.ts';
import { loadDocument } from '../document/loadDocument.ts';
import { RecencyMap } from '../document/recencyMap.ts';
import { GenerationMismatchError } from '../error/generationMismatchError.ts';
import { ParseError } from '../error/parseError.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { listFonts } from '../inspect/fonts/listFonts.ts';
import { PdfDictionaryEntries, pdfArray, pdfDictionary, pdfInteger, pdfName, pdfReference } from '../object/pdfObject.ts';
import { currentMeter, operationBudgets, withBudgets } from '../operation/operation.ts';
import { inOperation } from '../testing/inOperation.ts';
import { buildPdf, latin1Bytes, latin1Text, streamBody } from '../testing/pdfBuilder.ts';
import { syntheticTrueType } from '../testing/syntheticTrueType.ts';
import { textPdfBytes } from '../testing/textPdf.ts';
import { MAX_OBJECT_NUMBER } from '../xref/xrefSection.ts';

import { MAX_FONT_CACHE_BYTES } from './boundedFonts.ts';
import { CMap } from './cmap/cmap.ts';
import { FontCache as FontCacheOutsideOperation } from './fontCache.ts';
import { compareFontValues, fontDictionaryForm, MAX_COMPARED_FONT_STEPS } from './fontValueComparison.ts';
import { fontKey, fontResourceOwner, graphicsStateFontOwner, MAX_CACHED_CODES } from './loadFont.ts';
import { ReadSet } from './readSet.ts';
import { fontDocument } from './testing/fontDocument.ts';
import { writtenForm } from './writtenForm.ts';

// A FontCache whose reads run inside an operation, as they do when a page's fonts are loaded.
class FontCache extends FontCacheOutsideOperation {
  override font(...args: Parameters<FontCacheOutsideOperation['font']>): ReturnType<FontCacheOutsideOperation['font']> {
    return inOperation(() => super.font(...args));
  }
}

// Object 10 is the font; the other objects are what it refers to.
const fontOf = (font: string, objects: ReadonlyArray<TestObject> = [], provider?: CMapProvider): FontModel =>
  new FontCache(fontDocument([{ number: 10, body: font }, ...objects]), provider, 'least-recently-used').font(pdfReference(10, 0), '10.0');

// A string shown with no glyph limit and a codespace check count of its own.
const shownBy = (font: FontModel, string: Uint8Array): FontString => inOperation(() => font.glyphs(string, Number.POSITIVE_INFINITY, { checks: 0 }));

// A model's warnings, read in an operation, which charges each CMap problem the read walks.
const warningsOf = (font: FontModel): ReadonlyArray<FontWarning> => inOperation(() => font.warnings);

const glyphsOf = (font: FontModel, string: Uint8Array | string): ReadonlyArray<FontGlyph> => {
  const result = shownBy(font, typeof string === 'string' ? latin1Bytes(string) : string);
  if (result.kind !== 'glyphs') {
    throw new Error(`the string does not split: ${result.kind}`);
  }
  return result.glyphs;
};

const pick = <K extends keyof FontGlyph>(glyphs: ReadonlyArray<FontGlyph>, field: K): Array<FontGlyph[K]> => glyphs.map(glyph => glyph[field]);

const providerOf = (files: Readonly<Record<string, string>>): CMapProvider => ({
  cmap: name => (name in files ? latin1Bytes(files[name] ?? '') : undefined),
});

const HELVETICA_WIDTHS =
  '/FirstChar 32/LastChar 65/Widths[278 278 355 556 556 889 667 191 333 333 389 584 278 333 278 278 556 556 556 556 556 556 556 556 556 556 278 278 584 584 584 556 1015 667]';
const descriptorObject = (flags: number, extra = ''): TestObject => ({
  number: 11,
  body: `<</Type/FontDescriptor/FontName/Test/Flags ${String(flags)}/MissingWidth 250${extra}>>`,
});

describe('simple fonts', () => {
  it('refuses a string longer than its glyph budget and accepts one exactly at it', () => {
    const font = fontOf('<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>');
    const atBudget = inOperation(() => font.glyphs(latin1Bytes('AAA'), 3, { checks: 0 }));
    expect(atBudget.kind === 'glyphs' ? pick(atBudget.glyphs, 'glyphName') : atBudget.kind).toStrictEqual(['A', 'A', 'A']);
    expect(() => inOperation(() => font.glyphs(latin1Bytes('AAA'), 2, { checks: 0 }))).toThrow(ResourceLimitError);
    expect(() => inOperation(() => font.glyphs(latin1Bytes('AAA'), 2, { checks: 0 }))).toThrow(expect.objectContaining({ reason: 'max-glyphs' }));
  });

  it('names codes by a predefined encoding and takes widths from Widths', () => {
    const font = fontOf(`<</Type/Font/Subtype/Type1/BaseFont/Test/Encoding/WinAnsiEncoding${HELVETICA_WIDTHS}/FontDescriptor 11 0 R>>`, [descriptorObject(32)]);
    const glyphs = glyphsOf(font, 'A \u0080');
    expect(pick(glyphs, 'glyphName')).toStrictEqual(['A', 'space', 'Euro']);
    expect(pick(glyphs, 'encodingText')).toStrictEqual(['A', ' ', '€']);
    // Table 111, Widths: "For character codes outside the range FirstChar to LastChar, the value of MissingWidth from the FontDescriptor entry for this font shall be used."
    expect(pick(glyphs, 'width')).toStrictEqual([0.667, 0.278, 0.25]);
    expect(pick(glyphs, 'wordSpace')).toStrictEqual([false, true, false]);
  });

  it('applies Differences over a BaseEncoding and flags .notdef', () => {
    const font = fontOf(
      '<</Type/Font/Subtype/Type1/BaseFont/Test/Encoding<</BaseEncoding/MacRomanEncoding/Differences[65/B/C 67/.notdef]>>/FontDescriptor 11 0 R>>',
      [descriptorObject(32)],
    );
    const glyphs = glyphsOf(font, 'ABC\u0080');
    expect(pick(glyphs, 'glyphName')).toStrictEqual(['B', 'C', '.notdef', 'Adieresis']);
    expect(pick(glyphs, 'notdef')).toStrictEqual([false, false, true, false]);
  });

  it('takes StandardEncoding as the base of a nonsymbolic Type 1 font and no base for a symbolic one', () => {
    const nonsymbolic = fontOf('<</Type/Font/Subtype/Type1/BaseFont/Test/FontDescriptor 11 0 R>>', [descriptorObject(32)]);
    const symbolic = fontOf('<</Type/Font/Subtype/Type1/BaseFont/Test/FontDescriptor 11 0 R>>', [descriptorObject(4)]);
    expect(pick(glyphsOf(nonsymbolic, "'`"), 'glyphName')).toStrictEqual(['quoteright', 'quoteleft']);
    expect(pick(glyphsOf(symbolic, "'`"), 'glyphName')).toStrictEqual([undefined, undefined]);
  });

  it('uses the built-in encodings of the standard Symbol and ZapfDingbats fonts', () => {
    const symbol = fontOf('<</Type/Font/Subtype/Type1/BaseFont/Symbol>>');
    const dingbats = fontOf('<</Type/Font/Subtype/Type1/BaseFont/ZapfDingbats>>');
    expect(pick(glyphsOf(symbol, 'a'), 'encodingText')).toStrictEqual(['α']);
    expect(pick(glyphsOf(dingbats, '!'), 'encodingText')).toStrictEqual(['✁']);
  });

  it('fills the undefined entries of a nonsymbolic TrueType font from StandardEncoding, and only those of a TrueType font', () => {
    // 9.6.6.4: "Finally, any undefined entries in the table shall be filled using StandardEncoding." MacRomanEncoding leaves code 255 (octal) undefined, and StandardEncoding names it guilsinglright.
    const trueType = fontOf('<</Type/Font/Subtype/TrueType/BaseFont/Test/Encoding/MacRomanEncoding/FontDescriptor 11 0 R>>', [descriptorObject(32)]);
    const type1 = fontOf('<</Type/Font/Subtype/Type1/BaseFont/Test/Encoding/MacRomanEncoding/FontDescriptor 11 0 R>>', [descriptorObject(32)]);
    const shown = Uint8Array.of(0o255, 0x41);
    expect([pick(glyphsOf(trueType, shown), 'glyphName'), pick(glyphsOf(type1, shown), 'glyphName')]).toStrictEqual([
      ['guilsinglright', 'A'],
      [undefined, 'A'],
    ]);
  });

  it('reports unknown widths for a font without Widths that is not a standard 14 font', () => {
    const font = fontOf('<</Type/Font/Subtype/Type1/BaseFont/Test/FontDescriptor 11 0 R>>', [descriptorObject(32)]);
    expect(pick(glyphsOf(font, 'A'), 'width')).toStrictEqual([undefined]);
    expect(font.warnings.map(warning => warning.code)).toStrictEqual(['widths-unknown']);
  });

  it('reports unknown widths for a font whose Widths has an item that is not a number for a code, and keeps the others', () => {
    const font = fontOf('<</Type/Font/Subtype/Type1/BaseFont/Test/FirstChar 65/Widths[500 null 600]/FontDescriptor 11 0 R>>', [descriptorObject(32)]);
    expect(pick(glyphsOf(font, 'ABC'), 'width')).toStrictEqual([0.5, 0.25, 0.6]);
    expect(font.warnings.map(warning => warning.code)).toStrictEqual(['widths-unknown']);
  });

  it('takes the widths of a standard 14 font without Widths from its bundled metrics, by glyph name', () => {
    const helvetica = fontOf('<</Type/Font/Subtype/Type1/BaseFont/Helvetica/Encoding<</Differences[66/a1]>>>>');
    const symbol = fontOf('<</Type/Font/Subtype/Type1/BaseFont/Symbol>>');
    expect([...pick(glyphsOf(helvetica, 'A B'), 'width'), ...pick(glyphsOf(symbol, 'a'), 'width')]).toStrictEqual([0.667, 0.278, undefined, 0.631]);
    expect([...helvetica.warnings, ...symbol.warnings]).toStrictEqual([]);
    expect(helvetica.verticalExtent).toStrictEqual({ descent: -225, ascent: 931, estimated: false });
  });

  it('prefers the Widths array of a standard 14 font to its bundled metrics', () => {
    const font = fontOf('<</Type/Font/Subtype/Type1/BaseFont/Helvetica/FirstChar 65/LastChar 65/Widths[500]>>');
    expect(pick(glyphsOf(font, 'A'), 'width')).toStrictEqual([0.5]);
  });

  // The bundled metrics give H, I and J 722, 278 and 500, and give no glyph named nosuch a width.
  it.each([
    { label: 'an item that is not a number', entries: '/FirstChar 72/Widths[600 null 610]', widths: [0.6, 0.278, 0.61], warnings: [] },
    {
      label: 'an item that is not a number for a name the metrics lack',
      entries: '/FirstChar 72/Widths[600 null 610]/Encoding<</Differences[73/nosuch]>>',
      widths: [0.6, 0.25, 0.61],
      warnings: ['widths-unknown'],
    },
    { label: 'no item that is a number', entries: '/FirstChar 72/Widths[null/x]', widths: [0.722, 0.278, 0.5], warnings: [] },
    { label: 'no FirstChar', entries: '/Widths[600 610 620]', widths: [0.722, 0.278, 0.5], warnings: [] },
    { label: 'a FirstChar that is not a number', entries: '/FirstChar/x/Widths[600 610 620]', widths: [0.722, 0.278, 0.5], warnings: [] },
    { label: 'no items', entries: '/FirstChar 72/Widths[]', widths: [0.722, 0.278, 0.5], warnings: [] },
    { label: 'no items and no FirstChar', entries: '/Widths[]', widths: [0.722, 0.278, 0.5], warnings: [] },
  ])('fills in the Widths of a standard 14 font from its bundled metrics where it has $label', ({ entries, widths, warnings }) => {
    const font = fontOf(`<</Type/Font/Subtype/Type1/BaseFont/Helvetica${entries}/FontDescriptor 11 0 R>>`, [descriptorObject(32)]);
    expect([pick(glyphsOf(font, 'HIJ'), 'width'), font.warnings.map(warning => warning.code)]).toStrictEqual([widths, warnings]);
  });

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

  it('takes the vertical extent from the descriptor, else from its normalised FontBBox, else estimates it', () => {
    const ascent = fontOf(`<</Type/Font/Subtype/Type1/BaseFont/Test${HELVETICA_WIDTHS}/FontDescriptor 11 0 R>>`, [
      descriptorObject(32, '/Ascent 718/Descent -207/FontBBox[0 -300 1000 900]'),
    ]);
    const box = fontOf(`<</Type/Font/Subtype/Type1/BaseFont/Test${HELVETICA_WIDTHS}/FontDescriptor 11 0 R>>`, [
      descriptorObject(32, '/Ascent 0/Descent 0/FontBBox[0 900 1000 -300]'),
    ]);
    const none = fontOf(`<</Type/Font/Subtype/Type1/BaseFont/Test${HELVETICA_WIDTHS}/FontDescriptor 11 0 R>>`, [descriptorObject(32)]);
    expect([ascent.verticalExtent, box.verticalExtent, none.verticalExtent]).toStrictEqual([
      { descent: -207, ascent: 718, estimated: false },
      { descent: -300, ascent: 900, estimated: false },
      { descent: -200, ascent: 800, estimated: true },
    ]);
  });

  it('reads a font value that is not a dictionary as an unreadable font', () => {
    const font = new FontCache(fontDocument([]), undefined, 'least-recently-used').font({ kind: 'integer', value: 3 }, 'direct:1.0:4631');
    expect([font.subtype, shownBy(font, latin1Bytes('A')).kind, ...font.warnings.map(warning => warning.code)]).toStrictEqual([
      'other',
      'undecodable',
      'font-unreadable',
    ]);
  });
});

const type0Font = (encoding: string, cidFont: string): string =>
  `<</Type/Font/Subtype/Type0/BaseFont/Test/Encoding ${encoding}/DescendantFonts[<<${cidFont}>>]>>`;
const CID_FONT_TYPE2 =
  '/Type/Font/Subtype/CIDFontType2/BaseFont/Test/CIDSystemInfo<</Registry(Adobe)/Ordering(Identity)/Supplement 0>>/DW 900/W[65[500 600]100 200 700]';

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

  it('gives simple fonts no vertical metrics', () => {
    const font = fontOf(`<</Type/Font/Subtype/Type1/BaseFont/Test/Encoding/WinAnsiEncoding${HELVETICA_WIDTHS}/FontDescriptor 11 0 R>>`, [descriptorObject(32)]);
    expect(pick(glyphsOf(font, 'A'), 'vertical')).toStrictEqual([undefined]);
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

const type3Font = (extra: string): string =>
  `<</Type/Font/Subtype/Type3/FontBBox[0 0 750 750]/FontMatrix[0.002 0 0 -0.002 0 0]/CharProcs<</a 12 0 R/g0 12 0 R/blank 13 0 R>>/Encoding<</Differences[97/a/b/blank]>>/FirstChar 97/LastChar 99/Widths[500 250 100]${extra}>>`;
const PROCEDURES: ReadonlyArray<TestObject> = [
  { number: 12, body: streamBody('', '500 0 0 750 750 0 d1 0 0 750 750 re f') },
  { number: 13, body: streamBody('', '100 0 d0 0 0 m') },
];

// Chromium's Type 3 shape with the given Differences names after code 0 and the given extra entries.
const chromiumShape = (names: string, extra: string): string =>
  `<</Type/Font/Subtype/Type3/FontBBox[0 0 750 750]/FontMatrix[0.001 0 0 -0.001 0 0]/CharProcs<</g0 12 0 R/g1A 12 0 R/g1a 12 0 R>>/Encoding<</Differences[0${names}]>>/FirstChar 0/LastChar 1/Widths[1000 500]${extra}>>`;

// A Type 0 font under a predefined CMap of the Adobe-Japan1 collection with a ToUnicode CMap, object 11, that maps its code <5C71> to A; the provider supplies both the Encoding CMap and the collection's UCS2 map and records each name it is asked for.
const loadedForOutlines = (diagnostics: 'all' | 'glyph-outlines'): { readonly asked: ReadonlyArray<string>; readonly font: FontModel } => {
  const asked: Array<string> = [];
  const files: Readonly<Record<string, string>> = {
    'UniJIS-UTF16-H':
      '/CIDSystemInfo 3 dict dup begin /Registry (Adobe) def /Ordering (Japan1) def /Supplement 6 def end def 1 begincodespacerange <0000> <FFFF> endcodespacerange 1 begincidchar <5c71> 2030 endcidchar',
    'Adobe-Japan1-UCS2': '1 begincodespacerange <0000> <FFFF> endcodespacerange 1 beginbfchar <07ee> <5c71> endbfchar',
  };
  const provider: CMapProvider = {
    cmap: name => {
      asked.push(name);
      return name in files ? latin1Bytes(files[name] ?? '') : undefined;
    },
  };
  const toUnicode = '1 begincodespacerange <0000> <FFFF> endcodespacerange 1 beginbfchar <5c71> <0041> endbfchar';
  const font = `<</Type/Font/Subtype/Type0/BaseFont/Test/Encoding/UniJIS-UTF16-H/ToUnicode 11 0 R/DescendantFonts[<</Type/Font/Subtype/CIDFontType0/BaseFont/Test/CIDSystemInfo<</Registry(Adobe)/Ordering(Japan1)/Supplement 6>>>>]>>`;
  const model = new FontCache(
    fontDocument([
      { number: 10, body: font },
      { number: 11, body: streamBody('', toUnicode) },
    ]),
    provider,
    'whole-call',
    diagnostics,
  ).font(pdfReference(10, 0), '10.0');
  return { asked, font: model };
};

describe('fonts loaded for glyph outlines alone', () => {
  it('reads neither the ToUnicode CMap nor the UCS2 map of the collection, and splits codes as a load that reads them', () => {
    const read = loadedForOutlines('all');
    const skipped = loadedForOutlines('glyph-outlines');
    const [readGlyph] = glyphsOf(read.font, Uint8Array.of(0x5c, 0x71));
    const [skippedGlyph] = glyphsOf(skipped.font, Uint8Array.of(0x5c, 0x71));
    expect([
      read.asked,
      read.font.toUnicode,
      readGlyph === undefined ? undefined : inOperation(() => read.font.toUnicodeText(readGlyph)),
      readGlyph?.cid,
    ]).toStrictEqual([['UniJIS-UTF16-H', 'Adobe-Japan1-UCS2'], 'present', 'A', 2030]);
    expect([
      skipped.asked,
      skipped.font.toUnicode,
      skippedGlyph === undefined ? undefined : inOperation(() => skipped.font.toUnicodeText(skippedGlyph)),
      skippedGlyph?.cid,
    ]).toStrictEqual([['UniJIS-UTF16-H'], 'absent', undefined, 2030]);
  });
});

describe('fonts of subtype Type3', () => {
  it('scales Widths by FontMatrix and uses the font matrix as glyph space', () => {
    const font = fontOf(type3Font(''), PROCEDURES);
    // Table 112, Widths: "For character codes outside the range FirstChar to LastChar, the width shall be 0."
    expect(pick(glyphsOf(font, 'abcd'), 'width')).toStrictEqual([1, 0.5, 0.2, 0]);
    expect(font.glyphMatrix).toStrictEqual([0.002, 0, 0, -0.002, 0, 0]);
    expect(font.verticalExtent).toStrictEqual({ descent: 0, ascent: 750, estimated: false });
  });

  it('reads the d1 bounding box of each glyph procedure and the normalised FontBBox', () => {
    const font = fontOf(type3Font('').replace('/FontBBox[0 0 750 750]', '/FontBBox[0 750 750 0]'), PROCEDURES);
    expect([font.type3?.fontBBox, ...pick(glyphsOf(font, 'ac'), 'type3Box')]).toStrictEqual([[0, 0, 750, 750], [0, 0, 750, 750], undefined]);
  });

  it('flags a glyph name without a glyph procedure as notdef and a procedure that paints nothing as empty', () => {
    const glyphs = glyphsOf(fontOf(type3Font(''), PROCEDURES), 'abce');
    expect(pick(glyphs, 'notdef')).toStrictEqual([false, true, false, true]);
    expect(pick(glyphs, 'empty')).toStrictEqual([false, false, true, false]);
  });

  it("recognises Chromium's shape and flags its g0 glyph as notdef", () => {
    const chromium = `<</Type/Font/Subtype/Type3/FontBBox[0 0 750 750]/FontMatrix[0.001 0 0 -0.001 0 0]/CharProcs<</g0 12 0 R/g1A 12 0 R>>/Encoding<</Differences[0/g0/g1A]>>/FirstChar 0/LastChar 1/Widths[1000 500]/FontDescriptor 14 0 R>>`;
    const font = fontOf(chromium, [...PROCEDURES, { number: 14, body: '<</Type/FontDescriptor/FontName/AAAAAA+Test/Flags 4>>' }]);
    const other = fontOf(type3Font(''), PROCEDURES);
    expect([font.type3?.chromium, other.type3?.chromium, ...pick(glyphsOf(font, '\u0000\u0001'), 'notdef')]).toStrictEqual([true, false, true, false]);
  });

  it("needs both a FontDescriptor and uppercase hexadecimal names to take a font for Chromium's", () => {
    const procedures: ReadonlyArray<TestObject> = [...PROCEDURES, { number: 14, body: '<</Type/FontDescriptor/FontName/AAAAAA+Test/Flags 4>>' }];
    const withoutDescriptor = fontOf(chromiumShape('/g0/g1A', ''), procedures);
    const lowercase = fontOf(chromiumShape('/g0/g1a', '/FontDescriptor 14 0 R'), procedures);
    expect([withoutDescriptor, lowercase].map(font => [font.type3?.chromium, ...pick(glyphsOf(font, '\u0000\u0001'), 'notdef')])).toStrictEqual([
      [false, false, false],
      [false, false, false],
    ]);
  });

  it("takes every Differences name into account for Chromium's shape, also the names past code 255", () => {
    const procedures: ReadonlyArray<TestObject> = [...PROCEDURES, { number: 14, body: '<</Type/FontDescriptor/FontName/AAAAAA+Test/Flags 4>>' }];
    const hexadecimal = fontOf(chromiumShape('/g0/g1A 300/g2B', '/FontDescriptor 14 0 R'), procedures);
    const other = fontOf(chromiumShape('/g0/g1A 300/x', '/FontDescriptor 14 0 R'), procedures);
    expect([hexadecimal, other].map(font => [font.type3?.chromium, font.encoding])).toStrictEqual([
      [true, { kind: 'differences', base: undefined, differences: 3 }],
      [false, { kind: 'differences', base: undefined, differences: 3 }],
    ]);
  });
});

// A TrueType program with only a table directory and a cmap table whose (3, 1) format 4 subtable maps U+0041 to glyph 5 and U+3042 to glyph 6.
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

describe('the font cache', () => {
  it('loads each font once per key', () => {
    const cache = new FontCache(fontDocument([{ number: 10, body: type0Font('/Identity-H', CID_FONT_TYPE2) }]), undefined, 'least-recently-used');
    expect(cache.font(pdfReference(10, 0), '10.0')).toBe(cache.font(pdfReference(10, 0), '10.0'));
  });

  it('keys an indirect font by its reference and a direct font by its owner and resource name', () => {
    expect([fontKey(pdfReference(10, 0), '3.0', latin1Bytes('F1')), fontKey(pdfDictionary(), '3.0', latin1Bytes('F1'))]).toStrictEqual([
      '10.0',
      'direct:3.0:4631',
    ]);
  });
});

const warningCodes = (font: FontModel): Array<string> => warningsOf(font).map(warning => warning.code);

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

const SIMPLE_WIDTHS = `${HELVETICA_WIDTHS}/FontDescriptor 11 0 R`;
const JAPAN1 = '/Type/Font/Subtype/CIDFontType0/BaseFont/Test/CIDSystemInfo<</Registry(Adobe)/Ordering(Japan1)/Supplement 6>>';
const CODESPACE_2 = '1 begincodespacerange <0000> <FFFF> endcodespacerange';

describe('simple font encodings and widths', () => {
  it.each([
    { label: 'FirstChar 65, LastChar 65 and two widths', entries: '/FirstChar 65/LastChar 65/Widths[500 600]', widths: [0.25, 0.5, 0.25, 0.25] },
    { label: 'FirstChar 65, LastChar 70 and one width', entries: '/FirstChar 65/LastChar 70/Widths[500]', widths: [0.25, 0.5, 0.25, 0.25] },
    { label: 'FirstChar 65 and two widths without LastChar', entries: '/FirstChar 65/Widths[500 600]', widths: [0.25, 0.5, 0.6, 0.25] },
  ])('takes MissingWidth for codes outside $label', ({ entries, widths }) => {
    // Table 111, Widths: "For character codes outside the range FirstChar to LastChar, the value of MissingWidth from the FontDescriptor entry for this font shall be used."
    const font = fontOf(`<</Type/Font/Subtype/Type1/BaseFont/Test${entries}/FontDescriptor 11 0 R>>`, [descriptorObject(32)]);
    expect(pick(glyphsOf(font, '@ABC'), 'width')).toStrictEqual(widths);
  });

  it('reports unknown widths for a Widths array without FirstChar, whose first item is taken as the width of code 0', () => {
    const font = fontOf('<</Type/Font/Subtype/Type1/BaseFont/Test/LastChar 65/Widths[500]/FontDescriptor 11 0 R>>', [descriptorObject(32)]);
    expect([pick(glyphsOf(font, '\u0000A'), 'width'), warningCodes(font)]).toStrictEqual([[0.5, 0.25], ['widths-unknown']]);
  });

  it('gives a font without a descriptor a MissingWidth of 0', () => {
    const font = fontOf('<</Type/Font/Subtype/Type1/BaseFont/Test/FirstChar 65/LastChar 65/Widths[500]>>');
    expect(pick(glyphsOf(font, 'AB'), 'width')).toStrictEqual([0.5, 0]);
  });

  it('gives a Type 3 font width 0 outside FirstChar to LastChar whatever its MissingWidth', () => {
    // Table 112, Widths: "For character codes outside the range FirstChar to LastChar, the width shall be 0."
    const font = fontOf(type3Font('/FontDescriptor 14 0 R'), [
      ...PROCEDURES,
      { number: 14, body: '<</Type/FontDescriptor/FontName/Test/Flags 4/MissingWidth 250>>' },
    ]);
    expect(pick(glyphsOf(font, 'ad'), 'width')).toStrictEqual([1, 0]);
  });

  it.each([
    { label: 'a Differences entry that is not an array', differences: '5', names: ['A', 'B'], listed: 0, problems: 1 },
    { label: 'a name before any code', differences: '[/A 65/B]', names: ['B', 'B'], listed: 1, problems: 1 },
    { label: 'a code that is not an integer', differences: '[65.5/C]', names: ['A', 'B'], listed: 0, problems: 1 },
  ])('reports $label in Differences and keeps the base encoding elsewhere', ({ differences, names, listed, problems }) => {
    const font = fontOf(`<</Type/Font/Subtype/Type1/BaseFont/Test/Encoding<</Differences ${differences}>>${SIMPLE_WIDTHS}>>`, [descriptorObject(32)]);
    expect([pick(glyphsOf(font, 'AB'), 'glyphName'), font.encoding, warningCodes(font)]).toStrictEqual([
      names,
      { kind: 'differences', base: undefined, differences: listed },
      Array.from({ length: problems }, () => 'font-unreadable'),
    ]);
  });

  it('names code 255 by Differences and drops the names that run past it, counting them still', () => {
    // 9.6.6.1: "Subsequent names replace consecutive code indices"; no code follows 255 in a simple font.
    const font = fontOf(`<</Type/Font/Subtype/Type1/BaseFont/Test/Encoding<</Differences[254/b/a/c]>>${SIMPLE_WIDTHS}>>`, [descriptorObject(32)]);
    expect([pick(glyphsOf(font, Uint8Array.of(254, 255, 0)), 'glyphName'), font.encoding, warningCodes(font)]).toStrictEqual([
      ['b', 'a', undefined],
      { kind: 'differences', base: undefined, differences: 3 },
      [],
    ]);
  });

  it.each([
    { label: 'an Encoding name that is not predefined', encoding: '/Foo' },
    { label: 'a BaseEncoding name that is not predefined', encoding: '<</BaseEncoding/Foo>>' },
    { label: 'an Encoding that is neither a name nor a dictionary', encoding: '3' },
  ])('reports $label and falls back to the built-in encoding', ({ encoding }) => {
    const font = fontOf(`<</Type/Font/Subtype/Type1/BaseFont/Test/Encoding ${encoding}${SIMPLE_WIDTHS}>>`, [descriptorObject(32)]);
    expect([pick(glyphsOf(font, "'A"), 'glyphName'), warningCodes(font)]).toStrictEqual([['quoteright', 'A'], ['font-unreadable']]);
  });

  it('reads the name StandardEncoding as no predefined encoding, in the summary and in the glyph names', () => {
    // Annex D, Table D.1: "Conforming readers shall not have a predefined encoding named StandardEncoding."
    const fonts = [
      { encoding: '/StandardEncoding', flags: 4 },
      { encoding: '/StandardEncoding', flags: 32 },
      { encoding: '<</BaseEncoding/StandardEncoding>>', flags: 4 },
      { encoding: '/MacRomanEncoding', flags: 4 },
    ].map(({ encoding, flags }) => fontOf(`<</Type/Font/Subtype/Type1/BaseFont/Test/Encoding${encoding}${SIMPLE_WIDTHS}>>`, [descriptorObject(flags)]));
    const standard = { kind: 'named', name: 'other', bytes: latin1Bytes('StandardEncoding') };
    expect(fonts.map(font => [font.encoding, pick(glyphsOf(font, "'A"), 'glyphName'), warningCodes(font)])).toStrictEqual([
      [standard, [undefined, undefined], ['font-unreadable']],
      [standard, ['quoteright', 'A'], ['font-unreadable']],
      [{ kind: 'differences', base: latin1Bytes('StandardEncoding'), differences: 0 }, [undefined, undefined], ['font-unreadable']],
      [{ kind: 'named', name: 'MacRomanEncoding', bytes: latin1Bytes('MacRomanEncoding') }, ['quotesingle', 'A'], []],
    ]);
  });

  it('applies Differences without a BaseEncoding to StandardEncoding in a nonsymbolic font and to nothing in a symbolic one', () => {
    // Table 114, BaseEncoding: "If this entry is absent, the Differences entry shall describe differences from an implicit base encoding."
    const encoding = `/Encoding<</Differences[65/B]>>${SIMPLE_WIDTHS}`;
    const nonsymbolic = fontOf(`<</Type/Font/Subtype/Type1/BaseFont/Test${encoding}>>`, [descriptorObject(32)]);
    const symbolic = fontOf(`<</Type/Font/Subtype/Type1/BaseFont/Test${encoding}>>`, [descriptorObject(4)]);
    expect([pick(glyphsOf(nonsymbolic, "'A"), 'glyphName'), pick(glyphsOf(symbolic, "'A"), 'glyphName')]).toStrictEqual([
      ['quoteright', 'B'],
      [undefined, 'B'],
    ]);
  });

  it('gives a Type 3 font without an Encoding no glyph names, so every glyph is notdef', () => {
    const font = fontOf(type3Font('').replace('/Encoding<</Differences[97/a/b/blank]>>', ''), PROCEDURES);
    const glyphs = glyphsOf(font, 'ac');
    expect([pick(glyphs, 'glyphName'), pick(glyphs, 'notdef')]).toStrictEqual([
      [undefined, undefined],
      [true, true],
    ]);
  });

  it('uses the Symbol encoding for a subset of the Type 1 Symbol font, but not for a TrueType font named Symbol', () => {
    const subset = fontOf('<</Type/Font/Subtype/Type1/BaseFont/ABCDEF+Symbol>>');
    const trueType = fontOf('<</Type/Font/Subtype/TrueType/BaseFont/Symbol>>');
    expect([pick(glyphsOf(subset, 'a'), 'glyphName'), pick(glyphsOf(trueType, 'a'), 'glyphName')]).toStrictEqual([['alpha'], ['a']]);
  });

  it.each([
    { label: 'a TrueType font named Helvetica', font: '<</Type/Font/Subtype/TrueType/BaseFont/Helvetica>>' },
    { label: 'a subset of Helvetica', font: '<</Type/Font/Subtype/Type1/BaseFont/ABCDEF+Helvetica>>' },
  ])('takes no bundled widths for $label', ({ font }) => {
    // Table 111 exempts only the standard 14 fonts, which are Type 1 fonts named exactly, from Widths.
    const model = fontOf(font);
    expect([pick(glyphsOf(model, 'A'), 'width'), warningCodes(model)]).toStrictEqual([[undefined], ['widths-unknown']]);
  });

  it('takes the vertical extent of a standard 14 font from its descriptor, else from its bundled FontBBox', () => {
    const empty = fontOf('<</Type/Font/Subtype/Type1/BaseFont/Helvetica/FontDescriptor 11 0 R>>', [descriptorObject(32)]);
    const described = fontOf('<</Type/Font/Subtype/Type1/BaseFont/Helvetica/FontDescriptor 11 0 R>>', [descriptorObject(32, '/Ascent 700/Descent -200')]);
    expect([empty.verticalExtent, described.verticalExtent]).toStrictEqual([
      { descent: -225, ascent: 931, estimated: false },
      { descent: -200, ascent: 700, estimated: false },
    ]);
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

describe('fonts of subtype Type3, damaged', () => {
  it.each([
    { label: 'three numbers', matrix: '/FontMatrix[1 0 0]' },
    { label: 'seven numbers', matrix: '/FontMatrix[0.002 0 0 0.002 0 0 0]' },
    { label: 'absent', matrix: '' },
  ])('uses a thousandth as glyph space and warns once when the FontMatrix is $label', ({ matrix }) => {
    const font = fontOf(type3Font('').replace('/FontMatrix[0.002 0 0 -0.002 0 0]', matrix), PROCEDURES);
    expect([font.glyphMatrix, warningCodes(font)]).toStrictEqual([[0.001, 0, 0, 0.001, 0, 0], ['font-unreadable']]);
  });

  it.each([
    { box: '[0 0 0 0]', expected: undefined },
    { box: '[0 0 750 750 1]', expected: undefined },
    { box: '[0 0 750]', expected: undefined },
    { box: '[0 0 0 750]', expected: [0, 0, 0, 750] },
  ])('reads the FontBBox $box as $expected', ({ box, expected }) => {
    // Table 112, FontBBox: "If all four elements of the rectangle are zero, a conforming reader shall make no assumptions about glyph sizes based on the font bounding box."
    const font = fontOf(type3Font('').replace('/FontBBox[0 0 750 750]', `/FontBBox${box}`), PROCEDURES);
    expect(font.type3?.fontBBox).toStrictEqual(expected);
  });

  it('keeps a glyph whose procedure cannot be decoded, with no box and not as empty', () => {
    const font = fontOf(type3Font('').replace('/blank 13 0 R', '/blank 13 0 R/b 15 0 R'), [
      ...PROCEDURES,
      { number: 15, body: streamBody('/Filter/Foo', '0 0 m') },
    ]);
    const glyphs = glyphsOf(font, 'b');
    expect([pick(glyphs, 'notdef'), pick(glyphs, 'empty'), pick(glyphs, 'type3Box')]).toStrictEqual([[false], [false], [undefined]]);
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

// A FontFile2 stream holding `program`, written as ASCIIHexDecode data.
const fontFile2 = (program: Uint8Array): TestObject => ({
  number: 13,
  body: streamBody('/Filter/ASCIIHexDecode', `${[...program].map(byte => byte.toString(16).padStart(2, '0')).join('')}>`),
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

describe('font resource owners', () => {
  it('keys a direct font by its Font subdictionary when that is indirect, else by the resource dictionary owner', () => {
    const name = latin1Bytes('F1');
    expect([
      fontResourceOwner(pdfReference(7, 0), '3.0', name),
      fontResourceOwner(pdfDictionary(), '3.0', name),
      fontResourceOwner(undefined, '3.0', name),
    ]).toStrictEqual([
      { owner: '7.0', name },
      { owner: '3.0', name },
      { owner: '3.0', name },
    ]);
  });
});

// A Helvetica font, object `number`, whose dictionary also holds an array of `items` zeros and a string of `length` bytes, which the font keeps: the cache counts PADDED_BYTES for the font with neither, ITEM_BYTES for each item and one byte for each byte of the string.
const PADDED_BYTES = 5714;
const ITEM_BYTES = 72;
const padded = (number: number, items: number, length = 0): TestObject => ({
  number,
  body: `<</Type/Font/Subtype/Type1/BaseFont/Helvetica/Pad[${'0 '.repeat(items)}]/Rest(${'x'.repeat(length)})>>`,
});
// A padded font that counts `bytes`.
const counting = (number: number, bytes: number): TestObject =>
  padded(number, Math.floor((bytes - PADDED_BYTES) / ITEM_BYTES), (bytes - PADDED_BYTES) % ITEM_BYTES);
const read = (cache: FontCache, number: number): FontModel => cache.font(pdfReference(number, 0), `${String(number)}.0`);
// The processed bytes `run` charges.
const charged = (run: () => FontModel): number =>
  inOperation(() => {
    const before = currentMeter().used;
    run();
    return currentMeter().used - before;
  });
// Documents whose cache of parsed objects keeps nothing, so that every read of a font parses it again and charges the same, and that read a font of up to 1,000,000 values.
const uncached = (objects: ReadonlyArray<TestObject>): ReturnType<typeof fontDocument> =>
  fontDocument(objects, { parsedObjectCacheBytes: 0, maxObjectValues: 1_000_000 });

// The bytes of 2-byte codes, high byte first.
const codes = (...values: ReadonlyArray<number>): Uint8Array => Uint8Array.from(values.flatMap(value => [Math.floor(value / 256), value % 256]));

// The width of CID 1 in `font`.
const widthOf = (font: FontModel): number | undefined => glyphsOf(font, codes(1))[0]?.width;

// The glyphs of the string a reload test shows in `font`.
const shown = (font: FontModel): ReadonlyArray<FontGlyph> => (font.subtype === 'Type0' ? glyphsOf(font, codes(1, 65, 2)) : glyphsOf(font, 'ABC'));

// The processed bytes showing `string` in `font` charges.
// A font's shown glyphs with the ToUnicode text of each, and its warnings.
const observed = (font: FontModel) => {
  const glyphs = shown(font);
  return { glyphs, texts: glyphs.map(glyph => inOperation(() => font.toUnicodeText(glyph))), warnings: font.warnings };
};

const glyphCharge = (font: FontModel, string: Uint8Array | string): number =>
  inOperation(() => {
    const before = currentMeter().used;
    font.glyphs(typeof string === 'string' ? latin1Bytes(string) : string, Number.POSITIVE_INFINITY, { checks: 0 });
    return currentMeter().used - before;
  });

// A Type 3 font (20), a composite font (21) and a simple font (23), which a read of font 22 drops; the strings shown in each, the composite one ending in an invalid code, and strings that show one code twice.
const DROPPED = [20, 21, 23];
const DROPPED_STRINGS: ReadonlyArray<Uint8Array | string> = ['abce', Uint8Array.of(0, 65, 0, 100, 7), 'A B'];
const REPEATED: ReadonlyArray<Uint8Array | string> = ['aa', codes(65, 65), 'BB'];
const droppingDocument = uncached([
  { number: 20, body: type3Font('') },
  ...PROCEDURES,
  { number: 21, body: type0Font('/Identity-H', CID_FONT_TYPE2) },
  { number: 23, body: '<</Type/Font/Subtype/Type1/BaseFont/Helvetica/Encoding<</Differences[66/a1]>>>>' },
  counting(22, MAX_FONT_CACHE_BYTES),
]);

// Font 20 maps A to "fi" through its ToUnicode CMap, 31, and leaves B unmapped; font 22 drops it.
const TEXT_DOCUMENT = uncached([
  { number: 20, body: '<</Type/Font/Subtype/Type1/BaseFont/Helvetica/ToUnicode 31 0 R>>' },
  { number: 31, body: streamBody('', '1 begincodespacerange <00> <FF> endcodespacerange 1 beginbfchar <41> <00660069> endbfchar') },
  counting(22, MAX_FONT_CACHE_BYTES),
]);

// The processed bytes reading the ToUnicode text of each glyph of `string` in `font` charges.
const textCharge = (font: FontModel, string: string): number => {
  const glyphs = glyphsOf(font, string);
  return inOperation(() => {
    const before = currentMeter().used;
    for (const glyph of glyphs) {
      font.toUnicodeText(glyph);
    }
    return currentMeter().used - before;
  });
};

// A TrueType program of 20,000 bytes and more, whose glyph for A is a rectangle.
const LARGE_PROGRAM = syntheticTrueType({
  name: 'Test',
  glyphs: [{ advance: 1000 }, { advance: 1000, box: [0, 0, 500, 700] }],
  characters: [[0x41, 1]],
  extraTables: [['zzzz', Array.from({ length: 20_000 }, () => 0)]],
});

// Font 20, a CIDFontType2 font whose descriptor, 12, embeds that program as FontFile2 stream 13; font 22 drops it; object 30 is an integer no font reads, which an edit can change.
const PROGRAM_OBJECTS: ReadonlyArray<TestObject> = [
  { number: 20, body: type0Font('/Identity-H', `${CID_FONT_TYPE2}/FontDescriptor 12 0 R`) },
  { number: 12, body: '<</Type/FontDescriptor/FontName/Test/Flags 4/FontFile2 13 0 R>>' },
  fontFile2(LARGE_PROGRAM),
  counting(22, MAX_FONT_CACHE_BYTES),
  { number: 30, body: '1' },
];
const PROGRAM_DOCUMENT = uncached(PROGRAM_OBJECTS);

// The processed bytes reading `font`'s glyph boxes charges, and the boxes.
const boundsCharge = (font: FontModel): [number, ReturnType<FontModel['embeddedGlyphBounds']>] =>
  inOperation(() => {
    const before = currentMeter().used;
    const bounds = font.embeddedGlyphBounds();
    return [currentMeter().used - before, bounds];
  });

// The counted bytes of font 20 once it has shown `string`, with the text of each glyph read or not.
const countedAfterText = (string: string, readText: boolean): number => {
  const cache = new FontCache(TEXT_DOCUMENT, undefined, 'least-recently-used');
  const font = read(cache, 20);
  if (readText) {
    textCharge(font, string);
  } else {
    glyphsOf(font, string);
  }
  read(cache, 22);
  return charged(() => read(cache, 20));
};

// The box of the glyph for A in boxes read from LARGE_PROGRAM.
const boxOf = (bounds: ReturnType<FontModel['embeddedGlyphBounds']>): ReturnType<TrueTypeGlyphBounds['bounds']> =>
  bounds?.kind === 'bounds' ? bounds.bounds.bounds(1) : undefined;

describe('the bound on the font cache', () => {
  it('charges a font read again after it was dropped its counted bytes beside what loading it charges', () => {
    const document = uncached([padded(20, 0), padded(21, 1000, 7), counting(22, MAX_FONT_CACHE_BYTES)]);
    const cache = new FontCache(document, undefined, 'least-recently-used');
    const loads = [20, 21].map(number => charged(() => read(new FontCache(document, undefined, 'least-recently-used'), number)));
    const first = [20, 21].map(number => read(cache, number));
    read(cache, 22);
    const again = [20, 21].map(number => charged(() => read(cache, number)));
    expect([first.map((font, index) => read(cache, [20, 21][index] ?? 0) === font), again.map((charge, index) => charge - (loads[index] ?? 0))]).toStrictEqual([
      [false, false],
      [PADDED_BYTES, PADDED_BYTES + 1000 * ITEM_BYTES + 7],
    ]);
  });

  it('keeps fonts that count MAX_FONT_CACHE_BYTES together and drops the least recent when they count one byte more', () => {
    const document = uncached([padded(20, 0), counting(21, MAX_FONT_CACHE_BYTES - PADDED_BYTES), counting(22, MAX_FONT_CACHE_BYTES - PADDED_BYTES + 1)]);
    const kept = (other: number): boolean => {
      const cache = new FontCache(document, undefined, 'least-recently-used');
      const font = read(cache, 20);
      read(cache, other);
      return read(cache, 20) === font;
    };
    expect([kept(21), kept(22)]).toStrictEqual([true, false]);
  });

  it('drops the font read least recently, a read of a kept font making it the most recent', () => {
    const quarter = Math.floor(MAX_FONT_CACHE_BYTES / 3) - 1;
    const cache = new FontCache(uncached([20, 21, 22, 23].map(number => counting(number, quarter))), undefined, 'least-recently-used');
    const [a, b, c] = [20, 21, 22].map(number => read(cache, number));
    read(cache, 20);
    read(cache, 23);
    expect([read(cache, 20) === a, read(cache, 22) === c, read(cache, 21) === b]).toStrictEqual([true, true, false]);
  });

  it('drops other fonts, never the font itself, when the glyphs a font keeps take the cache past its bound', () => {
    const cache = new FontCache(uncached([padded(20, 0), counting(21, MAX_FONT_CACHE_BYTES - PADDED_BYTES - 100)]), undefined, 'least-recently-used');
    const other = read(cache, 20);
    const growing = read(cache, 21);
    // 26 glyphs count 11,648 bytes, more than dropping the other font frees.
    glyphsOf(growing, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ');
    expect([read(cache, 21) === growing, read(cache, 20) === other]).toStrictEqual([true, false]);
  });

  it('counts nothing for a dropped model that grows after its font was read again', () => {
    const document = uncached([padded(20, 0), counting(21, MAX_FONT_CACHE_BYTES - PADDED_BYTES + 1), counting(22, MAX_FONT_CACHE_BYTES - PADDED_BYTES - 100)]);
    const cache = new FontCache(document, undefined, 'least-recently-used');
    const dropped = read(cache, 20);
    read(cache, 21);
    // Reading font 20 again drops font 21, so the cache holds the new model of font 20 and font 22, 100 bytes short of its bound.
    read(cache, 20);
    const kept = read(cache, 22);
    glyphsOf(dropped, 'A');
    expect(read(cache, 22)).toBe(kept);
  });

  it('keeps the glyphs of MAX_CACHED_CODES codes of a composite font for reuse, and makes a glyph past them again for each string that shows it', () => {
    const font = fontOf(type0Font('/Identity-H', CID_FONT_TYPE2));
    const cached = glyphsOf(font, codes(...Array.from({ length: MAX_CACHED_CODES }, (_, index) => index))).at(-1);
    const [atLimit] = glyphsOf(font, codes(MAX_CACHED_CODES - 1));
    const pair = glyphsOf(font, codes(MAX_CACHED_CODES, MAX_CACHED_CODES));
    const [past] = glyphsOf(font, codes(MAX_CACHED_CODES));
    expect([atLimit === cached, pair[0] === pair[1], past === pair[0], past]).toStrictEqual([true, true, false, pair[0]]);
  });

  it('makes the glyphs of a dropped model again, equal to those it kept and charged alike', () => {
    const cache = new FontCache(droppingDocument, undefined, 'least-recently-used');
    const fonts = DROPPED.map(number => read(cache, number));
    const before = fonts.map((font, index) => glyphsOf(font, DROPPED_STRINGS[index] ?? ''));
    const keptCharges = fonts.map((font, index) => glyphCharge(font, DROPPED_STRINGS[index] ?? ''));
    read(cache, 22);
    const after = fonts.map((font, index) => glyphsOf(font, DROPPED_STRINGS[index] ?? ''));
    const droppedCharges = fonts.map((font, index) => glyphCharge(font, DROPPED_STRINGS[index] ?? ''));
    expect([after.map((glyphs, index) => glyphs.map((glyph, position) => glyph === before[index]?.[position])), after, droppedCharges]).toStrictEqual([
      [
        [false, false, false, false],
        [false, false, false],
        [false, false, false],
      ],
      before,
      keptCharges,
    ]);
    expect([pick(before[0] ?? [], 'empty'), pick(before[1] ?? [], 'valid'), pick(before[2] ?? [], 'glyphName')]).toStrictEqual([
      [false, false, true, false],
      [true, true, false],
      ['A', 'space', 'a1'],
    ]);
  });

  it('keeps no glyph of a dropped model beyond the string that shows it', () => {
    const cache = new FontCache(droppingDocument, undefined, 'least-recently-used');
    const fonts = DROPPED.map(number => read(cache, number));
    const reuse = (): Array<[boolean, boolean]> =>
      fonts.map((font, index) => {
        const string = REPEATED[index] ?? '';
        const [first, second] = glyphsOf(font, string);
        const [later] = glyphsOf(font, string);
        return [first === second, first === later];
      });
    const kept = reuse();
    read(cache, 22);
    expect([kept, reuse()]).toStrictEqual([
      [
        [true, true],
        [true, true],
        [true, true],
      ],
      [
        [true, false],
        [true, false],
        [true, false],
      ],
    ]);
  });

  it('reads no glyph procedure of a dropped Type 3 font again, and charges a procedure it has not read as a kept font does', () => {
    const font = read(new FontCache(droppingDocument, undefined, 'least-recently-used'), 20);
    const keptFirst = glyphCharge(font, 'c');
    const cache = new FontCache(droppingDocument, undefined, 'least-recently-used');
    const dropped = read(cache, 20);
    glyphsOf(dropped, 'a');
    read(cache, 22);
    expect([glyphCharge(dropped, 'a'), glyphCharge(dropped, 'c') === keptFirst, keptFirst > 0]).toStrictEqual([0, true, true]);
  });

  it('reads a dropped font again to the same glyphs, widths, text and warnings', () => {
    const simple =
      '<</Type/Font/Subtype/Type1/BaseFont/Test/Encoding<</Differences[65/B/C 66/x (bad)]>>/FirstChar 65/LastChar 67/Widths[400 500 600]/ToUnicode 30 0 R>>';
    const toUnicode = streamBody(
      '',
      '/CIDInit /ProcSet findresource begin 12 dict begin begincmap 1 begincodespacerange <00> <FF> endcodespacerange 2 beginbfchar <41> <0062> <43> <0063> endbfchar endcmap CMapName currentdict /CMap defineresource pop end end',
    );
    const map = streamBody('', '\u0000\u0007\u0000\u0005\u0000\u0003');
    const document = uncached([
      { number: 20, body: simple },
      { number: 30, body: toUnicode },
      { number: 21, body: type0Font('/Identity-H', `${CID_FONT_TYPE2}/CIDToGIDMap 31 0 R`) },
      { number: 31, body: map },
      counting(22, MAX_FONT_CACHE_BYTES),
    ]);
    const cache = new FontCache(document, undefined, 'least-recently-used');
    const first = [20, 21].map(number => read(cache, number));
    const before = first.map(observed);
    read(cache, 22);
    const again = [20, 21].map(number => read(cache, number));
    expect([again.map((font, index) => font === first[index]), again.map(observed)]).toStrictEqual([[false, false], before]);
    expect(before.map(({ glyphs, texts, warnings }) => [pick(glyphs, 'gid'), pick(glyphs, 'width'), texts, warnings.length])).toStrictEqual([
      [[undefined, undefined, undefined], [0.4, 0.5, 0.6], ['b', undefined, 'c'], 1],
      [[5, 0, 3], [0.9, 0.5, 0.9], [undefined, undefined, undefined], 0],
    ]);
  });

  it('counts the ToUnicode text a kept font keeps at the bytes reading it charges, and a code its CMap leaves unmapped at 80 bytes', () => {
    // "fi" is two code units: 2 bytes each and 96 for its entry.
    expect(['A', 'AA', 'B', 'BB', 'AB'].map(string => countedAfterText(string, true) - countedAfterText(string, false))).toStrictEqual([100, 100, 80, 80, 180]);
  });

  it('empties the ToUnicode texts of a dropped font and charges each later read of a text again', () => {
    const cache = new FontCache(TEXT_DOCUMENT, undefined, 'least-recently-used');
    const font = read(cache, 20);
    const kept = [textCharge(font, 'A'), textCharge(font, 'A')];
    read(cache, 22);
    const dropped = [textCharge(font, 'A'), textCharge(font, 'A'), textCharge(font, 'B')];
    const texts = glyphsOf(font, 'AB').map(glyph => inOperation(() => font.toUnicodeText(glyph)));
    expect([kept, dropped, texts]).toStrictEqual([
      [100, 0],
      [100, 100, 0],
      ['fi', undefined],
    ]);
  });

  it('decodes the TrueType program of a font once for its key and object revision, however often the cache drops the font, and counts none of it', () => {
    const counted = (readProgram: boolean): number => {
      const cache = new FontCache(PROGRAM_DOCUMENT, undefined, 'least-recently-used');
      const font = read(cache, 20);
      if (readProgram) {
        inOperation(() => font.embeddedGlyphBounds());
      }
      read(cache, 22);
      return charged(() => read(cache, 20));
    };
    const cache = new FontCache(PROGRAM_DOCUMENT, undefined, 'least-recently-used');
    const first = read(cache, 20);
    const [decoded, bounds] = boundsCharge(first);
    read(cache, 22);
    const again = read(cache, 20);
    const [reread, sameBounds] = boundsCharge(again);
    expect([counted(true) - counted(false), decoded > LARGE_PROGRAM.length, again === first, reread, sameBounds === bounds]).toStrictEqual([
      0,
      true,
      false,
      0,
      true,
    ]);
  });

  it('decodes the TrueType program of a font read again after an edit, and of a font read by another cache', () => {
    const cache = new FontCache(PROGRAM_DOCUMENT, undefined, 'least-recently-used');
    const [, bounds] = boundsCharge(read(cache, 20));
    read(cache, 22);
    PROGRAM_DOCUMENT.objects.set(pdfReference(30, 0), { kind: 'integer', value: 2 });
    const [edited, editedBounds] = boundsCharge(read(cache, 20));
    const [other, otherBounds] = boundsCharge(read(new FontCache(PROGRAM_DOCUMENT, undefined, 'least-recently-used'), 20));
    expect([edited > LARGE_PROGRAM.length, editedBounds === bounds, boxOf(editedBounds), other > LARGE_PROGRAM.length, otherBounds === bounds]).toStrictEqual([
      true,
      false,
      [0, 0, 0.5, 0.7],
      true,
      false,
    ]);
  });

  it('keeps every font a whole-call cache reads, past MAX_FONT_CACHE_BYTES, and charges nothing to read one again', () => {
    const document = uncached([padded(20, 0), counting(21, MAX_FONT_CACHE_BYTES - PADDED_BYTES + 1)]);
    const reread = (retention: 'least-recently-used' | 'whole-call'): [number, boolean] => {
      const cache = new FontCache(document, undefined, retention);
      const font = read(cache, 20);
      read(cache, 21);
      const charge = charged(() => read(cache, 20));
      return [charge, read(cache, 20) === font];
    };
    // What loading font 20 charges after font 21 was read, as a reload in the least-recently-used cache loads it.
    const fresh = new FontCache(document, undefined, 'whole-call');
    read(fresh, 21);
    const load = charged(() => read(fresh, 20));
    expect([reread('whole-call'), reread('least-recently-used')]).toStrictEqual([
      [0, true],
      [PADDED_BYTES + load, false],
    ]);
  });

  it('keeps the glyphs of MAX_CACHED_CODES codes of a composite font in a whole-call cache, and makes a glyph past them again for each string', () => {
    const font = read(new FontCache(fontDocument([{ number: 20, body: type0Font('/Identity-H', CID_FONT_TYPE2) }]), undefined, 'whole-call'), 20);
    const cached = glyphsOf(font, codes(...Array.from({ length: MAX_CACHED_CODES }, (_, index) => index))).at(-1);
    const [atLimit] = glyphsOf(font, codes(MAX_CACHED_CODES - 1));
    const [past] = glyphsOf(font, codes(MAX_CACHED_CODES));
    const [later] = glyphsOf(font, codes(MAX_CACHED_CODES));
    expect([atLimit === cached, past === later, past]).toStrictEqual([true, false, later]);
  });

  it('gives a font read again after it was dropped the identity of the model it replaces, and a new one after an edit', () => {
    const document = uncached([padded(20, 0), counting(22, MAX_FONT_CACHE_BYTES), { number: 30, body: '1' }]);
    const cache = new FontCache(document, undefined, 'least-recently-used');
    const first = read(cache, 20);
    read(cache, 22);
    const again = read(cache, 20);
    read(cache, 22);
    document.objects.set(pdfReference(30, 0), { kind: 'integer', value: 2 });
    const edited = read(cache, 20);
    const other = read(new FontCache(document, undefined, 'least-recently-used'), 20);
    expect([again === first, again.identity === first.identity, edited.identity === first.identity, other.identity === edited.identity]).toStrictEqual([
      false,
      true,
      false,
      false,
    ]);
  });

  it('gives a font value that is not a dictionary, read again after it was dropped, the identity of the model it replaces', () => {
    const cache = new FontCache(uncached([{ number: 20, body: '5' }, counting(22, MAX_FONT_CACHE_BYTES)]), undefined, 'least-recently-used');
    const first = read(cache, 20);
    read(cache, 22);
    const again = read(cache, 20);
    expect([again === first, again.identity === first.identity, again.encoding]).toStrictEqual([
      false,
      true,
      { kind: 'unreadable', reason: 'the font is not a dictionary' },
    ]);
  });
});

// A dropped font's record counts RECORD_BYTES beside the characters of its key: 256 for the record and its place in the cache's map, and 336 for the ReadSet it keeps.
const RECORD_BYTES = 592;
const RECORD_LIMIT = 4_194_304;
// A key of `length` characters for font `number`.
const longKey = (number: number, length: number): string => `${String(number)}:`.padEnd(length, 'k');
const readAs = (cache: FontCache, number: number, key: string): FontModel => cache.font(pdfReference(number, 0), key);

describe('the bound on the records of dropped fonts', () => {
  // Fonts 20, 21, 23 and 24 count PADDED_BYTES and 720, 1,440 and 2,160 bytes more; font 22 alone fills the cache, so reading it drops the others in the order they were read.
  const document = uncached([padded(20, 0), padded(21, 10), padded(23, 20), padded(24, 30), counting(22, MAX_FONT_CACHE_BYTES)]);
  const loads = new Map([20, 21, 22, 23, 24].map(number => [number, charged(() => read(new FontCache(document, undefined, 'least-recently-used'), number))]));
  const beyondLoad = (number: number, run: () => FontModel): number => charged(run) - (loads.get(number) ?? 0);

  // Reads font 20 and drops it and font 22 once each, reading both again, so that their records are deleted; then reads fonts 21 and 23 under keys whose records, with font 20's, count 4,194,304 bytes together, plus `extra` characters, then font 22 again, which drops the three, then 20 and 21 again.
  const records = (extra: number): ReadonlyArray<number | boolean> => {
    const keys = [longKey(20, 1_000_000), longKey(21, 1_000_000), longKey(23, RECORD_LIMIT - 3 * RECORD_BYTES - 2_000_000 + extra)];
    const cache = new FontCache(document, undefined, 'least-recently-used');
    readAs(cache, 20, keys[0] ?? '');
    read(cache, 22);
    const [a, b] = [20, 21, 23].map((number, index) => readAs(cache, number, keys[index] ?? ''));
    const filling = beyondLoad(22, () => read(cache, 22));
    let again: FontModel | undefined;
    const aCharge = beyondLoad(20, () => (again = readAs(cache, 20, keys[0] ?? '')));
    let bAgain: FontModel | undefined;
    const bCharge = beyondLoad(21, () => (bAgain = readAs(cache, 21, keys[1] ?? '')));
    return [filling, aCharge, again?.identity === a?.identity, bCharge, bAgain?.identity === b?.identity];
  };

  it('keeps records that count exactly 4,194,304 bytes together, so that each font read again is charged its count and keeps its identity', () => {
    expect(records(0)).toStrictEqual([MAX_FONT_CACHE_BYTES, PADDED_BYTES, true, PADDED_BYTES + 10 * ITEM_BYTES, true]);
  });

  it('forgets the oldest record when the records count one byte more, charging its count then, and reads that font again at its load alone as a new font', () => {
    expect(records(1)).toStrictEqual([MAX_FONT_CACHE_BYTES + PADDED_BYTES, 0, false, PADDED_BYTES + 10 * ITEM_BYTES, true]);
  });

  it('forgets both older records when forgetting just the oldest would leave the records one byte past the bound', () => {
    expect(records(1_000_000 + RECORD_BYTES + 1)).toStrictEqual([16_789_364, 0, false, 0, false]);
  });

  it('charges the older records as well when a new record alone counts one byte past the bound', () => {
    expect(records(2 * (1_000_000 + RECORD_BYTES) + 1)).toStrictEqual([16_796_518, 0, false, 0, false]);
  });

  it('keeps counted record bytes within the bound at every insertion of a batch', () => {
    const cache = new FontCache(document, undefined, 'least-recently-used');
    const firstKey = longKey(20, RECORD_LIMIT - RECORD_BYTES);
    readAs(cache, 20, firstKey);
    read(cache, 21);
    read(cache, 23);
    using inserted = vi.spyOn(Map.prototype, 'set');
    using removed = vi.spyOn(Map.prototype, 'delete');
    read(cache, 22);
    const store: unknown = inserted.mock.contexts[inserted.mock.calls.findIndex(([key]) => key === firstKey)];
    const changes = [
      ...inserted.mock.calls.flatMap(([key], index) =>
        inserted.mock.contexts[index] === store && typeof key === 'string'
          ? [{ bytes: RECORD_BYTES + key.length, order: inserted.mock.invocationCallOrder[index] ?? 0 }]
          : [],
      ),
      ...removed.mock.calls.flatMap(([key], index) =>
        removed.mock.contexts[index] === store && typeof key === 'string'
          ? [{ bytes: -(RECORD_BYTES + key.length), order: removed.mock.invocationCallOrder[index] ?? 0 }]
          : [],
      ),
    ].sort((a, b) => a.order - b.order);
    let bytes = 0;
    const insertions: Array<number> = [];
    for (const change of changes) {
      bytes += change.bytes;
      if (change.bytes > 0) {
        insertions.push(bytes);
      }
    }
    expect(insertions).toStrictEqual([4_194_304, RECORD_BYTES + 4, 2 * (RECORD_BYTES + 4)]);
  });

  it('looks up each oldest record once and never scans records when several are forgotten', () => {
    const firstKey = longKey(20, 1_000_000);
    const setRecord: unknown = Object.getOwnPropertyDescriptor(RecencyMap.prototype, 'set')?.value;
    if (typeof setRecord !== 'function') {
      throw new TypeError('RecencyMap.set must be a function');
    }
    let linkReads = 0;
    using put = vi.spyOn(RecencyMap.prototype, 'set').mockImplementation(function (this: unknown, value: unknown): void {
      if (typeof value === 'object' && value !== null && 'identity' in value && 'older' in value && 'newer' in value) {
        for (const side of ['older', 'newer'] as const) {
          let link = value[side];
          Object.defineProperty(value, side, {
            configurable: true,
            enumerable: true,
            get: () => {
              linkReads++;
              return link;
            },
            set: (next: unknown) => {
              link = next;
            },
          });
        }
      }
      setRecord.call(this, value);
    });
    using lookup = vi.spyOn(RecencyMap.prototype, 'oldest');
    using list = vi.spyOn(RecencyMap.prototype, 'keys');
    using iterated = vi.spyOn(Map.prototype, Symbol.iterator);
    using entries = vi.spyOn(Map.prototype, 'entries');
    using keys = vi.spyOn(Map.prototype, 'keys');
    using values = vi.spyOn(Map.prototype, 'values');
    using forEach = vi.spyOn(Map.prototype, 'forEach');
    using set = vi.spyOn(Map.prototype, 'set');
    records(1_000_000 + RECORD_BYTES + 1);
    const order: unknown =
      put.mock.contexts[
        put.mock.calls.findIndex(([value]: [unknown]) => typeof value === 'object' && value !== null && 'key' in value && value.key === firstKey)
      ];
    const store: unknown =
      set.mock.contexts[set.mock.calls.findIndex(([key, value]) => key === firstKey && typeof value === 'object' && value !== null && 'identity' in value)];
    expect([
      store !== undefined,
      lookup.mock.contexts.filter(map => map === order).length,
      list.mock.contexts.filter(map => map === order).length,
      [iterated, entries, keys, values, forEach].map(scan => scan.mock.contexts.filter(map => map === store).length),
      linkReads,
    ]).toStrictEqual([true, 2, 0, [0, 0, 0, 0, 0], 8]);
  });

  it('charges forgotten records oldest first and keeps the record whose charge fails', () => {
    const [firstKey, secondKey, thirdKey] = [
      longKey(20, 1_000_000),
      longKey(21, 1_000_000),
      longKey(23, RECORD_LIMIT - 3 * RECORD_BYTES - 2_000_000 + 1_000_000 + RECORD_BYTES + 1),
    ];
    const cache = new FontCache(document, undefined, 'least-recently-used');
    readAs(cache, 20, firstKey);
    read(cache, 22);
    readAs(cache, 20, firstKey);
    const second = readAs(cache, 21, secondKey);
    readAs(cache, 23, thirdKey);
    const beforeForgetting = (loads.get(22) ?? 0) + MAX_FONT_CACHE_BYTES;
    const limited = operationBudgets({ maxProcessedBytes: beforeForgetting + PADDED_BYTES, maxImageBytes: Number.MAX_SAFE_INTEGER });
    let refusal: unknown;
    try {
      withBudgets(limited, () => read(cache, 22));
    } catch (error) {
      refusal = error;
    }
    let again: FontModel | undefined;
    const charge = beyondLoad(21, () => (again = readAs(cache, 21, secondKey)));
    expect(refusal).toBeInstanceOf(ResourceLimitError);
    expect(refusal).toMatchObject({ reason: 'max-processed-bytes' });
    expect([limited.meter.used - beforeForgetting, charge, again?.identity === second.identity]).toStrictEqual([12_148, 6434, true]);
  });

  it('forgets only the records that take the others back within the bound', () => {
    const cache = new FontCache(document, undefined, 'least-recently-used');
    // Font 20's record, under its own key, counts what font 22's does, so recording 22 once 20, 21 and 23 fill the bound forgets 20 alone and leaves the records at the bound.
    const keys = [longKey(21, 1_000_000), longKey(23, RECORD_LIMIT - 3 * RECORD_BYTES - 4 - 1_000_000)];
    read(cache, 20);
    const b = readAs(cache, 21, keys[0] ?? '');
    readAs(cache, 23, keys[1] ?? '');
    read(cache, 22);
    const forgetting = beyondLoad(24, () => read(cache, 24));
    let again: FontModel | undefined;
    const bCharge = beyondLoad(21, () => (again = readAs(cache, 21, keys[0] ?? '')));
    expect([forgetting, bCharge, again?.identity === b.identity]).toStrictEqual([PADDED_BYTES, PADDED_BYTES + 10 * ITEM_BYTES, true]);
  });

  it('forgets at once, charging its count, the record of a font whose key alone counts past the bound', () => {
    const cache = new FontCache(document, undefined, 'least-recently-used');
    const key = longKey(21, RECORD_LIMIT - RECORD_BYTES + 1);
    const first = readAs(cache, 21, key);
    const filling = beyondLoad(22, () => read(cache, 22));
    let again: FontModel | undefined;
    const charge = beyondLoad(21, () => (again = readAs(cache, 21, key)));
    expect([filling, charge, again?.identity === first.identity]).toStrictEqual([PADDED_BYTES + 10 * ITEM_BYTES, 0, false]);
  });

  it('counts a record no longer once its font is read again, so that dropping and reading one font again forgets nothing however often it repeats', () => {
    // The record of font 20 counts more than half the bound, so two such records kept at once would forget one.
    const key = longKey(20, RECORD_LIMIT / 2);
    const cache = new FontCache(document, undefined, 'least-recently-used');
    const first = readAs(cache, 20, key);
    const charges: Array<number> = [];
    let last: FontModel | undefined;
    for (let round = 0; round < 4; round++) {
      charges.push(
        beyondLoad(22, () => read(cache, 22)),
        beyondLoad(20, () => (last = readAs(cache, 20, key))),
      );
    }
    expect([charges, last?.identity === first.identity]).toStrictEqual([
      [0, PADDED_BYTES, MAX_FONT_CACHE_BYTES, PADDED_BYTES, MAX_FONT_CACHE_BYTES, PADDED_BYTES, MAX_FONT_CACHE_BYTES, PADDED_BYTES],
      true,
    ]);
  });
});

// A font, object 20, with the objects it refers to, and what is done with it before its count is read.
interface CountedShape {
  readonly font: string;
  readonly objects?: ReadonlyArray<TestObject>;
  readonly use?: (font: FontModel) => void;
}

// A document whose cache of parsed objects keeps nothing, as `uncached` makes, and what reading font 20 again in a cache of it charges: in all, and before it reads the first object of the font.
interface ReloadCharges {
  readonly document: ReturnType<typeof fontDocument>;
  readonly reload: (cache: FontCache) => readonly [number, number];
}

const reloadCharges = (objects: ReadonlyArray<TestObject>): ReloadCharges => {
  let first: number | undefined;
  let watching = false;
  const document = fontDocument(objects, {
    parsedObjectCacheBytes: 0,
    maxObjectValues: 1_000_000,
    beforeRead: () => {
      if (watching) {
        first ??= currentMeter().used;
      }
    },
  });
  const firstRead = (): number => first ?? Number.NaN;
  return {
    document,
    reload: cache =>
      inOperation(() => {
        first = undefined;
        const before = currentMeter().used;
        watching = true;
        read(cache, 20);
        watching = false;
        return [currentMeter().used - before, firstRead() - before] as const;
      }),
  };
};

// What reading font 20 of `shape` again, after its use and after font 22 dropped it, charges before it reads any object of the font: its counted bytes.
const countedOf = ({ font, objects = [], use }: CountedShape): number => {
  const { document, reload } = reloadCharges([{ number: 20, body: font }, ...objects, counting(22, MAX_FONT_CACHE_BYTES)]);
  const cache = new FontCache(document, undefined, 'least-recently-used');
  const model = read(cache, 20);
  use?.(model);
  read(cache, 22);
  return reload(cache)[1];
};

const MINIMAL_CID_FONT = '/Type/Font/Subtype/CIDFontType2/BaseFont/Test/CIDSystemInfo<</Registry(Adobe)/Ordering(Identity)/Supplement 0>>';
const HELVETICA = '/Type/Font/Subtype/Type1/BaseFont/Helvetica';
// What the font cache counts for a Type 0 font with a W of 50 single CIDs and a W2 of 50 groups, which it leaves out of the count, arrays and entries alike, so that it counts what the font without them counts.
const WIDE_COUNTED = 5785;
const range = (count: number): Array<number> => Array.from({ length: count }, (_, index) => index);

// Whether reading font 20, a Type 0 font with Encoding `encoding` whose descendant's W is object 30, reads object 30.
const readsW = (encoding: string): boolean => {
  const reads: Array<number> = [];
  const document = fontDocument(
    [
      { number: 20, body: type0Font(encoding, `${MINIMAL_CID_FONT}/W 30 0 R`) },
      { number: 30, body: '[1[600]]' },
    ],
    {
      beforeRead: object => {
        if (object.kind === 'object') {
          reads.push(object.objectNumber);
        }
      },
    },
  );
  read(new FontCache(document, undefined, 'least-recently-used'), 20);
  return reads.includes(30);
};

// Reads font 20 three times through a CMap provider that sets object `edited` to itself while the first load runs, after that load has read the font's own object, 20: whether the provider ran, what the second read charges, and whether the third gives the first model and its identity.
const readAfterProviderEdit = (edited: number): [boolean, number, boolean, boolean] => {
  const document = uncached([
    { number: 20, body: type0Font('/Test-H', CID_FONT_TYPE2) },
    { number: 30, body: '1' },
  ]);
  let edits = 0;
  const provider: CMapProvider = {
    cmap: name => {
      edits += 1;
      document.objects.set(
        pdfReference(edited, 0),
        inOperation(() => document.objects.get(pdfReference(edited, 0))),
      );
      return name === 'Test-H' ? latin1Bytes(`${CODESPACE_2} 1 begincidrange <0000> <FFFF> 0 endcidrange`) : undefined;
    },
  };
  const cache = new FontCache(document, provider, 'least-recently-used');
  const first = read(cache, 20);
  const count = charged(() => read(cache, 20));
  const again = read(cache, 20);
  return [edits > 0, count, again === first, again.identity === first.identity];
};

describe('what the font cache counts', () => {
  it('reuses within one string the glyph of a code a dropped composite font shows twice, apart', () => {
    const cache = new FontCache(droppingDocument, undefined, 'least-recently-used');
    const font = read(cache, 21);
    read(cache, 22);
    const glyphs = glyphsOf(font, codes(65, 66, 65));
    expect([glyphs[0] === glyphs[2], glyphs[0] === glyphs[1], pick(glyphs, 'cid')]).toStrictEqual([true, false, [65, 66, 65]]);
  });

  it('reads a font again at its next read, charged its count, when its CMap provider edits an object the font read while the font loads, and not for an edit of another object', () => {
    const reloaded = readAfterProviderEdit(20);
    // The provider sets object 30 twice, so the read charges only the two entries of the edit log it reads.
    expect([reloaded[0], reloaded[1] > 0, reloaded[2], reloaded[3], readAfterProviderEdit(30)]).toStrictEqual([
      true,
      true,
      false,
      false,
      [true, 2, true, true],
    ]);
  });

  it('charges a dropped font its count before it reads the font again, so that a budget too small for the count reads nothing', () => {
    const reads: Array<number> = [];
    const document = fontDocument([padded(20, 0), counting(22, MAX_FONT_CACHE_BYTES)], {
      parsedObjectCacheBytes: 0,
      maxObjectValues: 1_000_000,
      beforeRead: read => {
        if (read.kind === 'object') {
          reads.push(read.objectNumber);
        }
      },
    });
    const run = (room: number): string => {
      const budgets = operationBudgets({ maxProcessedBytes: Number.MAX_SAFE_INTEGER, maxImageBytes: Number.MAX_SAFE_INTEGER });
      return withBudgets(budgets, () => {
        const cache = new FontCacheOutsideOperation(document, undefined, 'least-recently-used');
        cache.font(pdfReference(20, 0), '20.0');
        cache.font(pdfReference(22, 0), '22.0');
        reads.length = 0;
        const limited = operationBudgets({ maxProcessedBytes: room, maxImageBytes: Number.MAX_SAFE_INTEGER });
        try {
          withBudgets(limited, () => cache.font(pdfReference(20, 0), '20.0'));
          return 'read';
        } catch (error: unknown) {
          return error instanceof ResourceLimitError ? error.reason : String(error);
        }
      });
    };
    expect([run(PADDED_BYTES - 1), [...reads]]).toStrictEqual(['max-processed-bytes', []]);
  });

  it('counts neither the W and W2 arrays of a font nor their entries in the bound, and builds no entry again when it reads a dropped font again', () => {
    const singles = range(50)
      .map(cid => `${String(2 * cid)} [500]`)
      .join(' ');
    const groups = range(50)
      .map(cid => `${String(2 * cid)} [-1000 500 880]`)
      .join(' ');
    const font = type0Font('/Identity-V', `${MINIMAL_CID_FONT}/W[${singles}]/W2[${groups}]`);
    const kept = (pad: number): boolean => {
      const cache = new FontCache(uncached([{ number: 20, body: font }, counting(21, pad)]), undefined, 'least-recently-used');
      const first = read(cache, 20);
      read(cache, 21);
      return read(cache, 20) === first;
    };
    const { document, reload } = reloadCharges([{ number: 20, body: font }, counting(22, MAX_FONT_CACHE_BYTES)]);
    const cache = new FontCache(document, undefined, 'least-recently-used');
    read(cache, 20);
    read(cache, 22);
    const [reread, counted] = reload(cache);
    const fresh = new FontCache(document, undefined, 'whole-call');
    read(fresh, 22);
    const load = charged(() => read(fresh, 20));
    // A first load builds 50 W entries of 144 bytes and 50 W2 entries of 192, which a load after the font was dropped takes from the cache.
    expect([kept(MAX_FONT_CACHE_BYTES - WIDE_COUNTED), kept(MAX_FONT_CACHE_BYTES - WIDE_COUNTED + 1), counted, load - (reread - counted)]).toStrictEqual([
      true,
      false,
      WIDE_COUNTED,
      50 * 144 + 50 * 192,
    ]);
  });

  it('charges a dropped composite font its count alone before it reads the font again, and reads it again at exactly the charge of that count and its load', () => {
    const singles = range(50)
      .map(cid => `${String(2 * cid)} [500]`)
      .join(' ');
    const font = type0Font('/Identity-V', `${MINIMAL_CID_FONT}/W[${singles}]/W2[${singles.replaceAll('[500]', '[-1000 500 880]')}]`);
    const objects = [{ number: 20, body: font }, counting(22, MAX_FONT_CACHE_BYTES)];
    const { document: measured, reload } = reloadCharges(objects);
    const measuring = new FontCache(measured, undefined, 'least-recently-used');
    read(measuring, 20);
    read(measuring, 22);
    const [total, counted] = reload(measuring);
    const reads: Array<number> = [];
    const document = fontDocument(objects, {
      parsedObjectCacheBytes: 0,
      maxObjectValues: 1_000_000,
      beforeRead: object => {
        if (object.kind === 'object') {
          reads.push(object.objectNumber);
        }
      },
    });
    const run = (room: number): [string, boolean] => {
      const budgets = operationBudgets({ maxProcessedBytes: Number.MAX_SAFE_INTEGER, maxImageBytes: Number.MAX_SAFE_INTEGER });
      return withBudgets(budgets, () => {
        const cache = new FontCacheOutsideOperation(document, undefined, 'least-recently-used');
        cache.font(pdfReference(20, 0), '20.0');
        cache.font(pdfReference(22, 0), '22.0');
        reads.length = 0;
        const limited = operationBudgets({ maxProcessedBytes: room, maxImageBytes: Number.MAX_SAFE_INTEGER });
        try {
          withBudgets(limited, () => cache.font(pdfReference(20, 0), '20.0'));
          return ['read', reads.length > 0];
        } catch (error: unknown) {
          return [error instanceof ResourceLimitError ? error.reason : String(error), reads.length > 0];
        }
      });
    };
    expect([counted, run(counted - 1), run(counted), run(total - 1), run(total)]).toStrictEqual([
      WIDE_COUNTED,
      ['max-processed-bytes', false],
      ['max-processed-bytes', true],
      ['max-processed-bytes', true],
      ['read', true],
    ]);
  });

  it('builds the W entries of a dropped font again only when an edit came after its load, from the edited objects', () => {
    const { document, reload } = reloadCharges([
      { number: 20, body: type0Font('/Identity-H', `${MINIMAL_CID_FONT}/W 30 0 R`) },
      { number: 30, body: '[1[600]]' },
      { number: 31, body: '1' },
      counting(22, MAX_FONT_CACHE_BYTES),
    ]);
    const cache = new FontCache(document, undefined, 'least-recently-used');
    const first = widthOf(read(cache, 20));
    // What reading font 20 again after `edit` charges beyond its count, and the width of CID 1 in the font read again.
    const again = (edit: () => void): [number, number | undefined] => {
      read(cache, 22);
      edit();
      const [total, counted] = reload(cache);
      return [total - counted, widthOf(read(cache, 20))];
    };
    const [unedited, uneditedWidth] = again(() => undefined);
    const [revised, revisedWidth] = again(() => {
      document.objects.set(pdfReference(31, 0), pdfInteger(2));
    });
    const [afterRevised] = again(() => undefined);
    const [, editedWidth] = again(() => {
      document.objects.set(pdfReference(30, 0), pdfArray([pdfInteger(1), pdfArray([pdfInteger(700)])]));
    });
    const other = widthOf(read(new FontCache(document, undefined, 'least-recently-used'), 20));
    // An edit of any object gives the font a new object revision, whose load reads its W array, object 30, again, charged 536 bytes, and builds its one entry, 144 bytes; a later load with no edit in between takes that entry from the cache.
    expect([first, uneditedWidth, revisedWidth, editedWidth, other, revised - unedited, afterRevised - unedited]).toStrictEqual([
      0.6,
      0.6,
      0.6,
      0.7,
      0.7,
      536 + 144,
      0,
    ]);
  });

  it('keeps no W entries of a font whose load fails after building them, and builds and charges them again at each read', () => {
    // The descendant's FontDescriptor names generation 1 of object 40, whose generation is 0, so reading it, after W is built, throws.
    const font = type0Font('/Identity-H', `${MINIMAL_CID_FONT}/W[1[600 700]]/FontDescriptor 40 1 R`);
    const cache = new FontCache(
      fontDocument([
        { number: 20, body: font },
        { number: 40, body: '<</Type/FontDescriptor/FontName/Test/Flags 4>>' },
      ]),
      undefined,
      'least-recently-used',
    );
    const attempt = (): [number, string] =>
      inOperation(() => {
        const before = currentMeter().used;
        try {
          read(cache, 20);
          return [currentMeter().used - before, 'read'];
        } catch (error: unknown) {
          return [currentMeter().used - before, error instanceof ParseError ? String(error.reason) : String(error)];
        }
      });
    // The second read is charged the two W entries again, 144 bytes each; the first also resolves Identity-H and parses the font.
    expect([attempt(), attempt()]).toStrictEqual([
      [4888, 'generation-mismatch'],
      [2 * 144, 'generation-mismatch'],
    ]);
  });

  it('builds no W entries of a Type 0 font whose Encoding CMap is not available', () => {
    expect([readsW('/Identity-H'), readsW('/Missing-H')]).toStrictEqual([true, false]);
  });

  it('counts each part of a font at its own literal', () => {
    const shapes: ReadonlyArray<readonly [string, CountedShape]> = [
      ['bare Helvetica', { font: `<<${HELVETICA}>>` }],
      ['200 Widths', { font: `<<${HELVETICA}/FirstChar 0/LastChar 199/Widths[${'500 '.repeat(200)}]>>` }],
      ['two null entries', { font: `<<${HELVETICA}/X null/Y null>>` }],
      ['two invalid values', { font: `<<${HELVETICA}/X 1.2.3/Y foo>>` }],
      ['nested dictionaries', { font: `<<${HELVETICA}/X<</A<</B 1>>>>>>` }],
      ['a string and nested arrays', { font: `<<${HELVETICA}/X(abcdefghij)/Y[1[2 3]]>>` }],
      ['not a dictionary', { font: '5' }],
      ['minimal CIDFontType2, direct descendant', { font: type0Font('/Identity-H', MINIMAL_CID_FONT) }],
      [
        'minimal CIDFontType2, indirect descendant',
        {
          font: '<</Type/Font/Subtype/Type0/BaseFont/Test/Encoding/Identity-H/DescendantFonts[30 0 R]>>',
          objects: [{ number: 30, body: `<<${MINIMAL_CID_FONT}>>` }],
        },
      ],
      [
        'W of 50 single CIDs',
        {
          font: type0Font(
            '/Identity-H',
            `${MINIMAL_CID_FONT}/W[${range(50)
              .map(cid => `${String(2 * cid)} [500]`)
              .join(' ')}]`,
          ),
        },
      ],
      [
        'W of 50 ranges',
        {
          font: type0Font(
            '/Identity-H',
            `${MINIMAL_CID_FONT}/W[${range(50)
              .map(cid => `${String(2 * cid)} ${String(2 * cid + 1)} 500`)
              .join(' ')}]`,
          ),
        },
      ],
      [
        'W2 of 50 groups',
        {
          font: type0Font(
            '/Identity-V',
            `${MINIMAL_CID_FONT}/W2[${range(50)
              .map(cid => `${String(2 * cid)} [-1000 500 880]`)
              .join(' ')}]`,
          ),
        },
      ],
      ['100 distinct codes kept', { font: type0Font('/Identity-H', MINIMAL_CID_FONT), use: font => glyphsOf(font, codes(...range(100))) }],
      [
        'CIDToGIDMap of 1,000 bytes',
        { font: type0Font('/Identity-H', `${MINIMAL_CID_FONT}/CIDToGIDMap 30 0 R`), objects: [{ number: 30, body: streamBody('', '\u0000'.repeat(1000)) }] },
      ],
      ['Type 3, nothing shown', { font: type3Font(''), objects: PROCEDURES }],
      ['Type 3, one glyph shown', { font: type3Font(''), objects: PROCEDURES, use: font => glyphsOf(font, 'a') }],
      [
        'Type 3, CharProcs indirect',
        {
          font: type3Font('').replace('/CharProcs<</a 12 0 R/g0 12 0 R/blank 13 0 R>>', '/CharProcs 30 0 R'),
          objects: [...PROCEDURES, { number: 30, body: '<</a 12 0 R/g0 12 0 R/blank 13 0 R>>' }],
        },
      ],
      ['TrueType, descriptor direct', { font: '<</Type/Font/Subtype/TrueType/BaseFont/Test/FontDescriptor<</Type/FontDescriptor/FontName/Test/Flags 4>>>>' }],
      [
        'TrueType, descriptor indirect',
        {
          font: '<</Type/Font/Subtype/TrueType/BaseFont/Test/FontDescriptor 30 0 R>>',
          objects: [{ number: 30, body: '<</Type/FontDescriptor/FontName/Test/Flags 4>>' }],
        },
      ],
      [
        'Type 1, descriptor indirect',
        {
          font: '<</Type/Font/Subtype/Type1/BaseFont/Test/FontDescriptor 30 0 R>>',
          objects: [{ number: 30, body: '<</Type/FontDescriptor/FontName/Test/Flags 4>>' }],
        },
      ],
    ];
    expect(shapes.map(([label, shape]) => [label, countedOf(shape)])).toStrictEqual([
      ['bare Helvetica', 4891],
      ['200 Widths', 22_490],
      ['two null entries', 5259],
      ['two invalid values', 5717],
      ['nested dictionaries', 5894],
      ['a string and nested arrays', 6231],
      ['not a dictionary', 4096],
      ['minimal CIDFontType2, direct descendant', 5785],
      ['minimal CIDFontType2, indirect descendant', 5785],
      ['W of 50 single CIDs', 5785],
      ['W of 50 ranges', 5785],
      ['W2 of 50 groups', 5785],
      ['100 distinct codes kept', 68_185],
      ['CIDToGIDMap of 1,000 bytes', 6980],
      ['Type 3, nothing shown', 9507],
      ['Type 3, one glyph shown', 10_467],
      ['Type 3, CharProcs indirect', 9507],
      ['TrueType, descriptor direct', 5882],
      ['TrueType, descriptor indirect', 5882],
      ['Type 1, descriptor indirect', 5089],
    ]);
  });
});

// The same value as `number` has, set again.
const setAgain = (objects: EditedObjects, number: number): void => {
  objects.set(
    pdfReference(number, 0),
    inOperation(() => objects.get(pdfReference(number, 0))),
  );
};

// A font's ToUnicode state and writing mode.
const cmapState = (font: FontModel): [FontModel['toUnicode'], 0 | 1] => [font.toUnicode, font.writingMode];

// A font whose descendant's W array, 900, gives the CIDs from 0 their widths through `references` references, so that its load reads `references` + 3 objects.
const fontReading = (references: number): ReadonlyArray<TestObject> => [
  { number: 20, body: '<</Type/Font/Subtype/Type0/BaseFont/X/Encoding/Identity-H/DescendantFonts[21 0 R]>>' },
  { number: 21, body: '<</Type/Font/Subtype/CIDFontType0/BaseFont/X/CIDSystemInfo<</Registry(Adobe)/Ordering(Identity)/Supplement 0>>/W 900 0 R>>' },
  { number: 900, body: `[0[${Array.from({ length: references }, (_, index) => `${String(1000 + index)} 0 R`).join(' ')}]]` },
  ...Array.from({ length: references }, (_, index) => ({ number: 1000 + index, body: '0' })),
  { number: 30, body: '1' },
  { number: 31, body: '1' },
  { number: 32, body: '1' },
];

// A Type 0 font whose descendant's W array gives the CIDs from 0 their widths through `references` references to integers, which its load reads.
const readingShape = (references: number): CountedShape => ({
  font: '<</Type/Font/Subtype/Type0/BaseFont/X/Encoding/Identity-H/DescendantFonts[<</Type/Font/Subtype/CIDFontType0/BaseFont/X/W 30 0 R>>]>>',
  objects: [
    { number: 30, body: `[0[${Array.from({ length: references }, (_, index) => `${String(100 + index)} 0 R`).join(' ')}]]` },
    ...Array.from({ length: references }, (_, index) => ({ number: 100 + index, body: '0' })),
  ],
});

// The questions the cache asks the edit log at a read of font 20 after `edits` edits of objects it did not read, and whether the read gives the same model.
const questions = (references: number, edits: number): [number, boolean, number] => {
  const loaded = fontDocument(fontReading(references), { maxObjectValues: 1_000_000 });
  const objects = new CountingObjects(loaded.objects.store);
  const cache = new FontCache({ objects, maxDecodedBytes: loaded.maxDecodedBytes, maxNesting: loaded.maxNesting }, undefined, 'least-recently-used');
  const first = read(cache, 20);
  for (let edit = 0; edit < edits; edit++) {
    objects.set(pdfReference(30 + (edit % 3), 0), pdfInteger(edit));
  }
  objects.questions = 0;
  const again = read(cache, 20);
  const asked = objects.questions;
  objects.questions = 0;
  read(cache, 20);
  return [asked, again === first, objects.questions];
};

// Font 20, whose W item 16 gives CID 1 its width, is dropped with font 21, read under a key whose record alone passes the bound, so that the cache forgets font 20's record; `edited` is set before font 20 is read again.
const rereadForgotten = (edited: number | undefined): [number, number | undefined, number, number | undefined] => {
  const document = uncached([
    { number: 20, body: type0Font('/Identity-H', `${MINIMAL_CID_FONT}/W 15 0 R`) },
    { number: 15, body: '[1[16 0 R]]' },
    { number: 16, body: '700' },
    padded(21, 0),
    counting(22, MAX_FONT_CACHE_BYTES),
    { number: 31, body: '1' },
  ]);
  const cache = new FontCache(document, undefined, 'least-recently-used');
  read(cache, 20);
  readAs(cache, 21, longKey(21, RECORD_LIMIT));
  read(cache, 22);
  if (edited !== undefined) {
    document.objects.set(pdfReference(edited, 0), pdfInteger(2));
  }
  const again = read(cache, 20);
  const width = widthOf(again);
  document.objects.set(pdfReference(16, 0), pdfInteger(100));
  const edited16 = read(cache, 20);
  return [again.identitySerial, width, edited16.identitySerial, widthOf(edited16)];
};

describe('edits made during the call', () => {
  // Font 20 reads its descriptor, 12, and its W array, 30; nothing reads object 31.
  const EDITED_FONT = type0Font('/Identity-H', `${MINIMAL_CID_FONT}/FontDescriptor 12 0 R/W 30 0 R`);
  const EDITED_OBJECTS: ReadonlyArray<TestObject> = [
    { number: 12, body: '<</Type/FontDescriptor/FontName/Test/Flags 4>>' },
    { number: 30, body: '[1[600]]' },
    { number: 31, body: '1' },
  ];

  it('reads a kept font again, charged its count, after an edit of its descriptor, of the W array it read or of the trailer, and returns the same model after an edit of another object, charged only the edit log entry it reads', () => {
    const count = countedOf({ font: EDITED_FONT, objects: EDITED_OBJECTS });
    // What the next read of font 20 charges after `edit`: `count + n` when it charges the font's count and n edit log entries before reading any object, and what it charges when it reads none; and whether it gives the same model, the same identity, and the width of CID 1.
    const after = (edit: (objects: EditedObjects) => void): [number | string, boolean, boolean, number | undefined] => {
      const { document, reload } = reloadCharges([{ number: 20, body: EDITED_FONT }, ...EDITED_OBJECTS]);
      const cache = new FontCache(document, undefined, 'least-recently-used');
      const first = read(cache, 20);
      edit(document.objects);
      const [total, counted] = reload(cache);
      const again = read(cache, 20);
      return [Number.isNaN(counted) ? total : `count + ${String(counted - count)}`, again === first, again.identity === first.identity, widthOf(again)];
    };
    expect([
      after(objects => {
        setAgain(objects, 12);
      }),
      after(objects => {
        objects.set(pdfReference(30, 0), pdfArray([pdfInteger(1), pdfArray([pdfInteger(700)])]));
      }),
      after(objects => {
        objects.setTrailerEntry(latin1Bytes('Custom'), pdfInteger(1));
      }),
      after(objects => {
        objects.set(pdfReference(31, 0), pdfInteger(2));
      }),
    ]).toStrictEqual([
      ['count + 1', false, false, 0.6],
      ['count + 1', false, false, 0.7],
      ['count + 0', false, false, 0.6],
      [1, true, true, 0.6],
    ]);
  });

  it('reads a kept font again once an added object takes the number past MAX_OBJECT_NUMBER that its Widths reference names', () => {
    // The cross-reference stream lists object MAX_OBJECT_NUMBER, so the first object added takes the number after it, which font 20's Widths names.
    const loaded = internalsOf(
      loadDocument(
        buildPdf([
          {
            xref: 'stream',
            xrefStreamNumber: 3,
            objects: [
              { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
              { number: 2, body: '<</Type/Pages/Kids[]/Count 0>>' },
              { number: 20, body: `<</Type/Font/Subtype/Type1/BaseFont/Test/FirstChar 65/LastChar 65/Widths ${String(MAX_OBJECT_NUMBER + 1)} 0 R>>` },
              { number: MAX_OBJECT_NUMBER, body: 'null' },
            ],
            trailer: '/Root 1 0 R',
          },
        ]).bytes,
      ),
    );
    if (loaded === undefined) {
      throw new Error('the document has no internals');
    }
    const cache = new FontCache(loaded, undefined, 'least-recently-used');
    const before = glyphsOf(read(cache, 20), 'A')[0]?.width;
    const added = loaded.objects.add(pdfArray([pdfInteger(500)]));
    const kept = glyphsOf(read(cache, 20), 'A')[0]?.width;
    const fresh = glyphsOf(read(new FontCache(loaded, undefined, 'least-recently-used'), 20), 'A')[0]?.width;
    expect([added.objectNumber, before, kept, fresh]).toStrictEqual([MAX_OBJECT_NUMBER + 1, undefined, 0.5, 0.5]);
  });

  it('sees an edit of a W item that a font read again with the identity and W lookups of its dropped model did not read again', () => {
    const document = uncached([
      { number: 20, body: type0Font('/Identity-H', `${MINIMAL_CID_FONT}/W 15 0 R`) },
      { number: 15, body: '[1[16 0 R]]' },
      { number: 16, body: '700' },
      counting(22, MAX_FONT_CACHE_BYTES),
    ]);
    const cache = new FontCache(document, undefined, 'least-recently-used');
    const first = read(cache, 20);
    const firstWidth = widthOf(first);
    read(cache, 22);
    const reloaded = read(cache, 20);
    const reloadedWidth = widthOf(reloaded);
    document.objects.set(pdfReference(16, 0), pdfInteger(100));
    const edited = read(cache, 20);
    expect([
      firstWidth,
      reloaded.identity === first.identity,
      reloadedWidth,
      edited === reloaded,
      edited.identity === first.identity,
      widthOf(edited),
    ]).toStrictEqual([0.7, true, 0.7, false, false, 0.1]);
  });

  it('sees an edit of the program that a font read again with the identity of its dropped model decodes, and one the dropped model decoded', () => {
    const smaller = syntheticTrueType({ name: 'Test', glyphs: [{ advance: 1000 }, { advance: 1000, box: [0, 0, 500, 300] }], characters: [[0x41, 1]] });
    // The box of A that font 20 gives after a reload with the same identity and an edit of its program, 13, made after the reload; the model that decodes the program first is the dropped one or the reloaded one.
    const boxAfterEdit = (decodedBy: 'dropped' | 'reloaded'): [boolean, ReturnType<typeof boxOf>, ReturnType<typeof boxOf>] => {
      const document = uncached(PROGRAM_OBJECTS);
      const cache = new FontCache(document, undefined, 'least-recently-used');
      const first = read(cache, 20);
      if (decodedBy === 'dropped') {
        boundsCharge(first);
      }
      read(cache, 22);
      const reloaded = read(cache, 20);
      const [, before] = boundsCharge(reloaded);
      document.objects.set(pdfReference(13, 0), { kind: 'stream', dictionary: new PdfDictionaryEntries(), data: smaller });
      const edited = read(cache, 20);
      return [reloaded.identity === first.identity && edited.identity !== first.identity, boxOf(before), boxOf(boundsCharge(edited)[1])];
    };
    expect([boxAfterEdit('dropped'), boxAfterEdit('reloaded')]).toStrictEqual([
      [true, [0, 0, 0.5, 0.7], [0, 0, 0.5, 0.3]],
      [true, [0, 0, 0.5, 0.7], [0, 0, 0.5, 0.3]],
    ]);
  });

  it('sees an edit of the program that a font read again with the identity of its dropped model takes from the dropped model only after the edit', () => {
    const smaller = syntheticTrueType({ name: 'Test', glyphs: [{ advance: 1000 }, { advance: 1000, box: [0, 0, 500, 300] }], characters: [[0x41, 1]] });
    // The dropped model decodes program 13; the model read again with its identity reads no table before 13 is edited, and the next read of font 20 reads a table.
    const document = uncached(PROGRAM_OBJECTS);
    const cache = new FontCache(document, undefined, 'least-recently-used');
    const first = read(cache, 20);
    boundsCharge(first);
    read(cache, 22);
    const reloaded = read(cache, 20);
    document.objects.set(pdfReference(13, 0), { kind: 'stream', dictionary: new PdfDictionaryEntries(), data: smaller });
    const edited = read(cache, 20);
    expect([reloaded.identity === first.identity, edited === reloaded, boxOf(boundsCharge(edited)[1])]).toStrictEqual([true, false, [0, 0, 0.5, 0.3]]);
  });

  it('sees its ToUnicode stream set to null and its Encoding CMap stream set to the name Identity-V at its next read, while an edit of the CMap a usecmap names is not read', () => {
    const cmap = (name: string, extra = ''): string =>
      streamBody(`/Type/CMap/CMapName/${name}${extra}`, `/CMapName /${name} def ${CODESPACE_2} 1 begincidrange <0000> <FFFF> 0 endcidrange`);
    const document = uncached([
      { number: 20, body: '<</Type/Font/Subtype/Type0/BaseFont/X/Encoding 19 0 R/DescendantFonts[12 0 R]/ToUnicode 18 0 R>>' },
      { number: 12, body: `<<${MINIMAL_CID_FONT}>>` },
      { number: 18, body: streamBody('', `${CODESPACE_2} 1 beginbfchar <0001> <0041> endbfchar`) },
      { number: 19, body: cmap('Child', '/UseCMap 21 0 R') },
      { number: 21, body: cmap('Parent') },
    ]);
    const cache = new FontCache(document, undefined, 'least-recently-used');
    const first = read(cache, 20);
    setAgain(document.objects, 21);
    const parentEdited = read(cache, 20);
    document.objects.set(pdfReference(18, 0), { kind: 'null' });
    const toUnicodeEdited = read(cache, 20);
    document.objects.set(pdfReference(19, 0), { kind: 'name', bytes: latin1Bytes('Identity-V') });
    const edited = read(cache, 20);
    expect([cmapState(first), parentEdited === first, cmapState(toUnicodeEdited), cmapState(edited)]).toStrictEqual([
      ['present', 0],
      true,
      ['absent', 0],
      ['absent', 1],
    ]);
  });

  it('asks the edit log once for each object edited since a font was last read, whatever the number of objects the font read', () => {
    expect([questions(1, 0), questions(1, 3), questions(40_000, 0), questions(40_000, 3), questions(40_000, 7)]).toStrictEqual([
      [0, true, 0],
      [3, true, 0],
      [0, true, 0],
      [3, true, 0],
      [3, true, 0],
    ]);
  });

  it('charges a processed byte for each entry of the edit log a kept font reads, a superseded entry included, and none at a read with no edit since', () => {
    // Font 20 reads neither object 31 nor object 32; the second edit of 31 supersedes the first, so the log holds three entries and two objects to ask about.
    const document = uncached([padded(20, 0), { number: 31, body: '1' }, { number: 32, body: '1' }]);
    const cache = new FontCache(document, undefined, 'least-recently-used');
    const first = read(cache, 20);
    document.objects.set(pdfReference(31, 0), pdfInteger(2));
    document.objects.set(pdfReference(32, 0), pdfInteger(2));
    document.objects.set(pdfReference(31, 0), pdfInteger(3));
    const afterEdits = charged(() => read(cache, 20));
    const unedited = charged(() => read(cache, 20));
    expect([afterEdits, unedited, read(cache, 20) === first]).toStrictEqual([3, 0, true]);
  });

  it('reads a font whose record was forgotten with the W lookups of its earlier model, serial 0 with no edit in the call and a serial of its own after one', () => {
    expect([rereadForgotten(undefined), rereadForgotten(31)]).toStrictEqual([
      [0, 0.7, 1, 0.1],
      [1, 0.7, 2, 0.1],
    ]);
  });

  it('reads a font again after an object it found missing is added', () => {
    // Object 39 makes the next object added take number 40, which font 20's FontDescriptor names.
    const document = uncached([
      { number: 20, body: '<</Type/Font/Subtype/TrueType/BaseFont/Test/FontDescriptor 40 0 R>>' },
      { number: 39, body: '1' },
    ]);
    const cache = new FontCache(document, undefined, 'least-recently-used');
    const first = read(cache, 20);
    const added = document.objects.add(pdfDictionary(new PdfDictionaryEntries([[latin1Bytes('Flags'), pdfInteger(4)]])));
    const again = read(cache, 20);
    expect([added.objectNumber, again === first, again.identity === first.identity]).toStrictEqual([40, false, false]);
  });

  it('gives a font read after a load that failed after an edit a serial no earlier model of its key has', () => {
    // Font 20 is set to font 21, whose descendant's FontDescriptor names generation 1 of object 40, whose generation is 0, so that loading it throws, and then to font 22.
    const document = uncached([
      { number: 20, body: type0Font('/Identity-H', MINIMAL_CID_FONT) },
      { number: 21, body: type0Font('/Identity-H', `${MINIMAL_CID_FONT}/FontDescriptor 40 1 R`) },
      { number: 22, body: type0Font('/Identity-H', `${MINIMAL_CID_FONT}/DW 500`) },
      { number: 40, body: '<</Type/FontDescriptor/FontName/Test/Flags 4>>' },
    ]);
    const cache = new FontCache(document, undefined, 'least-recently-used');
    const first = read(cache, 20);
    document.objects.set(
      pdfReference(20, 0),
      inOperation(() => document.objects.get(pdfReference(21, 0))),
    );
    let failure: unknown;
    try {
      read(cache, 20);
    } catch (error: unknown) {
      failure = error;
    }
    document.objects.set(
      pdfReference(20, 0),
      inOperation(() => document.objects.get(pdfReference(22, 0))),
    );
    const again = read(cache, 20);
    expect(failure).toBeInstanceOf(GenerationMismatchError);
    expect([first.identitySerial, again.identitySerial, widthOf(again)]).toStrictEqual([0, 2, 0.5]);
  });

  it('reads no font again in a whole-call cache, whatever the edit', () => {
    const document = uncached([{ number: 20, body: EDITED_FONT }, ...EDITED_OBJECTS]);
    const cache = new FontCache(document, undefined, 'whole-call');
    const first = read(cache, 20);
    setAgain(document.objects, 20);
    setAgain(document.objects, 12);
    expect([charged(() => read(cache, 20)), read(cache, 20) === first]).toStrictEqual([0, true]);
  });
});

// The edits of a document's objects, counting the questions `changedSince` asks.
class CountingObjects extends EditedObjects {
  questions = 0;

  override changedSince(revision: number, read: (objectNumber: number) => boolean): boolean {
    return super.changedSince(revision, objectNumber => {
      this.questions++;
      return read(objectNumber);
    });
  }
}

const METRICS_CID_FONT = '/Type/Font/Subtype/CIDFontType0/BaseFont/X/CIDSystemInfo<</Registry(Adobe)/Ordering(Identity)/Supplement 0>>';
// A key of 128 bytes, longer than Annex C allows, which a parse keeps as read.
const LONG_KEY = 'k'.repeat(128);
// A descendant's entries with a W and a W2 array, a null entry and a key of 128 bytes.
const METRICS_DESCENDANT = `<<${METRICS_CID_FONT}/DW 500/W[1[600 700]3 4 800]/W2[1[-900 300 880]2 3 -800 400 900]/Nul null/${LONG_KEY} 7>>`;
const W_KEY = pdfName('W').bytes;
const W2_KEY = pdfName('W2').bytes;
const DESCENDANT_FONTS_KEY = pdfName('DescendantFonts').bytes;

// How the model's dictionaries stand against the dictionaries as written: each entry of its descendant by key, `written` where the value is the written descendant's own; W and W2 in its descendant; each entry of its font dictionary, `written` where the value is the written font dictionary's own and, for DescendantFonts, each item, `kept descendant` where it is the model's descendant dictionary; and the widths and vertical metrics of CIDs 1 to 5.
const keptAgainstWritten = (model: FontModel, font: PdfDictionaryEntries, descendant: PdfDictionaryEntries) => {
  const kept = model.descendant?.dictionary;
  if (kept === undefined) {
    throw new Error('the model has no descendant');
  }
  const writtenItems = font.get(DESCENDANT_FONTS_KEY);
  const item = (value: PdfDirectObject, index: number): string =>
    value.kind === 'dictionary' && value.entries === kept
      ? 'kept descendant'
      : writtenItems?.kind === 'array' && writtenItems.items[index] === value
        ? 'written'
        : value.kind;
  const glyphs = glyphsOf(model, codes(1, 2, 3, 4, 5));
  return {
    descendant: [...kept.entries()].map(([key, value]) => [latin1Text(key), value === descendant.get(key) ? 'written' : value.kind]),
    metrics: [kept.get(W_KEY), kept.get(W2_KEY)],
    font: [...model.dictionary.entries()].map(([key, value]) => [
      latin1Text(key),
      value === font.get(key) ? 'written' : value.kind === 'array' ? value.items.map(item) : value.kind,
    ]),
    widths: pick(glyphs, 'width'),
    vertical: pick(glyphs, 'vertical'),
  };
};

const KEPT_DESCENDANT_ENTRIES = [
  ['Type', 'written'],
  ['Subtype', 'written'],
  ['BaseFont', 'written'],
  ['CIDSystemInfo', 'written'],
  ['DW', 'written'],
  [LONG_KEY, 'written'],
];
const KEPT_METRICS = {
  metrics: [undefined, undefined],
  widths: [0.6, 0.7, 0.8, 0.8, 0.5],
  vertical: [
    { w1: -0.9, vx: 0.3, vy: 0.88 },
    { w1: -0.8, vx: 0.4, vy: 0.9 },
    { w1: -0.8, vx: 0.4, vy: 0.9 },
    { w1: -1, vx: 0.4, vy: 0.88 },
    { w1: -1, vx: 0.25, vy: 0.88 },
  ],
};

// The entry listFonts gives a Type 0 font of METRICS_DESCENDANT shown on page 0.
const listedType0 = ({
  key,
  reference,
  name,
  descendant,
  encoding,
}: {
  readonly key: string;
  readonly reference: PdfReference | undefined;
  readonly name: string;
  readonly descendant: PdfReference | undefined;
  readonly encoding: 'Identity-H' | 'Identity-V';
}) => ({
  key,
  reference,
  subtype: 'Type0',
  subtypeBytes: latin1Bytes('Type0'),
  name: latin1Bytes(name),
  descendant: { subtype: 'CIDFontType0', reference: descendant, registry: latin1Bytes('Adobe'), ordering: latin1Bytes('Identity'), supplement: 0 },
  descriptor: undefined,
  embedding: { state: 'not-embedded', standard14: false },
  subset: { state: 'not-subset' },
  encoding: { kind: 'cmap', name: latin1Bytes(encoding), predefined: true, embedded: false, writingMode: encoding === 'Identity-V' ? 1 : 0, available: true },
  toUnicode: 'absent',
  type3: undefined,
  pages: [0],
  shownOn: [0],
  problems: [{ code: 'descriptor-missing', detail: 'the font has no font descriptor' }],
});

describe("what a model keeps of its descendant's W and W2 arrays", () => {
  it('keeps a descendant written in a direct font dictionary with every value as written but W and W2, under a font dictionary whose DescendantFonts holds it first', () => {
    const document = fontDocument([
      { number: 10, body: `<</Type/Font/Subtype/Type0/BaseFont/X/Encoding/Identity-V/DescendantFonts[${METRICS_DESCENDANT} 5]>>` },
    ]);
    const font = inOperation(() => document.objects.deref(pdfReference(10, 0)));
    if (font?.kind !== 'dictionary') {
      throw new Error('object 10 is not a dictionary');
    }
    const descendant = font.entries.get(DESCENDANT_FONTS_KEY);
    const written = descendant?.kind === 'array' ? descendant.items[0] : undefined;
    if (written?.kind !== 'dictionary') {
      throw new Error('the descendant is not written in the font dictionary');
    }
    const model = new FontCache(document, undefined, 'least-recently-used').font(font, 'direct font');
    expect(keptAgainstWritten(model, font.entries, written.entries)).toStrictEqual({
      descendant: KEPT_DESCENDANT_ENTRIES,
      font: [
        ['Type', 'written'],
        ['Subtype', 'written'],
        ['BaseFont', 'written'],
        ['Encoding', 'written'],
        ['DescendantFonts', ['kept descendant', 'written']],
      ],
      ...KEPT_METRICS,
    });
  });

  it('keeps a descendant written as an object of its own with every value as written but W and W2, under the font dictionary as written', () => {
    const document = fontDocument([
      { number: 10, body: '<</Type/Font/Subtype/Type0/BaseFont/X/Encoding/Identity-V/DescendantFonts[101 0 R]>>' },
      { number: 101, body: METRICS_DESCENDANT },
    ]);
    const model = new FontCache(document, undefined, 'least-recently-used').font(pdfReference(10, 0), '10.0');
    const [font, descendant] = inOperation(() => [document.objects.deref(pdfReference(10, 0)), document.objects.deref(pdfReference(101, 0))]);
    if (font?.kind !== 'dictionary' || descendant?.kind !== 'dictionary') {
      throw new Error('objects 10 and 101 are not dictionaries');
    }
    expect(keptAgainstWritten(model, font.entries, descendant.entries)).toStrictEqual({
      descendant: KEPT_DESCENDANT_ENTRIES,
      font: [
        ['Type', 'written'],
        ['Subtype', 'written'],
        ['BaseFont', 'written'],
        ['Encoding', 'written'],
        ['DescendantFonts', 'written'],
      ],
      ...KEPT_METRICS,
    });
  });

  it('lists the fonts of a page whose Type 0 fonts have descendants holding W and W2, written in the font or as objects of their own', () => {
    const loaded = loadDocument(
      textPdfBytes({
        pages: [
          {
            content: 'BT /F1 1 Tf <00010002> Tj /F2 1 Tf <0003> Tj /F3 1 Tf <0004> Tj ET',
            resources:
              '/Font<</F1 100 0 R/F2 102 0 R/F3<</Type/Font/Subtype/Type0/BaseFont/Z/Encoding/Identity-H/DescendantFonts[' + METRICS_DESCENDANT + ']>>>>',
          },
        ],
        objects: [
          { number: 100, body: `<</Type/Font/Subtype/Type0/BaseFont/X/Encoding/Identity-V/DescendantFonts[${METRICS_DESCENDANT}]>>` },
          { number: 102, body: '<</Type/Font/Subtype/Type0/BaseFont/Y/Encoding/Identity-H/DescendantFonts[101 0 R]>>' },
          { number: 101, body: METRICS_DESCENDANT },
        ],
      }),
    );
    expect(listFonts(loaded)).toStrictEqual({
      fonts: [
        listedType0({ key: '100.0', reference: pdfReference(100, 0), name: 'X', descendant: undefined, encoding: 'Identity-V' }),
        listedType0({ key: '102.0', reference: pdfReference(102, 0), name: 'Y', descendant: pdfReference(101, 0), encoding: 'Identity-H' }),
        listedType0({ key: 'direct:3.0:4633', reference: undefined, name: 'Z', descendant: undefined, encoding: 'Identity-H' }),
      ],
      unreadable: [],
    });
  });
});

// The count of font 20, `<<HELVETICA/N/Wq7z>>`; when `filler` is given, object 30, an array of the font's names but Wq7z followed by `filler` more distinct names, is read before the font, so that the document shares those names first, up to the 4,096 it shares.
const countedAfterNames = (filler: number | undefined): number => {
  const names = [
    'Type',
    'Font',
    'Subtype',
    'Type1',
    'BaseFont',
    'Helvetica',
    'N',
    ...Array.from({ length: filler ?? 0 }, (_, index) => `f${index.toString(36)}`),
  ];
  const { document, reload } = reloadCharges([
    { number: 20, body: `<<${HELVETICA}/N/Wq7z>>` },
    { number: 30, body: `[${names.map(name => `/${name}`).join('')}]` },
    counting(22, MAX_FONT_CACHE_BYTES),
  ]);
  if (filler !== undefined) {
    inOperation(() => document.objects.deref(pdfReference(30, 0)));
  }
  const cache = new FontCache(document, undefined, 'least-recently-used');
  read(cache, 20);
  read(cache, 22);
  return reload(cache)[1];
};

// What the cache counted for font 20, a TrueType font whose dictionary holds a 128-byte key and value and whose indirect descriptor, object 31, a 200-byte key and value, when font 22 dropped it after `edit`, with objects 20 and 31 first set to copies when `copied`.
const countedAcrossTwoEdits = (copied: boolean, edit: (objects: EditedObjects, cache: FontCache) => void): Array<number> => {
  const document = fontDocument(
    [
      { number: 20, body: `<</Type/Font/Subtype/TrueType/BaseFont/Test/FontDescriptor 31 0 R/${'k'.repeat(128)}/${'v'.repeat(128)}>>` },
      { number: 31, body: `<</Type/FontDescriptor/FontName/Test/Flags 32/${'a'.repeat(200)}/${'b'.repeat(200)}>>` },
      padded(21, 0),
      counting(22, MAX_FONT_CACHE_BYTES),
    ],
    { maxObjectValues: 1_000_000 },
  );
  const { objects } = document;
  return inOperation(() => {
    if (copied) {
      objects.set(pdfReference(20, 0), objects.get(pdfReference(20, 0)));
      objects.set(pdfReference(31, 0), objects.get(pdfReference(31, 0)));
    }
    const cache = new FontCache(document, undefined, 'least-recently-used');
    const counts: Array<number> = [];
    cache.onDrop((model, bytes) => {
      if (model.key === '20.0') {
        counts.push(bytes);
      }
    });
    read(cache, 20);
    edit(objects, cache);
    read(cache, 22);
    return counts;
  });
};

describe('what the font cache counts for a name the document does not share', () => {
  it('counts edited dictionary keys and name values as shared, including inside arrays', () => {
    const reference = pdfReference(20, 0);
    const results = ['', `/${'k'.repeat(128)}/${'v'.repeat(128)}`].map(extra => {
      const { document, reload } = reloadCharges([
        { number: 20, body: `<</Type/Font/Subtype/Type1/BaseFont 30 0 R/Extra[<</Name/Extra${extra}>>]>>` },
        { number: 30, body: '/Helvetica' },
        counting(22, MAX_FONT_CACHE_BYTES),
      ]);
      const counted = (): number => {
        const cache = new FontCache(document, undefined, 'least-recently-used');
        read(cache, 20);
        read(cache, 22);
        return reload(cache)[1];
      };
      const parsed = counted();
      inOperation(() => {
        document.objects.set(reference, document.objects.get(reference));
      });
      return [parsed, counted()];
    });
    expect(results).toStrictEqual([
      [5788, 5788],
      [6804, 6100],
    ]);
  });

  it('counts the names a kept font shared with an edit as its own once a later edit leaves no edit holding them', () => {
    const extra = `/${'k'.repeat(128)}/${'v'.repeat(128)}`;
    // What the cache counted for font 20, read from object 20 as the edits hold it, and for a direct font read from object 40 as the edits hold it, when font 22 dropped them after `edit`.
    const dropped = (edit: (objects: EditedObjects, cache: FontCache) => void): Array<number> => {
      const document = fontDocument(
        [
          { number: 20, body: `<</Type/Font/Subtype/Type1/BaseFont 30 0 R/Extra[<</Name/Extra${extra}>>]>>` },
          { number: 30, body: '/Helvetica' },
          { number: 40, body: `<</F<<${HELVETICA}/Extra[<</Name/Extra${extra}>>]>>>>` },
          counting(22, MAX_FONT_CACHE_BYTES),
        ],
        { maxObjectValues: 1_000_000 },
      );
      const { objects } = document;
      return inOperation(() => {
        objects.set(pdfReference(20, 0), objects.get(pdfReference(20, 0)));
        objects.set(pdfReference(40, 0), objects.get(pdfReference(40, 0)));
        const resources = objects.resolve(40, 0);
        const direct = resources.kind === 'dictionary' ? resources.entries.get(pdfName('F').bytes) : undefined;
        const cache = new FontCache(document, undefined, 'least-recently-used');
        const counts: Array<number> = [];
        cache.onDrop((_, bytes) => {
          counts.push(bytes);
        });
        read(cache, 20);
        cache.font(direct ?? { kind: 'null' }, 'direct:40');
        edit(objects, cache);
        read(cache, 22);
        return counts;
      });
    };
    expect([
      dropped(() => undefined),
      dropped(objects => objects.add({ kind: 'null' })),
      dropped(objects => {
        objects.set(pdfReference(20, 0), { kind: 'null' });
      }),
      dropped(objects => {
        objects.set(pdfReference(40, 0), { kind: 'null' });
      }),
      // The selection after the first edit asks about the arrays and keeps them all, so that the second edit, which ends the sharing, adds their bytes.
      dropped((objects, cache) => {
        objects.add({ kind: 'null' });
        read(cache, 20);
        objects.set(pdfReference(20, 0), { kind: 'null' });
      }),
    ]).toStrictEqual([
      [6100, 6100],
      [6100, 6100],
      // The edit copied every name and key, and the model alone holds the copies: the 128-byte key and value add 704 as in a parsed font, and the 5 other keys and the values Font, Type1 and Extra add 224 and their length each, the direct font's Helvetica value 233 more.
      [8638, 6100],
      [6100, 8871],
      [6100, 8638],
    ]);
  });

  it('keeps every font when a revised count takes the cache to MAX_FONT_CACHE_BYTES and drops the least recently selected other font when it takes it one byte past', () => {
    const extra = `/${'k'.repeat(128)}/${'v'.repeat(128)}`;
    // The keys of the fonts dropped when font 23 is selected again after an edit that ends the sharing of font 20's names: font 20 counts 6,100 while the edit holds them and 8,638 once none does, font 21 counts PADDED_BYTES, and font 23 the rest of the bound less the 2,538 the revision adds, plus `past`.
    const dropped = (past: number): Array<string> => {
      const document = fontDocument(
        [
          { number: 20, body: `<</Type/Font/Subtype/Type1/BaseFont 30 0 R/Extra[<</Name/Extra${extra}>>]>>` },
          { number: 30, body: '/Helvetica' },
          padded(21, 0),
          counting(23, MAX_FONT_CACHE_BYTES - 8638 - PADDED_BYTES + past),
        ],
        { maxObjectValues: 1_000_000 },
      );
      const { objects } = document;
      return inOperation(() => {
        objects.set(pdfReference(20, 0), objects.get(pdfReference(20, 0)));
        const cache = new FontCache(document, undefined, 'least-recently-used');
        const keys: Array<string> = [];
        cache.onDrop(model => {
          keys.push(model.key);
        });
        read(cache, 21);
        read(cache, 20);
        read(cache, 23);
        objects.set(pdfReference(20, 0), { kind: 'null' });
        read(cache, 23);
        return keys;
      });
    };
    expect([dropped(0), dropped(1)]).toStrictEqual([[], ['21.0']]);
  });

  it('adds each name a kept font shared with the edits of two objects once, as the edits stop holding them one after the other', () => {
    expect([
      countedAcrossTwoEdits(false, () => undefined),
      countedAcrossTwoEdits(true, () => undefined),
      countedAcrossTwoEdits(true, (objects, cache) => {
        objects.set(pdfReference(20, 0), { kind: 'null' });
        read(cache, 21);
      }),
      countedAcrossTwoEdits(true, (objects, cache) => {
        objects.set(pdfReference(20, 0), { kind: 'null' });
        read(cache, 21);
        objects.set(pdfReference(31, 0), { kind: 'null' });
        read(cache, 21);
      }),
    ]).toStrictEqual([
      [8130],
      [6578],
      // Selecting font 21 after the dictionary is replaced adds its 9 names and keys, the edit's copies, at 224 and their length each, 2,321, and keeps the descriptor's shared.
      [8899],
      // Selecting font 21 again after the descriptor is replaced too adds the descriptor's 7 names and keys, 2,003, and nothing of the dictionary's again.
      [10_902],
    ]);
  });

  it('counts a name value of 128 bytes, and a key of 128 bytes, as bytes of their own, and those of 127 bytes, which the document shares, as one value and an entry of their length', () => {
    // Bare Helvetica counts 4,891. An entry N whose value the document shares counts an entry, 112, the key's byte and a value, 72; a value of 128 bytes counts 224 and its length more. An entry of a shared key of 127 bytes counts 112, 127 and a value; a key of 128 bytes counts 224 and its length more.
    expect(
      [`/N/${'v'.repeat(127)}`, `/N/${'v'.repeat(128)}`, `/${'k'.repeat(127)} 0`, `/${'k'.repeat(128)} 0`].map(entry =>
        countedOf({ font: `<<${HELVETICA}${entry}>>` }),
      ),
    ).toStrictEqual([5076, 5428, 5202, 5555]);
  });

  it('counts a name first read once the document shares 4,096 names as bytes of its own, and one read as the 4,096th as shared', () => {
    const shared = countedAfterNames(undefined);
    // The document shares 7 names once loaded, and the array adds the font's names but Type, which it shares already, so that 4,082 more make Wq7z the 4,096th and 4,083 more leave it out.
    expect([countedAfterNames(4082) - shared, countedAfterNames(4083) - shared]).toStrictEqual([0, 228]);
  });
});

// Font dictionary entries that count each time `entries()` starts walking them.
class WalkedEntries extends PdfDictionaryEntries {
  walks = 0;

  override *entries(): IterableIterator<[Uint8Array<ArrayBuffer>, PdfDirectObject]> {
    this.walks += 1;
    yield* super.entries();
  }
}

// A direct Helvetica font with WinAnsiEncoding and widths for A and B, read by a cache of `retention`: the walks of its dictionary, the names and widths of the glyphs of AB, and its encoding summary.
const walkedRead = (retention: 'whole-call' | 'least-recently-used') => {
  const entries = new WalkedEntries([
    [pdfName('Type').bytes, pdfName('Font')],
    [pdfName('Subtype').bytes, pdfName('Type1')],
    [pdfName('BaseFont').bytes, pdfName('Helvetica')],
    [pdfName('Encoding').bytes, pdfName('WinAnsiEncoding')],
    [pdfName('FirstChar').bytes, pdfInteger(65)],
    [pdfName('LastChar').bytes, pdfInteger(66)],
    [pdfName('Widths').bytes, pdfArray([pdfInteger(500), pdfInteger(600)])],
  ]);
  const model = new FontCache(fontDocument(), undefined, retention).font({ kind: 'dictionary', entries }, 'direct font');
  const glyphs = glyphsOf(model, 'AB');
  return [entries.walks, pick(glyphs, 'glyphName'), pick(glyphs, 'width'), model.encoding];
};

// `count` dictionary entries.
const numberedEntries = (count: number): string => Array.from({ length: count }, (_, index) => `/n${String(index)} 0`).join('');

// What reading font 20 and then font 21, both `font`, charges when every object of the document is parsed already, for object 30 with `count` entries beside `own`.
const chargesOf = (font: string, own: string, count: number): ReadonlyArray<number> => {
  const document = fontDocument([
    { number: 20, body: font },
    { number: 21, body: font },
    { number: 30, body: `<<${own}${numberedEntries(count)}>>` },
  ]);
  return inOperation(() => {
    for (const number of [20, 21, 30]) {
      document.objects.deref(pdfReference(number, 0));
    }
    const cache = new FontCache(document, undefined, 'least-recently-used');
    return [20, 21].map(number => {
      const before = currentMeter().used;
      read(cache, number);
      return currentMeter().used - before;
    });
  });
};

// ISO 32000-1:2008, 7.3.9 and 7.3.10: an entry whose value is null, and a reference to an undefined object, are equivalent to an absent entry.
describe('entries that refer to null', () => {
  const CID_DESCRIPTOR = { number: 14, body: '<</Type/FontDescriptor/FontName/Test/Flags 4>>' };
  // What the model of `font`, with `entry` in place of the mark, says of its ToUnicode and Encoding, its warnings and the glyphs of `shown`.
  const readingOf = (font: string, entry: string, shown: Uint8Array) => {
    const model = fontOf(font.replace('@', entry), [{ number: 11, body: 'null' }, CID_DESCRIPTOR]);
    const string = shownBy(model, shown);
    return [model.toUnicode, model.encoding, warningsOf(model), string.kind === 'glyphs' ? string.glyphs.map(glyph => ({ ...glyph })) : string];
  };

  it.each([
    ['CIDToGIDMap', `<</Type/Font/Subtype/Type0/BaseFont/Test/Encoding/Identity-H/DescendantFonts[<<${MINIMAL_CID_FONT}@>>]>>`, codes(5)],
    ['ToUnicode', `<<${HELVETICA}@>>`, latin1Bytes('A')],
    ['Encoding', `<<${HELVETICA}@>>`, latin1Bytes('A')],
    ['Encoding', `<</Type/Font/Subtype/Type0/BaseFont/Test/DescendantFonts[<<${MINIMAL_CID_FONT}>>]@>>`, codes(5)],
    ['Differences', `<<${HELVETICA}/Encoding<</BaseEncoding/WinAnsiEncoding@>>>>`, latin1Bytes('A')],
  ] as const)('reads a %s entry that refers to null, or to no object, as an absent one', (key, font, shown) => {
    const absent = readingOf(font, '', shown);
    expect([readingOf(font, `/${key} 11 0 R`, shown), readingOf(font, `/${key} 99 0 R`, shown)]).toStrictEqual([absent, absent]);
    expect(readingOf(font, `/${key} 14 0 R`, shown)).not.toStrictEqual(absent);
  });

  it('reads a UseCMap entry that refers to null, or to no object, as an absent one, which leaves the usecmap operator in force', () => {
    const readings = ['', '/UseCMap 11 0 R', '/UseCMap 99 0 R', '/UseCMap 14 0 R'].map(entry => {
      const font = fontOf(`<</Type/Font/Subtype/Type0/BaseFont/Test/Encoding 12 0 R/DescendantFonts[<<${MINIMAL_CID_FONT}>>]>>`, [
        { number: 11, body: 'null' },
        { number: 12, body: streamBody(`/Type/CMap${entry}`, '/Identity-V usecmap 1 begincidchar <0041> 7 endcidchar') },
        CID_DESCRIPTOR,
      ]);
      const string = shownBy(font, codes(0x41, 0x42));
      return [font.writingMode, string.kind === 'glyphs' ? string.glyphs.map(({ cid }) => cid) : string.kind];
    });
    expect(readings).toStrictEqual([
      [1, [7, 0x42]],
      [1, [7, 0x42]],
      [1, [7, 0x42]],
      [0, 'undecodable'],
    ]);
  });
});

describe('dictionaries and arrays that several fonts name', () => {
  const CHAR_PROCS_FONT = '<</Type/Font/Subtype/Type3/FontBBox[0 0 750 750]/FontMatrix[0.001 0 0 0.001 0 0]/CharProcs 30 0 R>>';
  const TRUE_TYPE = '<</Type/Font/Subtype/TrueType/BaseFont/Test/FontDescriptor 30 0 R>>';
  const SHARED_CID_FONT = '<</Type/Font/Subtype/Type0/BaseFont/X/Encoding/Identity-H/DescendantFonts[30 0 R]>>';

  it.each([
    ['CharProcs', CHAR_PROCS_FONT, '', 0, 1],
    ['a TrueType descriptor', TRUE_TYPE, '/Flags 32', 1, 1],
    ['a descendant', SHARED_CID_FONT, '/Subtype/CIDFontType0/BaseFont/X', 2, 1],
    // The descendant is walked once to be counted and once to be copied without its W, whose width is charged as an entry of W is and not walked.
    ['a descendant with a direct W', SHARED_CID_FONT, '/Subtype/CIDFontType0/BaseFont/X/W[1[600]]', 3, 2],
  ])('walks the values of %s once for the operation, charging 128 bytes for each entry past the 256th', (_, font, own, ownEntries, walks) => {
    const [within, first, second] = [256 - ownEntries, 257 - ownEntries, 356 - ownEntries].map(count => chargesOf(font, own, count));
    const base = within?.[1];
    expect([within, first, second]).toStrictEqual([
      [base, base],
      [(base ?? 0) + 128 * walks, base],
      [(base ?? 0) + 12_800 * walks, base],
    ]);
  });

  // What the reads of fonts 20 and 21, which name object 30 as their CharProcs, charge after object `edited` takes `count` keys the file does not hold.
  const editedCharges = (edited: number, count: number): ReadonlyArray<number> => {
    const document = fontDocument([
      { number: 20, body: CHAR_PROCS_FONT },
      { number: 21, body: CHAR_PROCS_FONT },
      { number: 30, body: '<<>>' },
    ]);
    const { objects } = document;
    return inOperation(() => {
      for (const number of [20, 21, 30]) {
        objects.deref(pdfReference(number, 0));
      }
      const value = objects.resolve(edited, 0);
      const kept = value.kind === 'dictionary' ? [...value.entries.entries()] : [];
      const added = Array.from({ length: count }, (_, index) => [latin1Bytes(`added${String(index)}`), pdfInteger(0)] as const);
      objects.set(pdfReference(edited, 0), pdfDictionary(new PdfDictionaryEntries([...kept, ...added])));
      const cache = new FontCache(document, undefined, 'least-recently-used');
      return [20, 21].map(number => {
        const before = currentMeter().used;
        read(cache, number);
        return currentMeter().used - before;
      });
    });
  };

  it('charges each load one byte for each key past the 256th that only an edit holds in a dictionary other fonts can name, and nothing for those of its own', () => {
    expect([[256, 257, 356].map(count => editedCharges(30, count)), [0, 356].map(count => editedCharges(20, count))]).toStrictEqual([
      [
        [0, 0],
        [128 + 1, 1],
        [12_800 + 100, 100],
      ],
      [
        [0, 0],
        [0, 0],
      ],
    ]);
  });

  it('reads no item of a FontMatrix that does not hold six values or of a FontBBox that does not hold four', () => {
    const references = Array.from({ length: 7 }, (_, index) => `${String(40 + index)} 0 R`).join(' ');
    const numbers = Array.from({ length: 7 }, (_, index) => ({ number: 40 + index, body: '5' }));
    const loadedWith = (font: string) => {
      const document = fontDocument([{ number: 20, body: font }, ...numbers]);
      return inOperation(() => {
        document.objects.deref(pdfReference(20, 0));
        const before = currentMeter().used;
        const { glyphMatrix, type3: parts, verticalExtent } = read(new FontCache(document, undefined, 'whole-call'), 20);
        return [currentMeter().used - before, glyphMatrix, parts?.fontBBox, verticalExtent.estimated];
      });
    };
    expect([
      loadedWith(`<</Type/Font/Subtype/Type3/FontBBox[0 0 750 750]/FontMatrix[${references}]>>`),
      loadedWith(`<</Type/Font/Subtype/Type3/FontBBox[${references}]/FontMatrix[0.002 0 0 0.002 0 0]>>`),
    ]).toStrictEqual([
      [0, [0.001, 0, 0, 0.001, 0, 0], [0, 0, 750, 750], false],
      [0, [0.002, 0, 0, 0.002, 0, 0], undefined, true],
    ]);
  });
});

describe('the font dictionaries a cache sizes', () => {
  it('walks a font dictionary to count it in a least-recently-used cache and not in a whole-call cache, which give the same reads', () => {
    const reads = [['A', 'B'], [0.5, 0.6], { kind: 'named', name: 'WinAnsiEncoding', bytes: latin1Bytes('WinAnsiEncoding') }];
    expect([walkedRead('whole-call'), walkedRead('least-recently-used')]).toStrictEqual([
      [0, ...reads],
      [1, ...reads],
    ]);
  });

  it('walks an extra dictionary in a direct composite font only when it counts the font and builds its form', () => {
    const document = uncached([{ number: 31, body: type0Font('/Identity-H', `${MINIMAL_CID_FONT}/W[1[600]]`) }]);
    const parsed = parsedValue(document, 31);
    if (parsed.kind !== 'dictionary') {
      throw new Error('font 31 is not a dictionary');
    }
    const readWith = (retention: 'whole-call' | 'least-recently-used') => {
      const extra = new WalkedEntries([[pdfName('Entry').bytes, pdfInteger(5)]]);
      const entries = new PdfDictionaryEntries([...parsed.entries.entries(), [pdfName('Extra').bytes, pdfDictionary(extra)]]);
      const model = new FontCache(document, undefined, retention).font(pdfDictionary(entries), 'direct font');
      return [extra.walks, widthOf(model)];
    };
    expect([readWith('whole-call'), readWith('least-recently-used')]).toStrictEqual([
      [0, 0.6],
      [2, 0.6],
    ]);
  });

  it('counts the form of a copied direct font in the eviction bound and charges it on reload', () => {
    const font = type0Font('/Identity-V', MINIMAL_CID_FONT + '/W[1[600]]');
    // In addition to the 5,785 bytes of the composite model, the direct font has a 207-byte canonical form.
    const counted = 5992;
    const readWithPad = (pad: number) => {
      const document = uncached([{ number: 20, body: font }, counting(22, pad)]);
      const value = parsedValue(document, 20);
      const cache = new FontCache(document, undefined, 'least-recently-used');
      const key = 'direct font';
      const first = cache.font(value, key);
      read(cache, 22);
      return inOperation(() => {
        const before = currentMeter().used;
        const model = cache.font(value, key);
        return [model === first, currentMeter().used - before];
      });
    };
    expect([readWithPad(MAX_FONT_CACHE_BYTES - counted), readWithPad(MAX_FONT_CACHE_BYTES - counted + 1)]).toStrictEqual([
      [true, 0],
      [false, counted],
    ]);
  });
});

// A Type 3 font, object 25, whose glyph a has its procedure in object 12, read when a is first shown.
const LATE_PROCEDURE: ReadonlyArray<TestObject> = [{ number: 25, body: type3Font('') }, ...PROCEDURES];

// Reads font 21 under a key whose record, with font 22's, leaves the records 100 bytes short of their bound; drops 21 with 22 and 22 with font 20; then, after an edit of `edited`, reads font 20 again, and then font 21: what reading 21 charges beyond its load, its count while its record is kept, and whether it keeps its identity, which the edit takes from it.
const staleNearBound = (edited: number): [number, boolean] => {
  const document = uncached([padded(20, 0), padded(21, 10), counting(22, MAX_FONT_CACHE_BYTES), { number: 30, body: '1' }]);
  const load = charged(() => read(new FontCache(document, undefined, 'least-recently-used'), 21));
  const cache = new FontCache(document, undefined, 'least-recently-used');
  const key = longKey(21, RECORD_LIMIT - 100 - 2 * RECORD_BYTES - 4);
  const first = readAs(cache, 21, key);
  read(cache, 22);
  read(cache, 20);
  document.objects.set(
    pdfReference(edited, 0),
    inOperation(() => document.objects.get(pdfReference(edited, 0))),
  );
  read(cache, 20);
  let again: FontModel | undefined;
  const charge = charged(() => (again = readAs(cache, 21, key))) - load;
  return [charge, again?.identity === first.identity];
};

// Programs whose glyph 1 is a box of 500 by 700 units mapped from A, and a box of 100 by 200 units beside glyph 2 mapped from A.
const FIRST_PROGRAM = syntheticTrueType({ name: 'P', glyphs: [{ advance: 1000 }, { advance: 1000, box: [0, 0, 500, 700] }], characters: [[0x41, 1]] });
const SECOND_PROGRAM = syntheticTrueType({
  name: 'P',
  glyphs: [{ advance: 1000 }, { advance: 1000, box: [0, 0, 100, 200] }, { advance: 1000, box: [0, 0, 300, 300] }],
  characters: [[0x41, 2]],
});

// The box of glyph 1 of `model`'s embedded program and the glyph its cmap maps A to.
const tables = (model: FontModel) =>
  inOperation(() => {
    const bounds = model.embeddedGlyphBounds();
    const cmap = model.embeddedCmap();
    return [bounds?.kind === 'bounds' ? bounds.bounds.bounds(1) : bounds?.kind, cmap?.kind === 'cmap' ? cmap.cmap.glyph(0x41) : cmap?.kind];
  });

// Font 10, a simple TrueType font or a Type 0 font with a CIDFontType2 descendant, whose descriptor, 12, embeds program 13: read, dropped before any edit and read again with the same identity; the model read first decodes the program, then the model read again; program 13 is set to the second program in place; then font 10 is read: the box of glyph 1 and the glyph A maps to, and the same from a cache that reads the edited document afresh.
const programEditedAfterReread = (subtype: 'TrueType' | 'Type0') => {
  const font =
    subtype === 'TrueType'
      ? '<</Type/Font/Subtype/TrueType/BaseFont/P/FontDescriptor 12 0 R/FirstChar 65/LastChar 65/Widths[500]>>'
      : type0Font(
          '/Identity-H',
          '/Type/Font/Subtype/CIDFontType2/BaseFont/P/CIDSystemInfo<</Registry(Adobe)/Ordering(Identity)/Supplement 0>>/FontDescriptor 12 0 R',
        );
  const document = uncached([
    { number: 10, body: font },
    { number: 12, body: '<</Type/FontDescriptor/FontName/P/Flags 32/FontFile2 13 0 R>>' },
    { ...fontFile2(FIRST_PROGRAM), number: 13 },
    { ...fontFile2(SECOND_PROGRAM), number: 14 },
    counting(22, MAX_FONT_CACHE_BYTES),
  ]);
  const read10 = (cache: FontCache): FontModel => read(cache, 10);
  const cache = new FontCache(document, undefined, 'least-recently-used');
  const older = read10(cache);
  read(cache, 22);
  const newer = read10(cache);
  tables(older);
  tables(newer);
  document.objects.set(
    pdfReference(13, 0),
    inOperation(() => document.objects.get(pdfReference(14, 0))),
  );
  return [newer.identity === older.identity, tables(read10(cache)), tables(read10(new FontCache(document, undefined, 'least-recently-used')))];
};

// A CIDFontType2 dictionary's entries with a descriptor written in it that embeds `program`, and a W array written in it whose item 15 gives CID 1 its width.
const directCidFont = (program: number): string =>
  `/Type/Font/Subtype/CIDFontType2/BaseFont/P/CIDSystemInfo<</Registry(Adobe)/Ordering(Identity)/Supplement 0>>/FontDescriptor<</Type/FontDescriptor/FontName/P/Flags 32/FontFile2 ${String(program)} 0 R>>/W[1 15 0 R]`;

// Font 10, a Type 0 font whose CIDFontType2 descendant is written in it or is object 11, with the descriptor and W array of `directCidFont`, the descriptor embedding program 13 and item 15 giving CID 1 a width of 500: read, dropped before any edit and read again with the same identity, both models reading the program's tables; then `edit` sets one object: program 13 to the second program, the object holding the descriptor to one whose descriptor embeds program 14, which holds the second program, or item 15 to a width of 700; then font 10 is read: whether the model read again kept the identity, and the box of glyph 1, the glyph A maps to and the width of CID 1, each also from a cache that reads the edited document afresh.
const directDictionariesEdited = (descendant: 'direct' | 'indirect', edit: 'program' | 'descriptor' | 'width') => {
  const font = (program: number): string =>
    descendant === 'direct'
      ? `<</Type/Font/Subtype/Type0/BaseFont/P/Encoding/Identity-H/DescendantFonts[<<${directCidFont(program)}>>]>>`
      : '<</Type/Font/Subtype/Type0/BaseFont/P/Encoding/Identity-H/DescendantFonts[11 0 R]>>';
  const document = uncached([
    { number: 10, body: font(13) },
    { number: 11, body: `<<${directCidFont(13)}>>` },
    { number: 15, body: '[500]' },
    { number: 16, body: font(14) },
    { number: 17, body: `<<${directCidFont(14)}>>` },
    { number: 18, body: '[700]' },
    { ...fontFile2(FIRST_PROGRAM), number: 13 },
    { ...fontFile2(SECOND_PROGRAM), number: 14 },
    counting(22, MAX_FONT_CACHE_BYTES),
  ]);
  const read10 = (cache: FontCache): FontModel => read(cache, 10);
  const seen = (model: FontModel) => [...tables(model), widthOf(model)];
  const cache = new FontCache(document, undefined, 'least-recently-used');
  const older = read10(cache);
  read(cache, 22);
  const newer = read10(cache);
  tables(older);
  tables(newer);
  const [target, from] = ({ program: [13, 14], descriptor: descendant === 'direct' ? [10, 16] : [11, 17], width: [15, 18] } as const)[edit];
  document.objects.set(
    pdfReference(target, 0),
    inOperation(() => document.objects.get(pdfReference(from, 0))),
  );
  return [newer.identity === older.identity, seen(read10(cache)), seen(read10(new FontCache(document, undefined, 'least-recently-used')))];
};

// Font 10, a simple TrueType font whose descriptor, written in it, embeds program 13: read and its program's tables read, then dropped with font 21, read under a key whose record alone passes the bound, so that the cache forgets font 10's record; read again in the call, still unedited, taking the tables the first model read; then program 13 is set to the second program and font 10 read again: the generation and tables of each of the two later reads.
const programEditedAfterForgotten = () => {
  const document = uncached([
    {
      number: 10,
      body: '<</Type/Font/Subtype/TrueType/BaseFont/P/FontDescriptor<</Type/FontDescriptor/FontName/P/Flags 32/FontFile2 13 0 R>>/FirstChar 65/LastChar 65/Widths[500]>>',
    },
    { ...fontFile2(FIRST_PROGRAM), number: 13 },
    { ...fontFile2(SECOND_PROGRAM), number: 14 },
    padded(21, 0),
    counting(22, MAX_FONT_CACHE_BYTES),
  ]);
  const cache = new FontCache(document, undefined, 'least-recently-used');
  tables(read(cache, 10));
  readAs(cache, 21, longKey(21, RECORD_LIMIT));
  read(cache, 22);
  const again = read(cache, 10);
  const before = tables(again);
  document.objects.set(
    pdfReference(13, 0),
    inOperation(() => document.objects.get(pdfReference(14, 0))),
  );
  const edited = read(cache, 10);
  return [again.identitySerial, before, edited.identitySerial, tables(edited)];
};

describe('the objects a font reads after its load', () => {
  it('reads a font dropped before the first edit again after an edit of its program, of the object holding its direct descriptor or of an item of its direct W array', () => {
    const program = [[0, 0, 0.1, 0.2], 2, 0.5];
    const width = [[0, 0, 0.5, 0.7], 1, 0.7];
    expect(
      (['direct', 'indirect'] as const).flatMap(descendant =>
        (['program', 'descriptor', 'width'] as const).map(edit => directDictionariesEdited(descendant, edit)),
      ),
    ).toStrictEqual([
      [true, program, program],
      [true, program, program],
      [true, width, width],
      [true, program, program],
      [true, program, program],
      [true, width, width],
    ]);
  });

  it('records the Filter of the program a later model of its identity decoded in the ReadSet a dropped model shares with it, and in the set of a dropped model whose record was forgotten when it takes the tables a later model of its serial decoded', () => {
    // Program 13 names its Filter through object 60, which only decoding the program reads; font 21's key alone passes the bound on records, so dropping it forgets font 10's record.
    const document = uncached([
      { number: 10, body: '<</Type/Font/Subtype/TrueType/BaseFont/P/FontDescriptor 12 0 R/FirstChar 65/LastChar 65/Widths[500]>>' },
      { number: 12, body: '<</Type/FontDescriptor/FontName/P/Flags 32/FontFile2 13 0 R>>' },
      { number: 13, body: fontFile2(FIRST_PROGRAM).body.replace('/Filter/ASCIIHexDecode', '/Filter 60 0 R') },
      { number: 60, body: '/ASCIIHexDecode' },
      padded(21, 0),
      counting(22, MAX_FONT_CACHE_BYTES),
    ]);
    // Font 10 is read, dropped with font 21 under `forgetting`, and read again, which decodes its program; then the first model takes the tables.
    const readTwice = (forgetting: boolean) => {
      const cache = new FontCache(document, undefined, 'least-recently-used');
      const older = read(cache, 10);
      if (forgetting) {
        readAs(cache, 21, longKey(21, RECORD_LIMIT));
      }
      read(cache, 22);
      const newer = read(cache, 10);
      const newerTables = tables(newer);
      const before = older.reads?.has(60);
      const olderTables = tables(older);
      return [newer.identity === older.identity, newer.reads === older.reads, newerTables, olderTables, before, older.reads?.has(60)];
    };
    expect([readTwice(false), readTwice(true)]).toStrictEqual([
      [true, true, [[0, 0, 0.5, 0.7], 1], [[0, 0, 0.5, 0.7], 1], true, true],
      [false, false, [[0, 0, 0.5, 0.7], 1], [[0, 0, 0.5, 0.7], 1], false, true],
    ]);
  });

  it('reads a font whose record was forgotten again after an edit of the program the tables it took were decoded from', () => {
    expect(programEditedAfterForgotten()).toStrictEqual([0, [[0, 0, 0.5, 0.7], 1], 1, [[0, 0, 0.1, 0.2], 2]]);
  });

  it('reads a font dropped before the first edit again after an edit of the program a model of its identity decoded', () => {
    const edited = [[0, 0, 0.1, 0.2], 2];
    expect([programEditedAfterReread('TrueType'), programEditedAfterReread('Type0')]).toStrictEqual([
      [true, edited, edited],
      [true, edited, edited],
    ]);
  });

  it('reads a Type 3 font dropped before the first edit again after an edit of a glyph procedure its model read again had read', () => {
    const document = uncached([...LATE_PROCEDURE, counting(22, MAX_FONT_CACHE_BYTES)]);
    const cache = new FontCache(document, undefined, 'least-recently-used');
    const older = read(cache, 25);
    read(cache, 22);
    const newer = read(cache, 25);
    const before = glyphsOf(newer, 'a')[0]?.type3Box;
    document.objects.set(pdfReference(12, 0), {
      kind: 'stream',
      dictionary: new PdfDictionaryEntries(),
      data: latin1Bytes('500 0 0 0 250 250 d1 0 0 250 250 re f'),
    });
    const after = read(cache, 25);
    expect([newer.identity === older.identity, after === newer, before, glyphsOf(after, 'a')[0]?.type3Box]).toStrictEqual([
      true,
      false,
      [0, 0, 750, 750],
      [0, 0, 250, 250],
    ]);
  });

  it('reads a kept font whose objects an edit changed again without making a record of it, so that records near their bound forget nothing', () => {
    expect([staleNearBound(20), staleNearBound(30)]).toStrictEqual([
      [PADDED_BYTES + 10 * ITEM_BYTES, false],
      [PADDED_BYTES + 10 * ITEM_BYTES, false],
    ]);
  });

  it('records no object number past the largest one an object can have, so that an edit of the object its low bits name reads nothing again', () => {
    // 4,294,967,326 is 2^32 + 30.
    const document = uncached([
      { number: 20, body: '<</Type/Font/Subtype/TrueType/BaseFont/Test/FontDescriptor 4294967326 0 R>>' },
      { number: 30, body: '1' },
    ]);
    const cache = new FontCache(document, undefined, 'least-recently-used');
    const first = read(cache, 20);
    document.objects.set(pdfReference(30, 0), pdfInteger(2));
    expect(read(cache, 20) === first).toBe(true);
  });

  it('records only its own reads for a font first loaded after the cache forgot a record and an edit was made, so that it is not read again, nor charged its count, after an edit of an object it did not read', () => {
    // Font 21's key alone passes the bound on records, so dropping it forgets its record; nothing reads objects 31 and 32.
    const document = uncached([padded(20, 0), padded(21, 0), counting(22, MAX_FONT_CACHE_BYTES), { number: 31, body: '1' }, { number: 32, body: '1' }]);
    const cache = new FontCache(document, undefined, 'least-recently-used');
    readAs(cache, 21, longKey(21, RECORD_LIMIT));
    read(cache, 22);
    document.objects.set(pdfReference(31, 0), pdfInteger(2));
    const first = read(cache, 20);
    document.objects.set(pdfReference(32, 0), pdfInteger(2));
    let again: FontModel | undefined;
    const charge = charged(() => (again = read(cache, 20)));
    // The read charges only the edit log entry of object 32.
    expect([first.identitySerial, first.reads?.has(32), again === first, charge]).toStrictEqual([1, false, true, 1]);
  });
});

// The body of a Helvetica font whose Widths gives A `width` units and whose FontDescriptor is object `descriptor`.
const directFontBody = (width: number, descriptor: number): string =>
  `<</Type/Font/Subtype/Type1/BaseFont/Helvetica/FirstChar 65/LastChar 65/Widths[${String(width)}]/FontDescriptor ${String(descriptor)} 0 R>>`;

// The direct font dictionaries the test selects, written as objects 40 to 42 and parsed again at each read, so that their names are the arrays the document shares, as those of a font written in a resource dictionary are.
const DIRECT_FONTS: ReadonlyArray<TestObject> = [
  { number: 40, body: directFontBody(500, 12) },
  { number: 41, body: directFontBody(800, 12) },
  { number: 42, body: directFontBody(800, 13) },
];

// A fresh parse of one of DIRECT_FONTS in `document`, which keeps no parsed object.
const directFont = (document: ReturnType<typeof uncached>, width: number, descriptor = 12): PdfDirectObject => {
  const number = width === 500 ? 40 : descriptor === 12 ? 41 : 42;
  const value = inOperation(() => document.objects.deref(pdfReference(number, 0)));
  if (value?.kind !== 'dictionary') {
    throw new Error('expected a font dictionary');
  }
  return value;
};

describe('direct fonts', () => {
  it('reads a direct font again, charged its count, when an edit was made in the call and the value it is selected with differs from the one it was read from, references compared by number, keeps it for an equal value, and gives it a new identity when its record is read after such an edit', () => {
    const descriptor = '<</Type/FontDescriptor/FontName/Test/Flags 32/MissingWidth 250>>';
    const document = uncached([
      { number: 12, body: descriptor },
      { number: 13, body: descriptor },
      { number: 31, body: '1' },
      counting(22, MAX_FONT_CACHE_BYTES),
      ...DIRECT_FONTS,
    ]);
    const key = 'direct:5.0:4631';
    const cache = new FontCache(document, undefined, 'least-recently-used');
    const first = cache.font(directFont(document, 500), key);
    // What loading the font as it is selected after the edit charges, read under another key.
    const other = directFont(document, 800);
    const load = charged(() => cache.font(other, 'direct:5.0:4632'));
    // With no edit in the call, a selection with another value returns the kept model.
    const beforeEdit = cache.font(directFont(document, 800), key);
    document.objects.set(pdfReference(31, 0), pdfInteger(2));
    let equal: FontModel | undefined;
    const equalValue = directFont(document, 500);
    // The equal value charges only the edit log entry of object 31.
    const equalCharge = charged(() => (equal = cache.font(equalValue, key)));
    let changed: FontModel | undefined;
    const changedValue = directFont(document, 800);
    const changedCharge = charged(() => (changed = cache.font(changedValue, key)));
    const otherDescriptor = cache.font(directFont(document, 800, 13), key);
    // Font 22 drops it, and its record, kept with no edit since, gives no identity to a value it keeps nothing of.
    read(cache, 22);
    const afterDrop = cache.font(directFont(document, 500), key);
    // The count of the font as read first, from the same dictionary written as object 20.
    const count = countedOf({
      font: '<</Type/Font/Subtype/Type1/BaseFont/Helvetica/FirstChar 65/LastChar 65/Widths[500]/FontDescriptor 12 0 R>>',
      objects: [{ number: 12, body: descriptor }],
    });
    expect([
      beforeEdit === first,
      equal === first,
      equalCharge,
      changed === first,
      changedCharge - load === count,
      changed === undefined ? undefined : glyphsOf(changed, 'A')[0]?.width,
      otherDescriptor === changed,
      afterDrop.identity === otherDescriptor.identity,
    ]).toStrictEqual([true, true, 1, false, true, 0.8, false, false]);
  });

  it('reads a direct font again after an edit when its Encoding Differences code changes from the integer 65 to the real 65.0, which names no code', () => {
    // A font takes a Differences code only from an integer, so 65.0 names no code and A keeps its standard name; the values compare equal by number but not by kind.
    const document = uncached([
      { number: 31, body: '1' },
      { number: 40, body: '<</Type/Font/Subtype/Type1/BaseFont/Helvetica/Encoding<</Differences[65/B]>>>>' },
      { number: 41, body: '<</Type/Font/Subtype/Type1/BaseFont/Helvetica/Encoding<</Differences[65.0/B]>>>>' },
    ]);
    const cache = new FontCache(document, undefined, 'least-recently-used');
    const key = 'direct:5.0:1';
    const first = cache.font(parsedValue(document, 40), key);
    document.objects.set(pdfReference(31, 0), pdfInteger(2));
    const again = cache.font(parsedValue(document, 41), key);
    const fresh = new FontCache(document, undefined, 'least-recently-used').font(parsedValue(document, 41), key);
    expect([again === first, [first, again, fresh].map(font => glyphsOf(font, 'A')[0]?.glyphName), cache.compared.comparisons]).toStrictEqual([
      false,
      ['B', 'A', 'A'],
      1,
    ]);
  });
});

// A direct Helvetica font whose dictionary also holds an array of `items` zeros: comparing it with an equal value takes 45 steps beside one for each item.
const paddedDirectFont = (items: number): PdfDirectObject =>
  pdfDictionary(
    new PdfDictionaryEntries([
      [latin1Bytes('Type'), pdfName('Font')],
      [latin1Bytes('Subtype'), pdfName('Type1')],
      [latin1Bytes('BaseFont'), pdfName('Helvetica')],
      [latin1Bytes('Pad'), pdfArray(Array.from({ length: items }, () => pdfInteger(0)))],
    ]),
  );

// After an edit, `selections` selections of a direct font, each with a new value equal to the one it was read from: the selections that read it again, the comparisons the cache made, the steps they took and the processed bytes the selections charged.
const equalSelections = (items: number, selections: number): [number, number, number, number] => {
  const document = uncached([{ number: 31, body: '1' }]);
  const cache = new FontCache(document, undefined, 'least-recently-used');
  const key = 'direct:5.0:4631';
  let model = cache.font(paddedDirectFont(items), key);
  document.objects.set(pdfReference(31, 0), pdfInteger(2));
  let reads = 0;
  let charge = 0;
  for (let selection = 0; selection < selections; selection++) {
    const value = paddedDirectFont(items);
    let next = model;
    charge += charged(() => (next = cache.font(value, key)));
    if (next !== model) {
      reads++;
    }
    model = next;
  }
  return [reads, cache.compared.comparisons, cache.compared.steps, charge];
};

// Whether a direct font of 4,052 items, read and then selected after an edit with an equal value, is kept by a selection whose operation has `room` processed bytes, or the reason the selection is refused.
const keptWithRoom = (room: number): boolean | string => {
  const document = uncached([{ number: 31, body: '1' }]);
  const key = 'direct:5.0:4631';
  const budgets = operationBudgets({ maxProcessedBytes: Number.MAX_SAFE_INTEGER, maxImageBytes: Number.MAX_SAFE_INTEGER });
  return withBudgets(budgets, () => {
    const cache = new FontCacheOutsideOperation(document, undefined, 'least-recently-used');
    const first = cache.font(paddedDirectFont(4052), key);
    document.objects.set(pdfReference(31, 0), pdfInteger(2));
    const equal = paddedDirectFont(4052);
    const limited = operationBudgets({ maxProcessedBytes: room, maxImageBytes: Number.MAX_SAFE_INTEGER });
    try {
      return withBudgets(limited, () => cache.font(equal, key)) === first;
    } catch (error: unknown) {
      return error instanceof ResourceLimitError ? error.reason : String(error);
    }
  });
};

describe('the program a font embeds', () => {
  const trueType = '<</Type/Font/Subtype/TrueType/BaseFont/Test/FontDescriptor 12 0 R>>';
  const cidSystemInfo = '/CIDSystemInfo<</Registry(Adobe)/Ordering(Identity)/Supplement 0>>';
  it.each([
    { kind: 'TrueType', entry: 'FontFile', font: trueType },
    { kind: 'TrueType', entry: 'FontFile2', font: trueType },
    { kind: 'TrueType', entry: 'FontFile3', font: trueType },
    {
      kind: 'Type 0 with a CIDFontType2 descendant',
      entry: 'FontFile2',
      font: type0Font('/Identity-H', `/Type/Font/Subtype/CIDFontType2/BaseFont/Test${cidSystemInfo}/FontDescriptor 12 0 R`),
    },
    {
      kind: 'Type 0 with a CIDFontType0 descendant',
      entry: 'FontFile3',
      font: type0Font('/Identity-H', `/Type/Font/Subtype/CIDFontType0/BaseFont/Test${cidSystemInfo}/FontDescriptor 12 0 R`),
    },
  ])('reads a kept $kind font again after an edit of the $entry stream its descriptor names, which its load neither read nor decoded', ({ entry, font }) => {
    // Font 20's descriptor, the descendant's for a Type 0 font, names stream 13 as its program, which no read of the font decodes here; nothing reads object 31.
    const document = uncached([
      { number: 20, body: font },
      { number: 12, body: `<</Type/FontDescriptor/FontName/Test/Flags 32/${entry} 13 0 R>>` },
      { number: 13, body: streamBody('', 'not a program') },
      { number: 31, body: '1' },
    ]);
    const cache = new FontCache(document, undefined, 'least-recently-used');
    const first = read(cache, 20);
    document.objects.set(pdfReference(31, 0), pdfInteger(2));
    const afterOther = read(cache, 20);
    document.objects.set(pdfReference(13, 0), pdfInteger(2));
    const afterProgram = read(cache, 20);
    expect([afterOther === first, afterProgram === first]).toStrictEqual([true, false]);
  });
});

describe('comparing direct font values', () => {
  it('compares a replacement direct font once, remembers each equal value without holding it, and holds only the value it was read from until the font is dropped', () => {
    const body = `<</Type/Font/Subtype/Type1/BaseFont/Helvetica/Pad[${'0 '.repeat(4051)}]>>`;
    const holder = pdfReference(31, 0);
    const document = uncached([
      { number: 20, body: type0Font('/Test-H', CID_FONT_TYPE2) },
      counting(22, MAX_FONT_CACHE_BYTES),
      { number: 31, body },
      { number: 32, body },
    ]);
    const direct = (): PdfDirectObject => {
      const value = inOperation(() => document.objects.deref(holder));
      if (value?.kind !== 'dictionary') {
        throw new Error('expected a direct font dictionary');
      }
      return value;
    };
    const cache = new FontCache(
      document,
      {
        cmap: () => {
          document.objects.set(holder, document.objects.get(pdfReference(32, 0)));
          return undefined;
        },
      },
      'least-recently-used',
    );
    const key = 'direct:5.0:4631';
    const original = direct();
    const first = cache.font(original, key);
    read(cache, 20);
    const equal = direct();
    const selections = Array.from({ length: 50 }, () => cache.font(equal, key) === first);
    expect([selections, cache.compared]).toStrictEqual([Array.from({ length: 50 }, () => true), { comparisons: 1, steps: 4096 }]);

    const latest = paddedDirectFont(4051);
    expect(cache.font(latest, key)).toBe(first);
    const retained = (values: ReadonlyArray<PdfDirectObject>): Array<boolean> => {
      const keeping: unknown = Object.getOwnPropertyDescriptor(cache, 'keeping')?.value;
      const fonts: unknown = typeof keeping === 'object' && keeping !== null ? Object.getOwnPropertyDescriptor(keeping, 'fonts')?.value : undefined;
      if (typeof fonts !== 'object' || fonts === null || Object.getPrototypeOf(fonts) !== Map.prototype) {
        throw new Error('expected the kept fonts');
      }
      const entry: unknown = Map.prototype.get.call(fonts, key);
      const fields: ReadonlyArray<unknown> = typeof entry === 'object' && entry !== null ? Object.values(entry) : [];
      // The entry's own fields and the fields of the objects it holds directly, such as what it keeps of the value it was read from.
      const held = new Set<unknown>([
        ...fields,
        ...fields.flatMap((field): ReadonlyArray<unknown> => (typeof field === 'object' && field !== null ? Object.values(field) : [])),
      ]);
      return values.map(value => held.has(value));
    };
    const values = [original, equal, latest];
    expect(retained(values)).toStrictEqual([true, false, false]);
    expect(cache.font(equal, key)).toBe(first);
    expect([retained(values), cache.compared]).toStrictEqual([[true, false, false], { comparisons: 2, steps: 2 * 4096 }]);
    expect(cache.font(latest, key)).toBe(first);
    expect(cache.compared).toStrictEqual({ comparisons: 2, steps: 2 * 4096 });
    read(cache, 22);
    expect(retained(values)).toStrictEqual([false, false, false]);
  });

  it('compares each of two equal values selected in turn after an edit once, however often the selections alternate', () => {
    const document = uncached([{ number: 31, body: '1' }]);
    const cache = new FontCache(document, undefined, 'least-recently-used');
    const key = 'direct:5.0:4631';
    const first = cache.font(paddedDirectFont(4051), key);
    document.objects.set(pdfReference(31, 0), pdfInteger(2));
    const [even, odd] = [paddedDirectFont(4051), paddedDirectFont(4051)];
    const selections = Array.from({ length: 100 }, (_, selection) => cache.font(selection % 2 === 0 ? even : odd, key) === first);
    expect([selections.every(Boolean), cache.compared]).toStrictEqual([true, { comparisons: 2, steps: 2 * 4096 }]);
  });

  it('compares each value in full, free for MAX_COMPARED_FONT_STEPS steps and charged a processed byte for each step past them, keeping the font for an equal value at the bound and one step past it', () => {
    // 4,051 items take 4,096 steps and 4,052 items 4,097; the first selection also charges the entry of the edit log it reads.
    expect(MAX_COMPARED_FONT_STEPS).toBe(4096);
    expect([equalSelections(4051, 50), equalSelections(4052, 50)]).toStrictEqual([
      [0, 50, 50 * 4096, 1],
      [0, 50, 50 * 4097, 1 + 50],
    ]);
  });

  it('refuses a comparison whose steps past MAX_COMPARED_FONT_STEPS pass the room of the operation, which the edit log entry and the step past the bound fill', () => {
    expect([keptWithRoom(2), keptWithRoom(1)]).toStrictEqual([true, 'max-processed-bytes']);
  });

  it('keeps a direct font selected again after an edit with the very value it was read from without comparing it, even when a comparison would pass MAX_COMPARED_FONT_STEPS', () => {
    // 4,052 items take a comparison one step past the bound, which would be charged.
    const document = uncached([{ number: 31, body: '1' }]);
    const cache = new FontCache(document, undefined, 'least-recently-used');
    const key = 'direct:5.0:4631';
    const value = paddedDirectFont(4052);
    const first = cache.font(value, key);
    document.objects.set(pdfReference(31, 0), pdfInteger(2));
    expect([cache.font(value, key) === first, cache.compared]).toStrictEqual([true, { comparisons: 0, steps: 0 }]);
  });

  it('compares no value for a font selected by reference after an edit of an object it did not read', () => {
    const document = uncached([padded(20, 0), { number: 31, body: '1' }]);
    const cache = new FontCache(document, undefined, 'least-recently-used');
    const first = read(cache, 20);
    document.objects.set(pdfReference(31, 0), pdfInteger(2));
    expect([read(cache, 20) === first, cache.compared]).toStrictEqual([true, { comparisons: 0, steps: 0 }]);
  });
});

// A Type 0 font whose descendant, written in its DescendantFonts, gives CID 1 a width of 500 and CID 2 a width of `width` in a W array written in it, which a model keeps a copy of without W.
const metricFreeCopied = (width: number): string =>
  `<</Type/Font/Subtype/Type0/BaseFont/Test/Encoding/Identity-H/DescendantFonts[<<${MINIMAL_CID_FONT}/W[1[500]2[${String(width)}]]>>]>>`;

// The direct value a fresh parse of object `number` gives, in a document that keeps no parsed object.
const parsedValue = (document: ReturnType<typeof uncached>, number: number): PdfDirectObject => {
  const value = inOperation(() => document.objects.deref(pdfReference(number, 0)));
  if (value === undefined || value.kind === 'stream') {
    throw new Error(`object ${String(number)} is not a direct value`);
  }
  return value;
};

// A font descriptor, object 12, with no program.
const COUNTED_DESCRIPTOR: TestObject = { number: 12, body: '<</Type/FontDescriptor/FontName/Test/Flags 4/MissingWidth 250>>' };

// What reading the value of object 31, a font whose descendant names COUNTED_DESCRIPTOR, again as a font written directly, after font 22 dropped it, charges before it reads object 12: its counted bytes.
const directCountedOf = (font: string): number => {
  let first: number | undefined;
  let watching = false;
  const document = fontDocument([{ number: 31, body: font }, COUNTED_DESCRIPTOR, counting(22, MAX_FONT_CACHE_BYTES)], {
    parsedObjectCacheBytes: 0,
    maxObjectValues: 1_000_000,
    beforeRead: () => {
      if (watching) {
        first ??= currentMeter().used;
      }
    },
  });
  const cache = new FontCache(document, undefined, 'least-recently-used');
  const value = parsedValue(document, 31);
  const key = 'direct:5.0:4631';
  cache.font(value, key);
  read(cache, 22);
  return inOperation(() => {
    const before = currentMeter().used;
    watching = true;
    cache.font(value, key);
    watching = false;
    return (first ?? Number.NaN) - before;
  });
};

// A Type 0 font whose descendant, written in its DescendantFonts, holds a direct W of 4,100 widths for CID 1 on, all 500 but the last, which is `last`.
const pastBoundWFont = (last: number): string =>
  `<</Type/Font/Subtype/Type0/BaseFont/Test/Encoding/Identity-H/DescendantFonts[<<${MINIMAL_CID_FONT}/W[1[${'500 '.repeat(4099)}${String(last)}]]>>]>>`;

describe('direct font values a model keeps a copy of', () => {
  it('keeps a direct Type 0 font whose descendant holds a direct W for the same value with no comparison, and for an equal value with one, as compareFontValues counts it, and reads it again for a value whose W gives CID 2 another width', () => {
    // Objects 31 and 32 are the same font, which object 33 gives CID 2 another width; object 30 is read by no font.
    const document = uncached([
      { number: 30, body: '1' },
      { number: 31, body: metricFreeCopied(700) },
      { number: 32, body: metricFreeCopied(700) },
      { number: 33, body: metricFreeCopied(900) },
    ]);
    const cache = new FontCache(document, undefined, 'least-recently-used');
    const key = 'direct:5.0:4631';
    const original = parsedValue(document, 31);
    const first = cache.font(original, key);
    document.objects.set(pdfReference(30, 0), pdfInteger(2));
    const same = cache.font(original, key);
    const afterSame = { ...cache.compared };
    const equal = parsedValue(document, 32);
    const equalModel = cache.font(equal, key);
    const afterEqual = { ...cache.compared };
    const equalAgain = cache.font(equal, key);
    const afterEqualAgain = { ...cache.compared };
    const changed = cache.font(parsedValue(document, 33), key);
    const { equal: comparedEqual, steps } = compareFontValues(original, equal);
    expect([
      [equal === original, comparedEqual],
      same === first,
      afterSame,
      equalModel === first,
      afterEqual,
      equalAgain === first,
      afterEqualAgain,
      changed === first,
      cache.compared.comparisons,
      [first, changed].map(model => glyphsOf(model, codes(1, 2)).map(glyph => glyph.width)),
    ]).toStrictEqual([
      [false, true],
      true,
      { comparisons: 0, steps: 0 },
      true,
      { comparisons: 1, steps },
      true,
      { comparisons: 1, steps },
      false,
      2,
      [
        [0.5, 0.7],
        [0.5, 0.9],
      ],
    ]);
  });

  it('keeps an equal copy of a direct font and reads it again when only its direct W2 changes', () => {
    const before = type0Font('/Identity-V', `${MINIMAL_CID_FONT}/W2[1[-900 300 880]]`);
    const after = type0Font('/Identity-V', `${MINIMAL_CID_FONT}/W2[1[-800 300 880]]`);
    const document = uncached([
      { number: 30, body: '1' },
      { number: 31, body: before },
      { number: 32, body: before },
      { number: 33, body: after },
    ]);
    const cache = new FontCache(document, undefined, 'least-recently-used');
    const key = 'direct:5.0:4631';
    const first = cache.font(parsedValue(document, 31), key);
    document.objects.set(pdfReference(30, 0), pdfInteger(2));
    const equal = cache.font(parsedValue(document, 32), key);
    const changed = cache.font(parsedValue(document, 33), key);
    expect([equal === first, changed === first, [first, changed].map(model => glyphsOf(model, codes(1)).map(glyph => glyph.vertical))]).toStrictEqual([
      true,
      false,
      [[{ w1: -0.9, vx: 0.3, vy: 0.88 }], [{ w1: -0.8, vx: 0.3, vy: 0.88 }]],
    ]);
  });

  it('keeps a direct Type 0 font whose descendant holds a direct W past MAX_COMPARED_FONT_STEPS for an equal value, charging a processed byte for each step of the comparison past the bound, and reads it again for a value whose last width differs', () => {
    // A W of 4,100 widths for CID 1 on takes compareFontValues past its bound; object 33 gives the last CID another width.
    const document = uncached([
      { number: 30, body: '1' },
      { number: 31, body: pastBoundWFont(500) },
      { number: 32, body: pastBoundWFont(500) },
      { number: 33, body: pastBoundWFont(900) },
    ]);
    const cache = new FontCache(document, undefined, 'least-recently-used');
    const key = 'direct:5.0:4631';
    const original = parsedValue(document, 31);
    const first = cache.font(original, key);
    document.objects.set(pdfReference(30, 0), pdfInteger(2));
    const equal = parsedValue(document, 32);
    let again = first;
    // The comparison takes 4,274 steps: 71 for the font dictionary's own entries and 4,203 for the descendant's, 4,104 of them for its W. The selection also charges the entry of the edit log it reads.
    const charge = charged(() => (again = cache.font(equal, key)));
    const afterEqual = { ...cache.compared };
    const changed = cache.font(parsedValue(document, 33), key);
    expect([
      compareFontValues(original, equal),
      again === first,
      afterEqual,
      charge,
      changed === first,
      [again, changed].map(model => glyphsOf(model, codes(1, 4100, 4101)).map(glyph => glyph.width)),
    ]).toStrictEqual([
      { equal: false, steps: MAX_COMPARED_FONT_STEPS },
      true,
      { comparisons: 1, steps: 4274 },
      1 + 4274 - 4096,
      false,
      [
        [0.5, 0.5, 1],
        [0.5, 0.9, 1],
      ],
    ]);
  });

  it('keeps a direct font value that is not a dictionary for the same value with no comparison, and reads it again for another value, equal or not, since it keeps nothing of the value to compare', () => {
    const document = uncached([
      { number: 30, body: '1' },
      { number: 51, body: '[1 2 3]' },
      { number: 52, body: '[1 2 3]' },
      { number: 53, body: '[1 2 4]' },
    ]);
    const cache = new FontCache(document, undefined, 'least-recently-used');
    const key = 'direct:5.0:4631';
    const original = parsedValue(document, 51);
    const first = cache.font(original, key);
    document.objects.set(pdfReference(30, 0), pdfInteger(2));
    const same = cache.font(original, key);
    const afterSame = { ...cache.compared };
    const equal = parsedValue(document, 52);
    const equalModel = cache.font(equal, key);
    const equalAgain = cache.font(equal, key);
    const afterEqual = { ...cache.compared };
    const changed = cache.font(parsedValue(document, 53), key);
    expect([
      same === first,
      afterSame,
      equalModel === first,
      equalAgain === equalModel,
      afterEqual,
      changed === equalModel,
      cache.compared.comparisons,
    ]).toStrictEqual([true, { comparisons: 0, steps: 0 }, false, true, { comparisons: 1, steps: 0 }, false, 2]);
  });

  it('counts the original form of a copied direct font and counts no form for an indirect font', () => {
    const descendant = `${MINIMAL_CID_FONT}/FontDescriptor 12 0 R`;
    const values = range(300)
      .map(index => String(200 + index))
      .join(' ');
    const widths = type0Font('/Identity-H', `${descendant}/W[1[${values}]]`);
    const empty = type0Font('/Identity-H', `${descendant}/W[]`);
    const none = type0Font('/Identity-H', descendant);
    const document = uncached([{ number: 31, body: widths }, { number: 32, body: empty }, COUNTED_DESCRIPTOR]);
    const original = parsedValue(document, 31);
    const widthsForm = writtenForm(original, MAX_COMPARED_FONT_STEPS);
    const emptyForm = writtenForm(parsedValue(document, 32), MAX_COMPARED_FONT_STEPS);
    if (widthsForm.bytes === undefined || emptyForm.bytes === undefined) {
      throw new Error('the fonts have no canonical form');
    }
    const cache = new FontCache(document, undefined, 'least-recently-used');
    const copied = cache.font(original, 'direct:5.0:4631');
    const directBase = directCountedOf(none);
    const indirectBase = countedOf({ font: none, objects: [COUNTED_DESCRIPTOR] });
    expect([
      directCountedOf(widths) - directBase,
      directCountedOf(empty) - directBase,
      directBase - indirectBase,
      countedOf({ font: widths, objects: [COUNTED_DESCRIPTOR] }) - indirectBase,
      fontDictionaryForm(copied.dictionary),
    ]).toStrictEqual([widthsForm.bytes.length, emptyForm.bytes.length, 0, 0, widthsForm]);
  });
});

// The ReadSets a font cache holds beside the models it keeps: those a walk of its fields and of the objects it holds finds, but for its kept models, the document it reads, its recording source and its CMap resolver.
const readSetsBesideKept = (cache: FontCache): number => {
  const skipped = new Set(['fonts', 'source', 'recordingSource', 'cmaps']);
  const seen = new Set<object>();
  let found = 0;
  const visit = (value: unknown): void => {
    if (typeof value !== 'object' || value === null || seen.has(value)) {
      return;
    }
    seen.add(value);
    const prototype: unknown = Object.getPrototypeOf(value);
    if (prototype === ReadSet.prototype) {
      found++;
    } else if (prototype === Map.prototype) {
      Map.prototype.forEach.call(value, (item: unknown, key: unknown) => {
        visit(key);
        visit(item);
      });
    } else {
      const fields: ReadonlyArray<[string, unknown]> = Object.entries(value);
      for (const [name, field] of fields) {
        if (!skipped.has(name)) {
          visit(field);
        }
      }
    }
  };
  visit(cache);
  return found;
};

// Font 20 reads its W array, 30, and the 40 integers it names, 42 objects, and counts 4,325 bytes; font 22 counts the bound less `room` bytes; font 20 is read, then 22, then 20 again: what the three reads charge, and whether the last read gives the first model.
const readingPastBound = (room: number): [number, boolean] => {
  const { font, objects = [] } = readingShape(40);
  const document = uncached([{ number: 20, body: font }, ...objects, counting(22, MAX_FONT_CACHE_BYTES - room)]);
  const cache = new FontCache(document, undefined, 'least-recently-used');
  let first: FontModel | undefined;
  let again: FontModel | undefined;
  const charge = inOperation(() => {
    const before = currentMeter().used;
    first = read(cache, 20);
    read(cache, 22);
    again = read(cache, 20);
    return currentMeter().used - before;
  });
  return [charge, again === first];
};

describe('fonts in a call with no edit', () => {
  it('keeps the objects a dropped font read only in its record, which a font read again with its identity takes, and not in its stores of W lookups and program tables', () => {
    // Font 20, a CIDFontType2 font whose W lookups the cache keeps, and font 21, a simple TrueType font, both embed program 13, whose tables they read; font 22 drops both, and font 20 is read again, which drops font 22, so that the records of fonts 21 and 22 keep their sets.
    const document = uncached([...PROGRAM_OBJECTS, { number: 21, body: '<</Type/Font/Subtype/TrueType/BaseFont/Test/FontDescriptor 12 0 R>>' }]);
    const cache = new FontCache(document, undefined, 'least-recently-used');
    const cid = read(cache, 20);
    boundsCharge(cid);
    boundsCharge(read(cache, 21));
    read(cache, 22);
    const afterDrop = readSetsBesideKept(cache);
    const again = read(cache, 20);
    boundsCharge(again);
    expect([afterDrop, readSetsBesideKept(cache), again.identity === cid.identity, again.reads === cid.reads]).toStrictEqual([2, 2, true, true]);
  });

  it('counts a font whose load read more than 16 objects as it counts one that read fewer, so that it is dropped only when the fonts count past the bound', () => {
    expect([readingPastBound(4325), readingPastBound(4324)]).toStrictEqual([
      [30_295_679, true],
      [30_302_713, false],
    ]);
  });
});

// An embedded CMap stream named `name` that maps every 2-byte code to CID 0, with `extra` in its dictionary.
const cmapStream = (name: string, extra: string): string =>
  streamBody(`/Type/CMap/CMapName/${name}${extra}`, `/CMapName /${name} def ${CODESPACE_2} 1 begincidrange <0000> <FFFF> 0 endcidrange`);
// A ToUnicode stream over `codespace` with the two bfchar mappings `pairs`.
const toUnicodeStream = (codespace: string, pairs: string): string =>
  streamBody('', `1 begincodespacerange ${codespace} endcodespacerange 2 beginbfchar ${pairs} endbfchar`);
// A Type 3 font whose codes 65 and 66 name glyphs a and b, with `extra` after those entries.
const type3Dictionary = (extra: string): string =>
  `<</Type/Font/Subtype/Type3/FontBBox[0 0 1000 1000]/Encoding<</Differences[65/a/b]>>/FirstChar 65/LastChar 66${extra}>>`;
// The item of `items` at `index`, counted round from the start.
const itemAt = <T>(items: ReadonlyArray<T>, index: number): T | undefined => items[index % Math.max(items.length, 1)];
// Sets object `number` to a copy of object 1000 + 10 × `number` + `index`, its value of that index.
const setValue = (document: ReturnType<typeof fontDocument>, number: number, index: number): void => {
  document.objects.set(
    pdfReference(number, 0),
    inOperation(() => document.objects.get(pdfReference(1000 + 10 * number + index, 0))),
  );
};

describe('properties', () => {
  // Two TrueType programs that map A and B to glyphs 1 and 2 with different boxes, the second the other way round.
  const programs = [
    syntheticTrueType({
      name: 'P',
      glyphs: [{ advance: 1000 }, { advance: 1000, box: [0, 0, 500, 700] }, { advance: 1000, box: [0, 0, 300, 300] }],
      characters: [
        [0x41, 1],
        [0x42, 2],
      ],
    }),
    syntheticTrueType({
      name: 'P',
      glyphs: [{ advance: 1000 }, { advance: 1000, box: [0, 0, 100, 200] }, { advance: 1000, box: [0, 0, 600, 600] }],
      characters: [
        [0x41, 2],
        [0x42, 1],
      ],
    }),
  ].map(program => streamBody('/Filter/ASCIIHexDecode', `${[...program].map(byte => byte.toString(16).padStart(2, '0')).join('')}>`));
  const cidSystemInfo = '/CIDSystemInfo<</Registry(Adobe)/Ordering(Identity)/Supplement 0>>';
  const cidType0 = (dw: number): string =>
    `<</Type/Font/Subtype/Type0/BaseFont/N/Encoding/Identity-H/DescendantFonts[<</Type/Font/Subtype/CIDFontType0/BaseFont/N${cidSystemInfo}/W 25 0 R/DW ${String(dw)}>>]>>`;

  // Each object an edit can set, with the values it can take, the first its value in the document; each value is also written as object 1000 + 10 × number + index, which an edit copies.
  const VALUES = {
    // Type 0 font 10 with a CIDFontType2 descendant, 12, or a CIDFontType0 one, 22, and the objects they read.
    10: [
      '<</Type/Font/Subtype/Type0/BaseFont/X/Encoding 19 0 R/DescendantFonts 11 0 R/ToUnicode 18 0 R>>',
      '<</Type/Font/Subtype/Type0/BaseFont/Y/Encoding/Identity-H/DescendantFonts 11 0 R>>',
    ],
    11: ['[12 0 R]', '[22 0 R]'],
    12: [
      `<</Type/Font/Subtype/CIDFontType2/BaseFont/X${cidSystemInfo}/FontDescriptor 13 0 R/W 15 0 R/W2 23 0 R/CIDToGIDMap 17 0 R/DW 20 0 R>>`,
      `<</Type/Font/Subtype/CIDFontType2/BaseFont/X${cidSystemInfo}/FontDescriptor 13 0 R/W 15 0 R/DW 20 0 R>>`,
    ],
    13: ['<</Type/FontDescriptor/FontName/X/Flags 4/FontFile2 14 0 R/MissingWidth 300>>', '<</Type/FontDescriptor/FontName/X/Flags 4/FontFile2 52 0 R>>'],
    14: programs,
    15: ['[1[16 0 R 500]]', '[1[16 0 R 550]]', '[2[16 0 R]]'],
    16: ['700', '100'],
    17: [streamBody('/Filter/ASCIIHexDecode', '000000010002>'), streamBody('/Filter/ASCIIHexDecode', '000000020001>'), '/Identity'],
    18: [toUnicodeStream('<0000> <FFFF>', '<0001> <0041> <0002> <0042>'), 'null', '/Identity-H'],
    19: [cmapStream('Child', '/UseCMap 21 0 R'), '/Identity-H', '/Identity-V'],
    20: ['900', '950'],
    22: [
      `<</Type/Font/Subtype/CIDFontType0/BaseFont/Z${cidSystemInfo}/W 25 0 R/DW 400>>`,
      `<</Type/Font/Subtype/CIDFontType0/BaseFont/Z${cidSystemInfo}/W 25 0 R/DW 410>>`,
    ],
    23: ['[1[24 0 R 250 880]]', '[2[24 0 R 250 880]]'],
    24: ['-900', '-700'],
    25: ['[1[26 0 R 300]]', '[2[26 0 R]]'],
    26: ['650', '150'],
    // Type 3 font 40 and the objects it reads: its CharProcs, 41, glyph procedures 42 and 43, Encoding 45 and its Differences, 48, Widths 46 and its first item, 49, and FontMatrix 47.
    40: [
      '<</Type/Font/Subtype/Type3/FontBBox[0 0 1000 1000]/FontMatrix 47 0 R/CharProcs 41 0 R/Encoding 45 0 R/FirstChar 65/LastChar 66/Widths 46 0 R/Resources 44 0 R>>',
      '<</Type/Font/Subtype/Type3/FontBBox[0 0 1000 1000]/FontMatrix 47 0 R/CharProcs 41 0 R/Encoding 45 0 R/FirstChar 65/LastChar 66/Widths[300 600]/Resources 44 0 R>>',
    ],
    41: ['<</a 42 0 R/b 43 0 R>>', '<</a 43 0 R/b 42 0 R>>', '<</a 42 0 R>>'],
    42: [streamBody('', '500 0 0 0 100 100 d1 0 0 100 100 re f'), streamBody('', '600 0 0 0 30 30 d1 0 0 30 30 re f'), streamBody('', '500 0 0 0 0 0 d1')],
    43: [streamBody('', '400 0 d0 1 0 0 rg 0 0 50 50 re f'), streamBody('', '400 0 0 0 70 80 d1 0 0 70 80 re f')],
    45: ['<</Type/Encoding/Differences 48 0 R>>', '<</Type/Encoding/Differences[65/b/a]>>'],
    46: ['[49 0 R 600]', '[480 600]'],
    47: ['[0.001 0 0 0.001 0 0]', '[0.002 0 0 0.002 0 0]'],
    48: ['[65/a/b]', '[65/b/b]'],
    49: ['500', '450'],
    // TrueType font 50, with descriptor 51, program 52, Widths 53 and its first item, 55, Encoding 54 and its Differences, 56, and ToUnicode 58; Type 1 font 60 with BaseFont 61 and the second item of its Widths, 62.
    50: [
      '<</Type/Font/Subtype/TrueType/BaseFont/T/FontDescriptor 51 0 R/FirstChar 65/LastChar 66/Widths 53 0 R/Encoding 54 0 R/ToUnicode 58 0 R>>',
      '<</Type/Font/Subtype/TrueType/BaseFont/T/FontDescriptor 51 0 R/FirstChar 65/LastChar 66/Widths 53 0 R/Encoding 54 0 R>>',
    ],
    51: [
      '<</Type/FontDescriptor/FontName/T/Flags 32/FontFile2 52 0 R>>',
      '<</Type/FontDescriptor/FontName/T/Flags 4/FontFile2 52 0 R>>',
      '<</Type/FontDescriptor/FontName/T/Flags 32/FontFile2 14 0 R>>',
    ],
    52: programs,
    53: ['[55 0 R 650]', '[610 620]'],
    54: ['<</Type/Encoding/BaseEncoding/WinAnsiEncoding/Differences[65/B]>>', '/WinAnsiEncoding', '<</Type/Encoding/Differences 56 0 R>>'],
    55: ['640', '333'],
    56: ['[65/B/A]', '[65/A/A]'],
    58: [toUnicodeStream('<00> <FF>', '<41> <0058> <42> <0059>'), 'null'],
    60: ['<</Type/Font/Subtype/Type1/BaseFont 61 0 R/FirstChar 65/LastChar 66/Widths[600 62 0 R]>>'],
    61: ['/Helvetica', '/Courier'],
    62: ['700', '1'],
    // Font subdictionary 70 holds a direct TrueType font, F, and a direct Type 1 font, H; the second value writes the first again, the others change one of them.
    70: [
      '<</F<</Type/Font/Subtype/TrueType/BaseFont/T/FontDescriptor 51 0 R/FirstChar 65/LastChar 66/Widths 53 0 R/Encoding/WinAnsiEncoding>>/H<</Type/Font/Subtype/Type1/BaseFont/Helvetica/FirstChar 65/LastChar 66/Widths[500 600]>>>>',
      '<</F<</Type/Font/Subtype/TrueType/BaseFont/T/FontDescriptor 51 0 R/FirstChar 65/LastChar 66/Widths 53 0 R/Encoding/WinAnsiEncoding>>/H<</Type/Font/Subtype/Type1/BaseFont/Helvetica/FirstChar 65/LastChar 66/Widths[500 600]>>>>',
      '<</F<</Type/Font/Subtype/TrueType/BaseFont/T/FontDescriptor 51 0 R/FirstChar 65/LastChar 66/Widths[610 620]/Encoding 54 0 R>>/H<</Type/Font/Subtype/Type1/BaseFont/Helvetica/FirstChar 65/LastChar 66/Widths[500 600]>>>>',
      '<</F<</Type/Font/Subtype/TrueType/BaseFont/T/FontDescriptor 51 0 R/FirstChar 65/LastChar 66/Widths 53 0 R/Encoding/WinAnsiEncoding>>/H<</Type/Font/Subtype/Type1/BaseFont/Helvetica/FirstChar 65/LastChar 66/Widths[700 600]>>>>',
    ],
    // ExtGState Font array 71 holds a direct Type 3 font; ExtGState subdictionary 75 holds a direct graphics state whose direct Font array holds a direct Type 0 font.
    71: [
      `[${type3Dictionary('/FontMatrix[0.001 0 0 0.001 0 0]/CharProcs 41 0 R/Widths 46 0 R')} 12]`,
      `[${type3Dictionary('/FontMatrix[0.001 0 0 0.001 0 0]/CharProcs 41 0 R/Widths 46 0 R')} 12]`,
      `[${type3Dictionary('/FontMatrix[0.002 0 0 0.002 0 0]/CharProcs 41 0 R/Widths 46 0 R')} 12]`,
    ],
    75: [`<</GS<</Font[${cidType0(900)} 1]>>>>`, `<</GS<</Font[${cidType0(900)} 1]>>>>`, `<</GS<</Font[${cidType0(950)} 1]>>>>`],
    // Type 3 font 72 holds the direct Type 0 font B in its direct Resources; Type 3 font 77 holds the direct Type 3 font C there, and C the direct Type 1 font D.
    72: [
      type3Dictionary(`/FontMatrix[0.001 0 0 0.001 0 0]/CharProcs<</a 42 0 R/b 43 0 R>>/Widths[500 600]/Resources<</Font<</B ${cidType0(900)}>>>>`),
      type3Dictionary(`/FontMatrix[0.001 0 0 0.001 0 0]/CharProcs<</a 42 0 R/b 43 0 R>>/Widths[500 600]/Resources<</Font<</B ${cidType0(900)}>>>>`),
      type3Dictionary(`/FontMatrix[0.001 0 0 0.001 0 0]/CharProcs<</a 42 0 R/b 43 0 R>>/Widths[500 600]/Resources<</Font<</B ${cidType0(950)}>>>>`),
    ],
    77: [
      type3Dictionary(
        `/FontMatrix[0.001 0 0 0.001 0 0]/CharProcs<</a 42 0 R>>/Widths[500 600]/Resources<</Font<</C ${type3Dictionary('/FontMatrix[0.001 0 0 0.001 0 0]/CharProcs<</b 43 0 R>>/Widths 46 0 R/Resources<</Font<</D<</Type/Font/Subtype/Type1/BaseFont 61 0 R/FirstChar 65/LastChar 66/Widths[600 62 0 R]>>>>>>')}>>>>`,
      ),
      type3Dictionary(
        `/FontMatrix[0.001 0 0 0.001 0 0]/CharProcs<</a 42 0 R>>/Widths[500 600]/Resources<</Font<</C ${type3Dictionary('/FontMatrix[0.001 0 0 0.001 0 0]/CharProcs<</b 43 0 R>>/Widths 46 0 R/Resources<</Font<</D<</Type/Font/Subtype/Type1/BaseFont 61 0 R/FirstChar 65/LastChar 66/Widths[700 62 0 R]>>>>>>')}>>>>`,
      ),
      type3Dictionary(
        `/FontMatrix[0.001 0 0 0.001 0 0]/CharProcs<</a 42 0 R>>/Widths[500 600]/Resources<</Font<</C ${type3Dictionary('/FontMatrix[0.002 0 0 0.002 0 0]/CharProcs<</b 43 0 R>>/Widths 46 0 R/Resources<</Font<</D<</Type/Font/Subtype/Type1/BaseFont 61 0 R/FirstChar 65/LastChar 66/Widths[600 62 0 R]>>>>>>')}>>>>`,
      ),
    ],
  } as const satisfies Record<number, Array<string>>;
  // The number of values of each object an edit can set.
  const VALUE_COUNTS = new Map(Object.entries(VALUES).map(([number, values]) => [Number(number), values.length]));
  // Font 99 alone fills the cache, each of its empty arrays counted at 296 bytes, so reading it drops every other font; font 98 read under a key too long for any record makes the cache forget every record when it is dropped.
  const DOCUMENT_OBJECTS: ReadonlyArray<TestObject> = [
    { number: 21, body: cmapStream('Parent', '') },
    { number: 44, body: '<<>>' },
    { number: 98, body: '<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>' },
    { number: 99, body: `<</Type/Font/Subtype/Type1/BaseFont/Helvetica/Pad[${'[]'.repeat(Math.ceil(MAX_FONT_CACHE_BYTES / 296))}]>>` },
    ...Object.entries(VALUES).flatMap(([number, values]) => [
      { number: Number(number), body: values[0] },
      ...values.map((body, index) => ({ number: 1000 + 10 * Number(number) + index, body })),
    ]),
  ];
  const FORGETTING_KEY = longKey(98, RECORD_LIMIT);

  // How a font is selected: by reference; as a direct font found along `path` from object `holder`; or as a direct font in the Resources of the Type 3 font a model of `parent` holds.
  type Selection =
    | { readonly kind: 'indirect'; readonly number: number }
    | { readonly kind: 'held'; readonly holder: number; readonly path: ReadonlyArray<string | number>; readonly owner: string; readonly name: string }
    | { readonly kind: 'nested'; readonly parent: string; readonly name: string };
  interface Target {
    readonly selection: Selection;
    // The string shown in the font.
    readonly shown: Uint8Array;
  }
  const simple = latin1Bytes('AB');
  const TARGETS = new Map<string, Target>([
    ['type0', { selection: { kind: 'indirect', number: 10 }, shown: codes(1, 2, 3) }],
    ['type3', { selection: { kind: 'indirect', number: 40 }, shown: simple }],
    ['trueType', { selection: { kind: 'indirect', number: 50 }, shown: simple }],
    ['type1', { selection: { kind: 'indirect', number: 60 }, shown: simple }],
    [
      'subdictionaryF',
      {
        selection: { kind: 'held', holder: 70, path: ['F'], owner: fontResourceOwner(pdfReference(70, 0), '3.0', latin1Bytes('F')).owner, name: 'F' },
        shown: simple,
      },
    ],
    [
      'subdictionaryH',
      {
        selection: { kind: 'held', holder: 70, path: ['H'], owner: fontResourceOwner(pdfReference(70, 0), '3.0', latin1Bytes('H')).owner, name: 'H' },
        shown: simple,
      },
    ],
    [
      'fontArray',
      {
        selection: {
          kind: 'held',
          holder: 71,
          path: [0],
          owner: graphicsStateFontOwner({ category: undefined, state: pdfReference(73, 0) }, '3.0', latin1Bytes('G')).owner,
          name: '',
        },
        shown: simple,
      },
    ],
    [
      'graphicsState',
      {
        selection: {
          kind: 'held',
          holder: 75,
          path: ['GS', 'Font', 0],
          owner: graphicsStateFontOwner({ category: pdfReference(75, 0), state: undefined }, '3.0', latin1Bytes('GS')).owner,
          name: 'GS',
        },
        shown: codes(1, 2),
      },
    ],
    ['type3Holder', { selection: { kind: 'indirect', number: 72 }, shown: simple }],
    ['type3Nested', { selection: { kind: 'nested', parent: 'type3Holder', name: 'B' }, shown: codes(1, 2) }],
    ['depthOne', { selection: { kind: 'indirect', number: 77 }, shown: latin1Bytes('A') }],
    ['depthTwo', { selection: { kind: 'nested', parent: 'depthOne', name: 'C' }, shown: latin1Bytes('B') }],
    ['depthThree', { selection: { kind: 'nested', parent: 'depthTwo', name: 'D' }, shown: simple }],
  ]);
  // The fonts each run selects and the objects its edits set.
  const GROUPS: ReadonlyArray<{ readonly targets: ReadonlyArray<string>; readonly objects: ReadonlyArray<number> }> = [
    { targets: ['type0'], objects: [10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 22, 23, 24, 25, 26] },
    { targets: ['type3'], objects: [40, 41, 42, 43, 45, 46, 47, 48, 49] },
    { targets: ['trueType', 'type1'], objects: [50, 51, 52, 53, 54, 55, 56, 58, 61, 62] },
    { targets: ['subdictionaryF', 'subdictionaryH'], objects: [70, 51, 52, 53, 54, 55] },
    { targets: ['fontArray', 'graphicsState'], objects: [71, 75, 41, 42, 46, 49, 25, 26] },
    { targets: ['type3Holder', 'type3Nested', 'depthOne', 'depthTwo', 'depthThree'], objects: [72, 77, 42, 43, 25, 26, 46, 49, 61, 62] },
  ];

  // What a caller of a model reads: its fields, the glyphs of the target's string with the ToUnicode text of each when `glyphs`, and its program's cmap and glyph boxes when `program`; a read that throws gives the error's name.
  type Observed = Partial<Record<'fields' | 'glyphs' | 'program', string>>;
  const observedOf = (model: FontModel, shown: Uint8Array, { glyphs, program }: { readonly glyphs: boolean; readonly program: boolean }): Observed =>
    inOperation(() => {
      const observed: Observed = {};
      const part = (name: keyof Observed, read: () => object): void => {
        try {
          observed[name] = JSON.stringify(read());
        } catch (error: unknown) {
          observed[name] = error instanceof Error ? `throws ${error.name}` : 'throws';
        }
      };
      part('fields', () => [
        model.subtype,
        model.descendant?.subtype,
        model.baseFont === undefined ? undefined : String.fromCharCode(...model.baseFont),
        model.writingMode,
        model.glyphMatrix,
        model.verticalExtent,
        model.toUnicode,
        model.encoding,
        model.collectionMap,
        model.type3?.fontBBox,
        model.warnings,
      ]);
      if (glyphs) {
        part('glyphs', () => {
          const string = model.glyphs(shown, Number.POSITIVE_INFINITY, { checks: 0 });
          return string.kind === 'glyphs' ? string.glyphs.map(glyph => ({ ...glyph, text: model.toUnicodeText(glyph) })) : string;
        });
      }
      if (program) {
        part('program', () => {
          const cmap = model.embeddedCmap();
          const bounds = model.embeddedGlyphBounds();
          return [
            cmap?.kind === 'cmap' ? [cmap.cmap.platform, cmap.cmap.format, cmap.cmap.glyph(0x41), cmap.cmap.glyph(0x42)] : cmap,
            bounds?.kind === 'bounds' ? [bounds.bounds.unitsPerEm, [0, 1, 2, 3].map(glyph => bounds.bounds.bounds(glyph))] : bounds,
          ];
        });
      }
      return observed;
    });

  // A selection of one of the group's targets with the value given by its holder now, or kept from an earlier resolution (`snapshot`), or for a nested font by the last model of its parent or an earlier one, and what is read of the model.
  const select = fc.record({ target: fc.nat({ max: 7 }), snapshot: fc.option(fc.nat({ max: 7 }), { freq: 2 }), glyphs: fc.boolean(), program: fc.boolean() });
  type Select = typeof select extends fc.Arbitrary<infer T> ? T : never;
  // The glyphs and program of an earlier model, which the content may still draw with, read and not compared.
  const earlier = fc.record({ target: fc.nat({ max: 7 }), model: fc.nat({ max: 7 }) });
  const round = fc.record({
    before: fc.array(fc.oneof({ arbitrary: select, weight: 3 }, { arbitrary: earlier, weight: 1 }), { maxLength: 2 }),
    // Forgetting every record reads a key of 4,194,304 characters, so it is drawn less often than a drop.
    evict: fc.oneof(
      { arbitrary: fc.constant('none'), weight: 3 },
      { arbitrary: fc.constant('drop'), weight: 4 },
      { arbitrary: fc.constant('forget'), weight: 1 },
    ),
    again: fc.option(select, { freq: 4 }),
    edit: fc.record({ object: fc.nat({ max: 15 }), value: fc.nat({ max: 3 }) }),
    after: select,
  });
  type Round = typeof round extends fc.Arbitrary<infer T> ? T : never;

  // A read whose model gave other than a fresh cache's model of the same value (`fresh`), or other than what a model of its key and serial first gave (`first`).
  interface Difference {
    readonly key: string;
    readonly identitySerial: number;
    readonly read: Observed;
    readonly fresh?: Observed;
    readonly first?: Observed;
  }

  // Runs the rounds on each group's fonts in turn, comparing each read with a fresh cache's read of the same value, and each part read with what a model of the same key and serial first gave for it, up to the first read that differs. The document, shared by the runs so that each does not parse font 99 again, is first set back to its values.
  const run = (document: ReturnType<typeof fontDocument>, rounds: ReadonlyArray<Round>): ReadonlyArray<Difference> => {
    const differences: Array<Difference> = [];
    for (const number of Object.keys(VALUES)) {
      setValue(document, Number(number), 0);
    }
    for (const { targets, objects } of GROUPS) {
      // Each group reads its fonts in a cache of its own, made before the group's first edit, so that each group's fonts are dropped and forgotten in a call with no edit too.
      const cache = new FontCache(document, undefined, 'least-recently-used');
      const models = new Map<string, Array<FontModel>>();
      const snapshots = new Map<string, Array<PdfDirectObject>>();
      // What the models of each key and serial gave when one first read each part.
      const serials = new Map<string, Observed>();
      const step = (value: PdfDirectObject | undefined, name: string | number): PdfDirectObject | undefined => {
        const found = inOperation(() => document.objects.deref(value));
        if (typeof name === 'number') {
          return found?.kind === 'array' ? found.items[name] : undefined;
        }
        return found?.kind === 'dictionary' ? found.entries.get(latin1Bytes(name)) : undefined;
      };
      const read = (id: string, { snapshot, glyphs, program }: Select): void => {
        const target = TARGETS.get(id);
        if (target === undefined) {
          return;
        }
        const { selection } = target;
        let value: PdfDirectObject | undefined;
        let key: string;
        if (selection.kind === 'indirect') {
          value = pdfReference(selection.number, 0);
          key = `${String(selection.number)}.0`;
        } else if (selection.kind === 'held') {
          const kept = snapshots.get(id) ?? [];
          value = snapshot === null ? undefined : itemAt(kept, snapshot);
          if (value === undefined) {
            value = selection.path.reduce<PdfDirectObject | undefined>(step, pdfReference(selection.holder, 0));
            kept.push(value ?? { kind: 'null' });
            snapshots.set(id, kept);
          }
          key = fontKey(value ?? { kind: 'null' }, selection.owner, latin1Bytes(selection.name));
        } else {
          if ((models.get(selection.parent) ?? []).length === 0) {
            read(selection.parent, { target: 0, snapshot: null, glyphs: false, program: false });
          }
          const parents = models.get(selection.parent) ?? [];
          const parent = snapshot === null ? parents.at(-1) : itemAt(parents, snapshot);
          if (parent === undefined) {
            return;
          }
          value = step(step(parent.type3?.resources, 'Font'), selection.name);
          key = fontKey(value ?? { kind: 'null' }, parent.key, latin1Bytes(selection.name));
        }
        const given = value ?? { kind: 'null' };
        const model = cache.font(given, key);
        models.set(id, [...(models.get(id) ?? []), model]);
        const fresh = new FontCache(document, undefined, 'least-recently-used').font(given, key);
        const observed = observedOf(model, target.shown, { glyphs, program });
        const freshly = observedOf(fresh, target.shown, { glyphs, program });
        if (JSON.stringify(observed) !== JSON.stringify(freshly)) {
          differences.push({ key, identitySerial: model.identitySerial, read: observed, fresh: freshly });
        }
        const instance = `${key}@${String(model.identitySerial)}`;
        const first = { ...observed, ...serials.get(instance) };
        const parts = (['fields', 'glyphs', 'program'] as const).filter(name => observed[name] !== undefined);
        if (parts.some(name => observed[name] !== first[name])) {
          differences.push({ key, identitySerial: model.identitySerial, read: observed, first });
        }
        serials.set(instance, first);
      };
      for (const { before, evict, again, edit, after } of rounds) {
        if (differences.length > 0) {
          break;
        }
        for (const operation of before) {
          if ('model' in operation) {
            const id = itemAt(targets, operation.target) ?? '';
            const model = itemAt(models.get(id) ?? [], operation.model);
            if (model !== undefined) {
              observedOf(model, TARGETS.get(id)?.shown ?? simple, { glyphs: true, program: true });
            }
          } else {
            read(itemAt(targets, operation.target) ?? '', operation);
          }
        }
        if (evict === 'forget') {
          cache.font(pdfReference(98, 0), FORGETTING_KEY);
        }
        if (evict !== 'none') {
          cache.font(pdfReference(99, 0), '99.0');
        }
        if (again !== null) {
          read(itemAt(targets, again.target) ?? '', again);
        }
        const number = itemAt(objects, edit.object) ?? 0;
        setValue(document, number, edit.value % (VALUE_COUNTS.get(number) ?? 1));
        read(itemAt(targets, after.target) ?? '', after);
      }
    }
    return differences;
  };

  it('reads each font as a fresh cache reads it from the same value through drops, forgotten records and edits of any object, and gives no two models of one key and serial different fields, glyphs or programs', async () => {
    const document = fontDocument(DOCUMENT_OBJECTS, { maxObjectValues: 1_000_000 });
    // A Type 3 font shown, dropped or its record forgotten, read again without showing a glyph, and shown after an edit of the procedure its first model read.
    const reread = {
      before: [{ target: 0, snapshot: null, glyphs: true, program: false }],
      again: { target: 0, snapshot: null, glyphs: false, program: false },
      edit: { object: 11, value: 1 },
      after: { target: 0, snapshot: null, glyphs: true, program: false },
    };
    await fc.assert(
      fc.property(fc.array(round, { minLength: 1, maxLength: 3 }), rounds => {
        expect(run(document, rounds)).toStrictEqual([]);
      }),
      { examples: [[[{ ...reread, evict: 'drop' }]], [[{ ...reread, evict: 'forget' }]]] },
    );
  });
});

// The direct Type 0 font K, whose descendant, written in it, holds a direct W that gives CID 1 the width object 81 names and CID 2 `width`.
const kFont = (width: number): string =>
  `<</Type/Font/Subtype/Type0/BaseFont/K/Encoding/Identity-H/DescendantFonts[<<${MINIMAL_CID_FONT}/W[1[81 0 R ${String(width)}]]/DW 300>>]>>`;
// The direct Type 1 font S, whose direct descriptor holds `descriptor` and whose direct Encoding holds the Differences `differences`; C, past LastChar, takes the descriptor's MissingWidth.
const sFont = (descriptor: string, differences: string): string =>
  `<</Type/Font/Subtype/Type1/BaseFont/Helvetica/FirstChar 65/LastChar 66/Widths[600 610]/FontDescriptor<</Type/FontDescriptor/FontName/Helvetica${descriptor}>>/Encoding<</Differences[${differences}]>>>>`;

describe('direct fonts edited during the call', () => {
  describe('properties', () => {
    const FLAGS_AND_MISSING_WIDTH = '/Flags 82 0 R/MissingWidth 83 0 R';
    // Each object an edit can set, with the values it can take, the first its value in the document; font subdictionary 80 holds K and S, its second value writes the first again and each later one changes one entry of K or S.
    const VALUES = {
      80: [
        `<</K ${kFont(700)}/S ${sFont(FLAGS_AND_MISSING_WIDTH, '65/W')}>>`,
        `<</K ${kFont(700)}/S ${sFont(FLAGS_AND_MISSING_WIDTH, '65/W')}>>`,
        `<</K ${kFont(900)}/S ${sFont(FLAGS_AND_MISSING_WIDTH, '65/W')}>>`,
        `<</K ${kFont(700)}/S ${sFont(FLAGS_AND_MISSING_WIDTH, '65/X')}>>`,
        `<</K ${kFont(700)}/S ${sFont('/Flags 4/MissingWidth 83 0 R', '65/W')}>>`,
        `<</K ${kFont(700)}/S ${sFont('/Flags 82 0 R/MissingWidth 444', '65/W')}>>`,
      ],
      // The first width of K's W, and the Flags and MissingWidth of S's descriptor.
      81: ['500', '650'],
      82: ['32', '4'],
      83: ['250', '400'],
    } as const satisfies Record<number, Array<string>>;
    const VALUE_COUNTS = new Map(Object.entries(VALUES).map(([number, values]) => [Number(number), values.length]));
    const EDITED = [80, 81, 82, 83];
    // Font 99 alone fills the cache, so reading it drops every other font.
    const DOCUMENT_OBJECTS: ReadonlyArray<TestObject> = [
      { number: 99, body: `<</Type/Font/Subtype/Type1/BaseFont/Helvetica/Pad[${'[]'.repeat(Math.ceil(MAX_FONT_CACHE_BYTES / 296))}]>>` },
      ...Object.entries(VALUES).flatMap(([number, values]) => [
        { number: Number(number), body: values[0] },
        ...values.map((body, index) => ({ number: 1000 + 10 * Number(number) + index, body })),
      ]),
    ];
    // The string each font shows.
    const SHOWN = new Map([
      ['K', codes(1, 2, 3)],
      ['S', latin1Bytes('ABC')],
    ]);

    // A selection of K or S with the value font subdictionary 80 gives now, or one an earlier selection of that font was given (`snapshot`).
    const select = fc.record({ font: fc.constantFrom('K', 'S'), snapshot: fc.option(fc.nat({ max: 3 }), { freq: 2 }) });
    type Select = typeof select extends fc.Arbitrary<infer T> ? T : never;
    const round = fc.record({
      before: fc.array(select, { maxLength: 2 }),
      drop: fc.boolean(),
      edit: fc.record({ object: fc.nat({ max: EDITED.length - 1 }), value: fc.nat({ max: 5 }) }),
      after: select,
    });
    type Round = typeof round extends fc.Arbitrary<infer T> ? T : never;

    // The glyphs a model shows its font's string with, or what it gives instead.
    const glyphsShown = (model: FontModel, font: string): string =>
      inOperation(() => JSON.stringify(model.glyphs(SHOWN.get(font) ?? new Uint8Array(), Number.POSITIVE_INFINITY, { checks: 0 })));

    // Runs the rounds in one cache, giving each selection whose glyphs differ from those of a fresh cache's model of the same value. The document, shared by the runs so that each does not parse font 99 again, is first set back to its values.
    const run = (document: ReturnType<typeof fontDocument>, rounds: ReadonlyArray<Round>): ReadonlyArray<readonly [string, string, string]> => {
      for (const number of EDITED) {
        setValue(document, number, 0);
      }
      const cache = new FontCache(document, undefined, 'least-recently-used');
      const snapshots = new Map<string, Array<PdfDirectObject>>();
      const differences: Array<readonly [string, string, string]> = [];
      const read = ({ font, snapshot }: Select): void => {
        const kept = snapshots.get(font) ?? [];
        let value = snapshot === null ? undefined : itemAt(kept, snapshot);
        if (value === undefined) {
          const holder = inOperation(() => document.objects.deref(pdfReference(80, 0)));
          value = (holder?.kind === 'dictionary' ? holder.entries.get(latin1Bytes(font)) : undefined) ?? { kind: 'null' };
          snapshots.set(font, [...kept, value]);
        }
        const key = fontKey(value, fontResourceOwner(pdfReference(80, 0), '3.0', latin1Bytes(font)).owner, latin1Bytes(font));
        const shown = glyphsShown(cache.font(value, key), font);
        const fresh = glyphsShown(new FontCache(document, undefined, 'least-recently-used').font(value, key), font);
        if (shown !== fresh) {
          differences.push([key, shown, fresh]);
        }
      };
      for (const { before, drop, edit, after } of rounds) {
        for (const selection of before) {
          read(selection);
        }
        if (drop) {
          cache.font(pdfReference(99, 0), '99.0');
        }
        const number = itemAt(EDITED, edit.object) ?? 80;
        setValue(document, number, edit.value % (VALUE_COUNTS.get(number) ?? 1));
        read(after);
      }
      return differences;
    };

    it('serves no glyph a direct font gave before an edit of its W item, its descriptor entry or its Differences, or of the dictionary holding it, made during the call: each selection shows what a fresh cache shows', async () => {
      const document = fontDocument(DOCUMENT_OBJECTS, { maxObjectValues: 1_000_000 });
      // K shown, then the holder set to one whose K gives CID 2 another width; S shown, then the holder set to an equal copy, then to one whose S has other Differences.
      const widthEdited = {
        before: [{ font: 'K', snapshot: null }],
        drop: false,
        edit: { object: 0, value: 2 },
        after: { font: 'K', snapshot: null },
      } satisfies Round;
      const copied = {
        before: [{ font: 'S', snapshot: null }],
        drop: false,
        edit: { object: 0, value: 1 },
        after: { font: 'S', snapshot: null },
      } satisfies Round;
      const differencesEdited = { before: [], drop: false, edit: { object: 0, value: 3 }, after: { font: 'S', snapshot: null } } satisfies Round;
      await fc.assert(
        fc.property(fc.array(round, { minLength: 1, maxLength: 4 }), rounds => {
          expect(run(document, rounds)).toStrictEqual([]);
        }),
        { examples: [[[widthEdited]], [[copied, differencesEdited]]] },
      );
    });
  });
});
