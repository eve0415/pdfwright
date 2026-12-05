import type { DocumentInternals } from '../../document/documentInternals.ts';
import type { FontGlyph, FontModel } from '../../font/fontModel.ts';
import type { TestObject } from '../../testing/pdfBuilder.ts';
import type { SyntheticCffGlyph, SyntheticCffOptions } from '../../testing/syntheticCff.ts';
import type { SyntheticGlyph } from '../../testing/syntheticTrueType.ts';
import type { CannotDrawReason, GlyphOutlineResult } from './fontOutlines.ts';
import type { GlyphPath } from './glyphPath.ts';

import { describe, expect, it } from 'vitest';

import { FontCache } from '../../font/loadFont.ts';
import { fontDocument } from '../../font/testing/fontDocument.ts';
import { pdfReference } from '../../object/pdfObject.ts';
import { inOperation } from '../../testing/inOperation.ts';
import { latin1Bytes, streamBody } from '../../testing/pdfBuilder.ts';
import { dictNumber, syntheticCff, syntheticCffTable } from '../../testing/syntheticCff.ts';
import { syntheticFontTables, syntheticSfnt, syntheticTrueType, u16, u32 } from '../../testing/syntheticTrueType.ts';

import { fontOutlines } from './fontOutlines.ts';
import { GlyphOutlineCache } from './glyphOutlineCache.ts';
import { CLOSE, LINE, MOVE, QUADRATIC } from './glyphPath.ts';

// Object 10 is the font, 11 its font descriptor, 12 the font program and 13 an Encoding CMap or CIDToGIDMap stream.

const hex = (bytes: Uint8Array): string => `${[...bytes].map(byte => byte.toString(16).padStart(2, '0')).join('')}>`;

const program = (dictionary: string, bytes: Uint8Array): TestObject => ({ number: 12, body: streamBody(`${dictionary}/Filter/ASCIIHexDecode`, hex(bytes)) });

const descriptor = (flags: number, entry: string): TestObject => ({
  number: 11,
  body: `<</Type/FontDescriptor/FontName/Test/Flags ${String(flags)}${entry}>>`,
});

// A simple font whose descriptor has the given flags and embeds `bytes` under `key` with the stream dictionary `dictionary`.
const embedded = (flags: number, key: string, dictionary: string, bytes: Uint8Array): ReadonlyArray<TestObject> => [
  descriptor(flags, `/${key} 12 0 R`),
  program(dictionary, bytes),
];

const type0Font = (encoding: string, cidFont: string): string =>
  `<</Type/Font/Subtype/Type0/BaseFont/Test/Encoding ${encoding}/DescendantFonts[<</Type/Font/BaseFont/Test/CIDSystemInfo<</Registry(Adobe)/Ordering(Identity)/Supplement 0>>/FontDescriptor 11 0 R${cidFont}>>]>>`;

const WIDTHS = '/FirstChar 65/LastChar 66/Widths[500 250]';
const simpleFont = (subtype: string, entries = ''): string => `<</Type/Font/Subtype/${subtype}/BaseFont/Test${entries}/FontDescriptor 11 0 R>>`;

interface Loaded {
  readonly source: DocumentInternals;
  readonly font: FontModel;
}

const load = (font: string, objects: ReadonlyArray<TestObject>): Loaded => {
  const source = fontDocument([{ number: 10, body: font }, ...objects]);
  return { source, font: inOperation(() => new FontCache(source, undefined).font(pdfReference(10, 0), '10.0')) };
};

const glyphsOf = (font: FontModel, shown: Uint8Array): ReadonlyArray<FontGlyph> => {
  const result = inOperation(() => font.glyphs(shown, Number.POSITIVE_INFINITY, { checks: 0 }));
  if (result.kind !== 'glyphs') {
    throw new Error(`the string does not split: ${result.kind}`);
  }
  return result.glyphs;
};

const bytesOf = (shown: Uint8Array | string): Uint8Array => (typeof shown === 'string' ? latin1Bytes(shown) : shown);

