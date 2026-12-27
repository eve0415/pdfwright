import type { TestObject } from '../testing/pdfBuilder.ts';

import { describe, expect, it } from 'vitest';

import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { inOperation } from '../testing/inOperation.ts';
import { latin1Bytes, streamBody } from '../testing/pdfBuilder.ts';

import { descriptorObject, fontOf, glyphsOf, HELVETICA_WIDTHS, pick, PROCEDURES, SIMPLE_WIDTHS, type3Font, warningCodes } from './testing/fontModels.ts';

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

  it('gives simple fonts no vertical metrics', () => {
    const font = fontOf(`<</Type/Font/Subtype/Type1/BaseFont/Test/Encoding/WinAnsiEncoding${HELVETICA_WIDTHS}/FontDescriptor 11 0 R>>`, [descriptorObject(32)]);
    expect(pick(glyphsOf(font, 'A'), 'vertical')).toStrictEqual([undefined]);
  });
});

// Chromium's Type 3 shape with the given Differences names after code 0 and the given extra entries.
const chromiumShape = (names: string, extra: string): string =>
  `<</Type/Font/Subtype/Type3/FontBBox[0 0 750 750]/FontMatrix[0.001 0 0 -0.001 0 0]/CharProcs<</g0 12 0 R/g1A 12 0 R/g1a 12 0 R>>/Encoding<</Differences[0${names}]>>/FirstChar 0/LastChar 1/Widths[1000 500]${extra}>>`;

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