// The result for each code of `shown`, through one fontOutlines value and `cache`.
const outlinesOf = (
  font: string,
  objects: ReadonlyArray<TestObject>,
  shown: Uint8Array | string,
  cache = new GlyphOutlineCache(),
): Array<GlyphOutlineResult> => {
  const loaded = load(font, objects);
  const outlines = inOperation(() => fontOutlines(loaded.source, loaded.font, cache));
  return glyphsOf(loaded.font, bytesOf(shown)).map(glyph => inOperation(() => outlines.outline(glyph)));
};

// A result with its cannot-draw detail, which is prose, left out.
type Summary =
  | Exclude<GlyphOutlineResult, { readonly kind: 'cannot-draw' }>
  | { readonly kind: 'cannot-draw'; readonly reason: CannotDrawReason; readonly offset: number | undefined; readonly advance: number | undefined };

const summary = (result: GlyphOutlineResult): Summary =>
  result.kind === 'cannot-draw' ? { kind: result.kind, reason: result.reason, offset: result.offset, advance: result.advance } : result;

const cannotDraw = (reason: CannotDrawReason, advance: number | undefined, offset?: number): Summary => ({ kind: 'cannot-draw', reason, offset, advance });

const path = (verbs: ReadonlyArray<number>, points: ReadonlyArray<number>): GlyphPath => ({ verbs: Uint8Array.from(verbs), points: Float64Array.from(points) });

// The rectangle syntheticCffTable draws for a box: from the lower left corner counterclockwise, back to it with a fourth line.
const cffBox = (x0: number, y0: number, x1: number, y1: number): GlyphPath =>
  path([MOVE, LINE, LINE, LINE, LINE, CLOSE], [x0, y0, x1, y0, x1, y1, x0, y1, x0, y0]);

// The rectangle syntheticTrueType writes for a box: four on-curve points from the lower left corner clockwise, closed back to it.
const trueTypeBox = (x0: number, y0: number, x1: number, y1: number): GlyphPath => path([MOVE, LINE, LINE, LINE, CLOSE], [x0, y0, x0, y1, x1, y1, x1, y0]);

const outline = (glyph: number, glyphPath: GlyphPath, advance: number | undefined): GlyphOutlineResult => ({
  kind: 'outline',
  glyph,
  path: glyphPath,
  advance,
});

const BOXES = [
  [0, 0, 50, 60],
  [10, 0, 110, 100],
  [0, 10, 200, 30],
  [20, 20, 40, 90],
] as const;

// Four glyphs whose outlines and advances all differ, .notdef included.
const CFF_GLYPHS = [
  { advance: 100, box: BOXES[0] },
  { advance: 500, box: BOXES[1] },
  { advance: 300, box: BOXES[2] },
  { advance: 400, box: BOXES[3] },
] as const satisfies Array<SyntheticCffGlyph>;

// The CFF glyphs drawn with the identity from charstring units to glyph space, by glyph index.
const CFF_OUTLINES = [
  outline(0, cffBox(0, 0, 50, 60), 100),
  outline(1, cffBox(10, 0, 110, 100), 500),
  outline(2, cffBox(0, 10, 200, 30), 300),
  outline(3, cffBox(20, 20, 40, 90), 400),
] as const;

const cffTable = (options: Omit<SyntheticCffOptions, 'name' | 'characters'>): Uint8Array =>
  syntheticCffTable({ name: 'Test', characters: [], ...options }).bytes;

// A CID-keyed program whose glyphs 1 to 3 have CIDs 5, 6 and 9, glyph 2 in a second Font DICT whose FontMatrix [0.002 0 0 0.001 0.003 −0.002] maps charstring units to glyph space by [2 0 0 1 3 −2].
const cidKeyed = (charsetFormat: 0 | 1 | 2): Uint8Array =>
  cffTable({
    glyphs: [CFF_GLYPHS[0], { ...CFF_GLYPHS[1], cid: 5 }, { ...CFF_GLYPHS[2], cid: 6, fd: 1 }, { ...CFF_GLYPHS[3], cid: 9 }],
    keying: { kind: 'cid', fontDicts: [{}, { fontMatrix: [0.002, 0, 0, 0.001, 0.003, -0.002] }] },
    charsetFormat,
  });

const CID_OUTLINES = [
  CFF_OUTLINES[0],
  CFF_OUTLINES[1],
  outline(2, path([MOVE, LINE, LINE, LINE, LINE, CLOSE], [3, 8, 403, 8, 403, 28, 3, 28, 3, 8]), 600),
  CFF_OUTLINES[3],
] as const;

const CID_FONT_TYPE0 = '/Subtype/CIDFontType0/DW 1000';
const cidFontType0C = (bytes: Uint8Array): ReadonlyArray<TestObject> => embedded(4, 'FontFile3', '/Subtype/CIDFontType0C', bytes);

const codes = (...cids: ReadonlyArray<number>): Uint8Array => Uint8Array.from(cids.flatMap(cid => [cid >> 8, cid & 0xff]));

describe('a Type 0 font with a CIDFontType0 descendant', () => {
  it.each([0, 1, 2] as const)('maps each CID through the charset of a CID-keyed program, charset format %i, with the matrix of its Font DICT', format => {
    expect(outlinesOf(type0Font('/Identity-H', CID_FONT_TYPE0), cidFontType0C(cidKeyed(format)), codes(9, 5, 6, 7))).toStrictEqual([
      CID_OUTLINES[3],
      CID_OUTLINES[1],
      CID_OUTLINES[2],
      CID_OUTLINES[0],
    ]);
  });

  it('takes the CIDs an embedded CMap stream gives the codes', () => {
    const cmap: TestObject = {
      number: 13,
      body: streamBody('/Type/CMap', '1 begincodespacerange <00> <FF> endcodespacerange 3 begincidchar <41> 6 <42> 9 <43> 5 endcidchar'),
    };
    expect(outlinesOf(type0Font('13 0 R', CID_FONT_TYPE0), [...cidFontType0C(cidKeyed(2)), cmap], 'ABCD')).toStrictEqual([
      CID_OUTLINES[2],
      CID_OUTLINES[3],
      CID_OUTLINES[1],
      CID_OUTLINES[0],
    ]);
  });

  it('takes the CID as the glyph index of a name-keyed program, not as a SID through its charset', () => {
    // The charset gives glyph 1 SID 2 and glyph 2 SID 1, so a lookup through it swaps CIDs 1 and 2.
    const bytes = cffTable({ glyphs: [CFF_GLYPHS[0], { ...CFF_GLYPHS[1], sid: 2 }, { ...CFF_GLYPHS[2], sid: 1 }, { ...CFF_GLYPHS[3], sid: 3 }] });
    expect(outlinesOf(type0Font('/Identity-H', CID_FONT_TYPE0), cidFontType0C(bytes), codes(1, 2, 3, 4))).toStrictEqual([
      CFF_OUTLINES[1],
      CFF_OUTLINES[2],
      CFF_OUTLINES[3],
      CFF_OUTLINES[0],
    ]);
  });
});

// Glyphs 1 to 3 named A, B and C (SIDs 34 to 36), with the built-in encoding giving C code 0x41, A code 0x42 and B code 0x43, so that it disagrees with every name.
const NAMED_GLYPHS = [CFF_GLYPHS[0], { ...CFF_GLYPHS[1], sid: 34 }, { ...CFF_GLYPHS[2], sid: 35 }, { ...CFF_GLYPHS[3], sid: 36 }] as const;
const ROTATED = [0x43, 0x41, 0x42] as const;
const type1C = (bytes: Uint8Array): ReadonlyArray<TestObject> => embedded(32, 'FontFile3', '/Subtype/Type1C', bytes);

describe('a Type1C simple font', () => {
  it.each([
    ['WinAnsiEncoding', '/Encoding/WinAnsiEncoding', [1, 2, 3, 0]],
    ['MacRomanEncoding', '/Encoding/MacRomanEncoding', [1, 2, 3, 0]],
    ['an encoding dictionary over WinAnsiEncoding', '/Encoding<</BaseEncoding/WinAnsiEncoding/Differences[65/C]>>', [3, 2, 3, 0]],
  ] as const)('selects each code by its glyph name through the charset under %s', (_, encoding, expected) => {
    const bytes = cffTable({ glyphs: NAMED_GLYPHS, keying: { kind: 'name', encoding: ROTATED } });
    expect(outlinesOf(simpleFont('Type1', encoding), type1C(bytes), 'ABCD')).toStrictEqual(expected.map(glyph => CFF_OUTLINES[glyph]));
  });

  it.each([
    ['no Encoding, format 0 with a supplement', '', 0, [0x43, 0x41, 0x42], [[0x5a, 34]], 'ABCZ', [2, 3, 1, 1]],
    ['no Encoding, format 1 with a supplement', '', 1, [0x61, 0x62, 0x63], [[0x7a, 35]], 'bcaz', [2, 3, 1, 2]],
    ['an Encoding name that is not predefined', '/Encoding/StandardEncoding', 0, [0x43, 0x41, 0x42], [], 'ABC', [2, 3, 1]],
  ] as const)('selects each code through the built-in encoding under %s', (_, encoding, encodingFormat, builtIn, supplements, shown, expected) => {
    const bytes = cffTable({ glyphs: NAMED_GLYPHS, keying: { kind: 'name', encoding: builtIn, encodingFormat, supplements } });
    expect(outlinesOf(simpleFont('Type1', encoding), type1C(bytes), shown)).toStrictEqual(expected.map(glyph => CFF_OUTLINES[glyph]));
  });

  it('selects the codes Differences lists by name and every other code through the built-in encoding, under a dictionary without BaseEncoding', () => {
    const bytes = cffTable({ glyphs: NAMED_GLYPHS, keying: { kind: 'name', encoding: ROTATED } });
    // 0x41 is outside Differences, so the built-in encoding's B; 0x42 and 0x43 are named A and B; 0x44 is in neither.
    expect(outlinesOf(simpleFont('Type1', '/Encoding<</Differences[66/A/B]>>'), type1C(bytes), 'ABCD')).toStrictEqual([
      CFF_OUTLINES[2],
      CFF_OUTLINES[1],
      CFF_OUTLINES[2],
      CFF_OUTLINES[0],
    ]);
  });
});

// Four TrueType glyphs, glyph 2 a quadratic curve through an off-curve point.
const TRUE_TYPE_GLYPHS = [
  { advance: 100, box: BOXES[0] },
  { advance: 500, box: BOXES[1] },
  {
    advance: 300,
    box: [0, 0, 200, 200],
    contours: [
      [
        [0, 0, true],
        [100, 200, false],
        [200, 0, true],
      ],
    ],
  },
  { advance: 400, box: BOXES[3] },
] as const satisfies Array<SyntheticGlyph>;

// The TrueType glyphs at 1,000 units per em, by glyph index.
const TRUE_TYPE_OUTLINES = [
  outline(0, trueTypeBox(0, 0, 50, 60), 100),
  outline(1, trueTypeBox(10, 0, 110, 100), 500),
  outline(2, path([MOVE, QUADRATIC, CLOSE], [0, 0, 100, 200, 200, 0]), 300),
  outline(3, trueTypeBox(20, 20, 40, 90), 400),
] as const;

describe('an OpenType program in FontFile3', () => {
  it('draws CFF outlines scaled by the Top DICT FontMatrix of a font of 2,000 units per em', () => {
    const bytes = syntheticCff({ name: 'Test', glyphs: NAMED_GLYPHS, characters: [], unitsPerEm: 2000, keying: { kind: 'name', encoding: ROTATED } });
    expect(outlinesOf(simpleFont('Type1', '/Encoding/WinAnsiEncoding'), embedded(32, 'FontFile3', '/Subtype/OpenType', bytes), 'ABCD')).toStrictEqual([
      outline(1, cffBox(5, 0, 55, 50), 250),
      outline(2, cffBox(0, 5, 100, 15), 150),
      outline(3, cffBox(10, 10, 20, 45), 200),
      outline(0, cffBox(0, 0, 25, 30), 50),
    ]);
  });

  it('draws glyf outlines scaled by 1000 / unitsPerEm, keeping quadratic curves', () => {
    const bytes = syntheticTrueType({
      name: 'Test',
      glyphs: TRUE_TYPE_GLYPHS,
      characters: [
        [0x41, 2],
        [0x42, 3],
        [0x43, 1],
      ],
      unitsPerEm: 500,
    });
    expect(outlinesOf(simpleFont('TrueType', '/Encoding/WinAnsiEncoding'), embedded(32, 'FontFile3', '/Subtype/OpenType', bytes), 'ABCD')).toStrictEqual([
      outline(2, path([MOVE, QUADRATIC, CLOSE], [0, 0, 200, 400, 400, 0]), 600),
      outline(3, trueTypeBox(40, 40, 80, 180), 800),
      outline(1, trueTypeBox(20, 0, 220, 200), 1000),
      outline(0, trueTypeBox(0, 0, 100, 120), 200),
    ]);
  });
});

const cidFont = (map: string): string => `/Subtype/CIDFontType2/DW 1000${map}`;

const fontFile2 = (flags: number, bytes: Uint8Array): ReadonlyArray<TestObject> => embedded(flags, 'FontFile2', '', bytes);

describe('a FontFile2 TrueType simple font', () => {
  it('selects by glyph name through the (3, 1) subtable in a nonsymbolic font with WinAnsiEncoding', () => {
    // WinAnsiEncoding names code 0x80 Euro, U+20AC; the subtable maps U+0080 itself to another glyph.
    const bytes = syntheticTrueType({
      name: 'Test',
      glyphs: TRUE_TYPE_GLYPHS,
      characters: [
        [0x41, 3],
        [0x20_ac, 1],
        [0x80, 2],
      ],
      unitsPerEm: 2000,
    });
    expect(outlinesOf(simpleFont('TrueType', '/Encoding/WinAnsiEncoding'), fontFile2(32, bytes), Uint8Array.of(0x41, 0x80, 0x44))).toStrictEqual([
      outline(3, trueTypeBox(10, 10, 20, 45), 200),
      outline(1, trueTypeBox(5, 0, 55, 50), 250),
      outline(0, trueTypeBox(0, 0, 25, 30), 50),
    ]);
  });

  it('selects by code through the (3, 0) subtable in a symbolic font, from 0x0000 before 0xF000', () => {
    const bytes = syntheticTrueType({
      name: 'Test',
      glyphs: TRUE_TYPE_GLYPHS,
      characters: [],
      cmapSubtables: [
        {
          platform: 3,
          encoding: 0,
          format: 4,
          mappings: [
            [0x42, 3],
            [0xf0_41, 2],
            [0xf0_42, 1],
          ],
        },
      ],
    });
    expect(outlinesOf(simpleFont('TrueType'), fontFile2(4, bytes), 'ABC')).toStrictEqual([TRUE_TYPE_OUTLINES[2], TRUE_TYPE_OUTLINES[3], TRUE_TYPE_OUTLINES[0]]);
  });

  it('selects by the post names when no cmap subtable maps the glyph name', () => {
    const bytes = syntheticTrueType({ name: 'Test', glyphs: TRUE_TYPE_GLYPHS, characters: [], cmapSubtables: [], post: { names: [0, 'bar', 'foo', 'baz'] } });
    expect(outlinesOf(simpleFont('TrueType', '/Encoding<</Differences[65/foo/bar/qux]>>'), fontFile2(32, bytes), 'ABC')).toStrictEqual([
      TRUE_TYPE_OUTLINES[2],
      TRUE_TYPE_OUTLINES[1],
      TRUE_TYPE_OUTLINES[0],
    ]);
  });

  it.each([
    ['the Symbolic flag, its WinAnsiEncoding ignored, by code', 4, '/Encoding/WinAnsiEncoding', 1],
    ['neither flag nor an Encoding, by code', 0, '', 1],
    ['the Nonsymbolic flag without an Encoding, by name', 32, '', 3],
    ['WinAnsiEncoding without either flag, by name', 0, '/Encoding/WinAnsiEncoding', 3],
  ] as const)('selects a font with %s', (_, flags, encoding, glyph) => {
    // The (3, 0) subtable maps code 0x41 to glyph 1 and the (3, 1) subtable maps U+0041, A, to glyph 3.
    const bytes = syntheticTrueType({
      name: 'Test',
      glyphs: TRUE_TYPE_GLYPHS,
      characters: [],
      cmapSubtables: [
        { platform: 3, encoding: 0, format: 4, mappings: [[0x41, 1]] },
        { platform: 3, encoding: 1, format: 4, mappings: [[0x41, 3]] },
      ],
    });
    expect(outlinesOf(simpleFont('TrueType', encoding), fontFile2(flags, bytes), 'A')).toStrictEqual([TRUE_TYPE_OUTLINES[glyph]]);
  });
});

describe('a Type 0 font with a CIDFontType2 descendant', () => {
  const bytes = syntheticTrueType({ name: 'Test', glyphs: TRUE_TYPE_GLYPHS, characters: [] });

  it('takes the CID as the glyph index under CIDToGIDMap Identity', () => {
    expect(outlinesOf(type0Font('/Identity-H', cidFont('/CIDToGIDMap/Identity')), fontFile2(4, bytes), codes(1, 2, 3, 4))).toStrictEqual([
      TRUE_TYPE_OUTLINES[1],
      TRUE_TYPE_OUTLINES[2],
      TRUE_TYPE_OUTLINES[3],
      TRUE_TYPE_OUTLINES[0],
    ]);
  });

  it('takes the glyph index a CIDToGIDMap stream gives the CID', () => {
    const map: TestObject = { number: 13, body: streamBody('/Filter/ASCIIHexDecode', '0000000300010002>') };
    expect(outlinesOf(type0Font('/Identity-H', cidFont('/CIDToGIDMap 13 0 R')), [...fontFile2(4, bytes), map], codes(1, 2, 3))).toStrictEqual([
      TRUE_TYPE_OUTLINES[3],
      TRUE_TYPE_OUTLINES[1],
      TRUE_TYPE_OUTLINES[2],
    ]);
  });
});

describe('a Type 3 font', () => {
  it('gives type3 for every glyph', () => {
    const font =
      '<</Type/Font/Subtype/Type3/FontBBox[0 0 750 750]/FontMatrix[0.001 0 0 0.001 0 0]/CharProcs<</a 12 0 R>>/Encoding<</Differences[97/a]>>/FirstChar 97/LastChar 98/Widths[500 250]>>';
    expect(outlinesOf(font, [{ number: 12, body: streamBody('', '0 0 m 10 10 l S') }], 'ab')).toStrictEqual([{ kind: 'type3' }, { kind: 'type3' }]);
  });
});

describe('cannot-draw', () => {
  const named = cffTable({ glyphs: NAMED_GLYPHS, keying: { kind: 'name', encoding: ROTATED } });

  it.each([
    ['no embedded program', descriptor(32, ''), [], 'not-embedded'],
    ['a FontFile Type 1 program', descriptor(32, '/FontFile 12 0 R'), [program('', latin1Bytes('%!PS-AdobeFont-1.0'))], 'type1'],
    [
      'a FontFile3 Subtype other than Type1C, CIDFontType0C and OpenType',
      descriptor(32, '/FontFile3 12 0 R'),
      [program('/Subtype/Type1', named)],
      'unsupported-program',
    ],
    ['a FontFile3 without a Subtype', descriptor(32, '/FontFile3 12 0 R'), [program('', named)], 'unsupported-program'],
    ['a bare CFF2 program', descriptor(32, '/FontFile3 12 0 R'), [program('/Subtype/Type1C', Uint8Array.of(2, 0, 5, 0, 0))], 'cff2'],
  ] as const)('gives the reason for %s, with the advance from the widths', (_, fontDescriptor, objects, reason) => {
    expect(outlinesOf(simpleFont('Type1', WIDTHS), [fontDescriptor, ...objects], 'AB').map(summary)).toStrictEqual([
      cannotDraw(reason, 500),
      cannotDraw(reason, 250),
    ]);
  });

  it('gives cff2 for an OpenType program with a CFF2 table and no CFF or glyf table', () => {
    const options = { name: 'Test', glyphs: CFF_GLYPHS, characters: [] };
    const bytes = syntheticSfnt(
      [...syntheticFontTables(options, 'cff', false), ['CFF2', [2, 0, 5, 0, 0]], ['maxp', [...u32(0x00_00_50_00), ...u16(CFF_GLYPHS.length)]]],
      'cff',
    );
    expect(outlinesOf(simpleFont('Type1', WIDTHS), embedded(32, 'FontFile3', '/Subtype/OpenType', bytes), 'AB').map(summary)).toStrictEqual([
      cannotDraw('cff2', 500),
      cannotDraw('cff2', 250),
    ]);
  });

  it('gives unsupported-program for a predefined Expert charset read through the built-in encoding', () => {
    const bytes = cffTable({ glyphs: NAMED_GLYPHS, predefinedCharset: 1 });
    expect(outlinesOf(simpleFont('Type1', WIDTHS), type1C(bytes), 'AB').map(summary)).toStrictEqual([
      cannotDraw('unsupported-program', 500),
      cannotDraw('unsupported-program', 250),
    ]);
  });

  it('gives unsupported-program for a predefined Expert charset read through glyph names', () => {
    const bytes = cffTable({ glyphs: NAMED_GLYPHS, predefinedCharset: 1 });
    expect(outlinesOf(simpleFont('Type1', `/Encoding/WinAnsiEncoding${WIDTHS}`), type1C(bytes), 'AB').map(summary)).toStrictEqual([
      cannotDraw('unsupported-program', 500),
      cannotDraw('unsupported-program', 250),
    ]);
  });

  it('gives damaged with the offset in the program for a program that cannot be read', () => {
    // The Name INDEX, which must hold one name, starts after a header of 6 bytes.
    const bytes = cffTable({ glyphs: NAMED_GLYPHS, malformed: 'two-names', headerSize: 6 });
    expect(outlinesOf(simpleFont('Type1', WIDTHS), type1C(bytes), 'AB').map(summary)).toStrictEqual([
      cannotDraw('damaged', 500, 6),
      cannotDraw('damaged', 250, 6),
    ]);
  });

  it('gives damaged with the offset of the charstring operator for a glyph that cannot be read, and draws the others', () => {
    // Operator 2 is reserved (Adobe Technical Note #5177, Appendix A). It is the second byte of glyph 1, after .notdef's single endchar byte and the CharStrings INDEX header: a count of 2 bytes, an offSize byte and 4 one-byte offsets.
    const table = syntheticCffTable({
      name: 'Test',
      characters: [],
      glyphs: [
        { advance: 0, data: [14] },
        { advance: 0, sid: 34, data: [...dictNumber(10), 2] },
        { advance: 0, sid: 35, data: [...dictNumber(250), ...dictNumber(0), ...dictNumber(0), 21, ...dictNumber(5), ...dictNumber(5), 5, 14] },
      ],
      keying: { kind: 'name', encoding: [0x41, 0x42] },
    });
    expect(outlinesOf(simpleFont('Type1', WIDTHS), type1C(table.bytes), 'AB').map(summary)).toStrictEqual([
      cannotDraw('damaged', 500, table.layout.charStrings + 9),
      outline(2, path([MOVE, LINE, CLOSE], [0, 0, 5, 5]), 250),
    ]);
  });

  it('gives damaged with the offset in the glyf table for a glyf entry that cannot be read, and draws the others', () => {
    // Glyph 1's entry follows .notdef's rectangle of 34 bytes padded to 36, and holds only the 10-byte header of a glyph with one contour, so its contour ends at offset 46 run past it.
    const bytes = syntheticTrueType({
      name: 'Test',
      glyphs: [TRUE_TYPE_GLYPHS[0], { advance: 500, data: [0, 1, 0, 0, 0, 0, 0, 10, 0, 10] }, TRUE_TYPE_GLYPHS[2]],
      characters: [
        [0x41, 1],
        [0x42, 2],
      ],
    });
    expect(outlinesOf(simpleFont('TrueType', `/Encoding/WinAnsiEncoding${WIDTHS}`), fontFile2(32, bytes), 'AB').map(summary)).toStrictEqual([
      cannotDraw('damaged', 500, 46),
      TRUE_TYPE_OUTLINES[2],
    ]);
  });

  it('gives cid-unknown, with no advance, for a code whose CID only an unsupplied predefined CMap could give', () => {
    const cmap: TestObject = {
      number: 13,
      body: streamBody('/Type/CMap', '/UniJIS-UTF16-H usecmap 1 begincodespacerange <0000> <FFFF> endcodespacerange 1 begincidchar <0041> 5 endcidchar'),
    };
    const results = outlinesOf(type0Font('13 0 R', `${CID_FONT_TYPE0}/W[5[500]]`), [...cidFontType0C(cidKeyed(0)), cmap], codes(0x41, 0x42));
    expect(results.map(summary)).toStrictEqual([CID_OUTLINES[1], cannotDraw('cid-unknown', undefined)]);
  });
});

describe('the cache', () => {
  const bytes = cffTable({ glyphs: NAMED_GLYPHS, keying: { kind: 'name', encoding: ROTATED } });

  it('keeps each result under the font key and glyph index, and returns it on the next call without reading the glyph again', () => {
    const loaded = load(simpleFont('Type1', '/Encoding/WinAnsiEncoding'), type1C(bytes));
    const cache = new GlyphOutlineCache();
    const outlines = inOperation(() => fontOutlines(loaded.source, loaded.font, cache));
    const [a, b] = glyphsOf(loaded.font, latin1Bytes('AB'));
    if (a === undefined || b === undefined) {
      throw new Error('the string has two codes');
    }
    const first = inOperation(() => outlines.outline(a));
    const size = cache.size;
    expect([first, cache.get('10.0', 1)]).toStrictEqual([CFF_OUTLINES[1], first]);
    expect(inOperation(() => outlines.outline(a))).toBe(first);
    expect(cache.size).toBe(size);
    // A result placed in the cache for glyph 2 is what the next call for B returns.
    const placed = outline(2, cffBox(1, 2, 3, 4), 7);
    cache.set('10.0', 2, placed);
    expect(inOperation(() => outlines.outline(b))).toBe(placed);
  });

  it('gives a cannot-draw result taken from the cache the advance of the code asked for', () => {
    // Codes 0x41 and 0x42 both select glyph 1, the second through a supplement, and the widths give them 500 and 250.
    // Glyph 1's reserved operator 2 follows the CharStrings INDEX header (a count of 2 bytes, an offSize byte and 3 one-byte offsets), .notdef's endchar and one operand byte.
    const damaged = syntheticCffTable({
      name: 'Test',
      characters: [],
      glyphs: [
        { advance: 0, data: [14] },
        { advance: 0, sid: 34, data: [...dictNumber(10), 2] },
      ],
      keying: { kind: 'name', encoding: [0x41], supplements: [[0x42, 34]] },
    });
    const loaded = load(simpleFont('Type1', WIDTHS), type1C(damaged.bytes));
    const cache = new GlyphOutlineCache();
    const outlines = inOperation(() => fontOutlines(loaded.source, loaded.font, cache));
    const [a, b] = glyphsOf(loaded.font, latin1Bytes('AB'));
    if (a === undefined || b === undefined) {
      throw new Error('the string has two codes');
    }
    const first = inOperation(() => outlines.outline(a));
    const size = cache.size;
    const second = inOperation(() => outlines.outline(b));
    expect([summary(first), summary(second), cache.size]).toStrictEqual([
      cannotDraw('damaged', 500, damaged.layout.charStrings + 8),
      cannotDraw('damaged', 250, damaged.layout.charStrings + 8),
      size,
    ]);
    // A cannot-draw result placed in the cache for glyph 1 comes back with the advance of the code asked for.
    cache.set('10.0', 1, { kind: 'cannot-draw', reason: 'damaged', detail: 'placed', offset: 3, advance: 1 });
    expect(inOperation(() => outlines.outline(b))).toStrictEqual({ kind: 'cannot-draw', reason: 'damaged', detail: 'placed', offset: 3, advance: 250 });
  });
});
