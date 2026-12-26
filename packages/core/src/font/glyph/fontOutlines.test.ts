import type { DocumentInternals } from '../../document/documentInternals.ts';
import type { LoadOptions } from '../../document/loadDocument.ts';
import type { PdfDirectObject } from '../../object/pdfObject.ts';
import type { TestObject } from '../../testing/pdfBuilder.ts';
import type { SyntheticCffGlyph, SyntheticCffOptions } from '../../testing/syntheticCff.ts';
import type { SyntheticGlyph } from '../../testing/syntheticTrueType.ts';
import type { OutlineFont } from '../drawFont.ts';
import type { FontGlyph, FontModel } from '../fontModel.ts';
import type { CannotDrawErrorReason, CannotDrawReason, FontOutlines, GlyphOutlineResult, ProgramStatus } from './fontOutlines.ts';
import type { MissingFontReason } from './fontProvider.ts';
import type { GlyphPath, OutlineWork } from './glyphPath.ts';

import { describe, expect, it } from 'vitest';

import { internalsOf } from '../../document/documentInternals.ts';
import { ResourceLimitError } from '../../error/resourceLimitError.ts';
import { pdfName, pdfReference } from '../../object/pdfObject.ts';
import { currentMeter, operationBudgets, withBudgets } from '../../operation/operation.ts';
import { inOperation } from '../../testing/inOperation.ts';
import { latin1Bytes, latin1Text, streamBody } from '../../testing/pdfBuilder.ts';
import { charstringPowerOfTwo, dictNumber, syntheticCff, syntheticCffTable } from '../../testing/syntheticCff.ts';
import { i16, syntheticFontTables, syntheticSfnt, syntheticTrueType, u16, u32 } from '../../testing/syntheticTrueType.ts';
import { loadMisplaced } from '../../testing/unreadableContent.ts';
import { outlineFont } from '../drawFont.ts';
import { FontCache } from '../fontCache.ts';
import { fontDocument } from '../testing/fontDocument.ts';
import { cmapTable, format4 } from '../trueType/cmapTableFixture.ts';
import { findTable } from '../trueType/sfnt.ts';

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

const fontOf = (source: DocumentInternals): FontModel =>
  inOperation(() => new FontCache(source, undefined, 'least-recently-used').font(pdfReference(10, 0), '10.0'));

const load = (font: string, objects: ReadonlyArray<TestObject>, options: LoadOptions = {}): Loaded => {
  const source = fontDocument([{ number: 10, body: font }, ...objects], options);
  return { source, font: fontOf(source) };
};

// As `load`, with the cross-reference entries of `misplaced` pointing one byte past their objects, so that each fails where it is read with `xref-entry-offset` (ISO 32000-1:2008, 7.5.4).
const loadMisplacedFont = (font: string, objects: ReadonlyArray<TestObject>, misplaced: ReadonlyArray<number>): Loaded => {
  const source = internalsOf(
    loadMisplaced(
      [
        {
          xref: 'classic',
          objects: [
            { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
            { number: 2, body: '<</Type/Pages/Kids[]/Count 0>>' },
            { number: 10, body: font },
            ...objects,
          ],
          trailer: '/Root 1 0 R',
        },
      ],
      misplaced,
    ),
  );
  if (source === undefined) {
    throw new Error('the document has no internals');
  }
  return { source, font: fontOf(source) };
};

const glyphsOf = (font: FontModel, shown: Uint8Array): ReadonlyArray<FontGlyph> => {
  const result = inOperation(() => font.glyphs(shown, Number.POSITIVE_INFINITY, { checks: 0 }));
  if (result.kind !== 'glyphs') {
    throw new Error(`the string does not split: ${result.kind}`);
  }
  return result.glyphs;
};

// The two glyphs of a string of two codes.
const pairOf = (glyphs: ReadonlyArray<FontGlyph>): readonly [FontGlyph, FontGlyph] => {
  const [first, second] = glyphs;
  if (first === undefined || second === undefined || glyphs.length !== 2) {
    throw new Error('the string does not have two codes');
  }
  return [first, second];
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
  const outlines = inOperation(() => fontOutlines(loaded.source, outlineFont(loaded.font), cache));
  return glyphsOf(loaded.font, bytesOf(shown)).map(glyph => inOperation(() => outlines.outline(glyph)));
};

// A result with its cannot-draw detail, which is prose, left out.
type Summary =
  | Exclude<GlyphOutlineResult, { readonly kind: 'cannot-draw' }>
  | {
      readonly kind: 'cannot-draw';
      readonly reason: CannotDrawReason;
      readonly offset: number | undefined;
      readonly pdfWidth: number | undefined;
      readonly errorReason?: CannotDrawErrorReason;
    };

// The errorReason entry of a result, none when it has none.
const errorReasonEntry = (errorReason: CannotDrawErrorReason | undefined): { readonly errorReason?: CannotDrawErrorReason } =>
  errorReason === undefined ? {} : { errorReason };

const summary = (result: GlyphOutlineResult): Summary =>
  result.kind === 'cannot-draw'
    ? { kind: result.kind, reason: result.reason, offset: result.offset, pdfWidth: result.pdfWidth, ...errorReasonEntry(result.errorReason) }
    : result;

const cannotDraw = (reason: CannotDrawReason, pdfWidth: number | undefined, offset?: number, errorReason?: CannotDrawErrorReason): Summary => ({
  kind: 'cannot-draw',
  reason,
  offset,
  pdfWidth,
  ...errorReasonEntry(errorReason),
});

const path = (verbs: ReadonlyArray<number>, points: ReadonlyArray<number>): GlyphPath => ({ verbs: Uint8Array.from(verbs), points: Float64Array.from(points) });

// The rectangle syntheticCffTable draws for a box: from the lower left corner counterclockwise, back to it with a fourth line.
const cffBox = (x0: number, y0: number, x1: number, y1: number): GlyphPath =>
  path([MOVE, LINE, LINE, LINE, LINE, CLOSE], [x0, y0, x1, y0, x1, y1, x0, y1, x0, y0]);

// The rectangle syntheticTrueType writes for a box: four on-curve points from the lower left corner clockwise, closed back to it.
const trueTypeBox = (x0: number, y0: number, x1: number, y1: number): GlyphPath => path([MOVE, LINE, LINE, LINE, CLOSE], [x0, y0, x0, y1, x1, y1, x1, y0]);

type Outline = Extract<GlyphOutlineResult, { readonly kind: 'outline' }>;

const outline = (glyph: number, glyphPath: GlyphPath, programAdvance: number | undefined, pdfWidth?: number): Outline => ({
  kind: 'outline',
  glyph,
  path: glyphPath,
  programAdvance,
  pdfWidth,
});

const pathOf = (result: GlyphOutlineResult): GlyphPath => {
  if (result.kind !== 'outline') {
    throw new Error(`the result is ${result.kind}, not an outline`);
  }
  return result.path;
};

// An outline as a font whose dictionary gives every code the width `pdfWidth` draws it.
const widthOf = (result: Outline, pdfWidth: number): Outline => ({ ...result, pdfWidth });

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
    expect(outlinesOf(type0Font('/Identity-H', CID_FONT_TYPE0), cidFontType0C(cidKeyed(format)), codes(9, 5, 6, 7))).toStrictEqual(
      [CID_OUTLINES[3], CID_OUTLINES[1], CID_OUTLINES[2], CID_OUTLINES[0]].map(result => widthOf(result, 1000)),
    );
  });

  it('takes the CIDs an embedded CMap stream gives the codes', () => {
    const cmap: TestObject = {
      number: 13,
      body: streamBody('/Type/CMap', '1 begincodespacerange <00> <FF> endcodespacerange 3 begincidchar <41> 6 <42> 9 <43> 5 endcidchar'),
    };
    expect(outlinesOf(type0Font('13 0 R', CID_FONT_TYPE0), [...cidFontType0C(cidKeyed(2)), cmap], 'ABCD')).toStrictEqual(
      [CID_OUTLINES[2], CID_OUTLINES[3], CID_OUTLINES[1], CID_OUTLINES[0]].map(result => widthOf(result, 1000)),
    );
  });

  it('takes the CID as the glyph index of a name-keyed program, not as a SID through its charset', () => {
    // The charset gives glyph 1 SID 2 and glyph 2 SID 1, so a lookup through it swaps CIDs 1 and 2.
    const bytes = cffTable({ glyphs: [CFF_GLYPHS[0], { ...CFF_GLYPHS[1], sid: 2 }, { ...CFF_GLYPHS[2], sid: 1 }, { ...CFF_GLYPHS[3], sid: 3 }] });
    expect(outlinesOf(type0Font('/Identity-H', CID_FONT_TYPE0), cidFontType0C(bytes), codes(1, 2, 3, 4))).toStrictEqual(
      [CFF_OUTLINES[1], CFF_OUTLINES[2], CFF_OUTLINES[3], CFF_OUTLINES[0]].map(result => widthOf(result, 1000)),
    );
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

  it.each([
    [3, 10, 12],
    [0, 6, 12],
    [0, 4, 12],
    [0, 3, 4],
    [0, 2, 6],
    [0, 1, 4],
    [0, 0, 4],
  ] as const)(
    'selects through a (%i, %i) Unicode subtable alone, in a nonsymbolic font by name and in a symbolic one by code',
    (platform, encoding, format) => {
      // WinAnsiEncoding names code 0x82 quotesinglbase, U+201A, which the subtable maps; the symbolic font takes 0x82 itself.
      const bytes = syntheticTrueType({
        name: 'Test',
        glyphs: TRUE_TYPE_GLYPHS,
        characters: [],
        cmapSubtables: [
          {
            platform,
            encoding,
            format,
            mappings:
              format === 6
                ? [[0x82, 1]]
                : [
                    [0x82, 1],
                    [0x20_1a, 2],
                  ],
          },
        ],
      });
      const nonsymbolic = outlinesOf(simpleFont('TrueType', '/Encoding/WinAnsiEncoding'), fontFile2(32, bytes), Uint8Array.of(0x82));
      expect(nonsymbolic).toStrictEqual([TRUE_TYPE_OUTLINES[format === 6 ? 1 : 2]]);
      expect(outlinesOf(simpleFont('TrueType'), fontFile2(4, bytes), Uint8Array.of(0x82))).toStrictEqual([TRUE_TYPE_OUTLINES[1]]);
    },
  );

  it('prefers the (3, 1) subtable to the other Unicode subtables, and among those (3, 10), then (0, 4) and (0, 3)', () => {
    const subtables = [
      { platform: 0, encoding: 3, format: 4, mappings: [[0x41, 1]] },
      { platform: 0, encoding: 4, format: 12, mappings: [[0x41, 2]] },
      { platform: 3, encoding: 10, format: 12, mappings: [[0x41, 3]] },
      // It maps B alone, so that a font with it gives A nothing.
      { platform: 3, encoding: 1, format: 4, mappings: [[0x42, 1]] },
    ] as const;
    const drawn = [1, 2, 3, 4].map(count => {
      const bytes = syntheticTrueType({ name: 'Test', glyphs: TRUE_TYPE_GLYPHS, characters: [], cmapSubtables: subtables.slice(0, count) });
      return outlinesOf(simpleFont('TrueType', '/Encoding/WinAnsiEncoding'), fontFile2(32, bytes), 'A')[0];
    });
    expect(drawn).toStrictEqual([TRUE_TYPE_OUTLINES[1], TRUE_TYPE_OUTLINES[2], TRUE_TYPE_OUTLINES[3], TRUE_TYPE_OUTLINES[0]]);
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

  describe('for a code that selects no glyph', () => {
    // Each subtable that can be read maps B, code 0x42, to glyph 2 and nothing else; an odd segCountX2, 6 bytes into a format 4 subtable, cannot be read.
    const readable = format4([{ start: 0x42, end: 0x42, delta: -0x40 }]);
    const damaged = readable.with(7, 3);
    const NOTDEF = TRUE_TYPE_OUTLINES[0];
    const invalid = cannotDraw('damaged', undefined, undefined, 'font-invalid');
    const truncated = cannotDraw('damaged', undefined, undefined, 'font-truncated');

    it.each([
      [
        'a damaged (3, 1) subtable beside a (1, 0) one',
        32,
        cmapTable([
          [1, 0, readable],
          [3, 1, damaged],
        ]),
        [invalid, TRUE_TYPE_OUTLINES[2]],
      ],
      [
        'a damaged (3, 1) subtable beside another Unicode one',
        32,
        cmapTable([
          [0, 3, readable],
          [3, 1, damaged],
        ]),
        [NOTDEF, TRUE_TYPE_OUTLINES[2]],
      ],
      [
        'a damaged (1, 0) subtable beside a (3, 1) one',
        32,
        cmapTable([
          [1, 0, damaged],
          [3, 1, readable],
        ]),
        [NOTDEF, TRUE_TYPE_OUTLINES[2]],
      ],
      [
        'a damaged (3, 0) subtable beside a (1, 0) one',
        4,
        cmapTable([
          [1, 0, readable],
          [3, 0, damaged],
        ]),
        [invalid, TRUE_TYPE_OUTLINES[2]],
      ],
      ['a damaged (1, 0) subtable alone', 32, cmapTable([[1, 0, damaged]]), [invalid, invalid]],
      ['a cmap table cut inside its header', 32, [0, 0, 0], [truncated, truncated]],
      ['no subtable that is read', 32, cmapTable([]), [cannotDraw('unsupported-program', undefined), cannotDraw('unsupported-program', undefined)]],
    ] as const)('gives damage that hides the glyph, no subtable to read or .notdef, under %s', (_, flags, cmap, expected) => {
      const whole = syntheticTrueType({ name: 'Test', glyphs: TRUE_TYPE_GLYPHS, characters: [] });
      const tables = ['head', 'hhea', 'hmtx', 'maxp', 'loca', 'glyf'].map((tag): readonly [string, Array<number>] => [tag, [...(findTable(whole, tag) ?? [])]]);
      const bytes = syntheticSfnt([...tables, ['cmap', [...cmap]]], 'truetype');
      expect(outlinesOf(simpleFont('TrueType', '/Encoding/WinAnsiEncoding'), fontFile2(flags, bytes), 'AB').map(summary)).toStrictEqual(expected);
    });
  });
});

describe('a Type 0 font with a CIDFontType2 descendant', () => {
  const bytes = syntheticTrueType({ name: 'Test', glyphs: TRUE_TYPE_GLYPHS, characters: [] });

  it('takes the CID as the glyph index under CIDToGIDMap Identity', () => {
    expect(outlinesOf(type0Font('/Identity-H', cidFont('/CIDToGIDMap/Identity')), fontFile2(4, bytes), codes(1, 2, 3, 4))).toStrictEqual(
      [TRUE_TYPE_OUTLINES[1], TRUE_TYPE_OUTLINES[2], TRUE_TYPE_OUTLINES[3], TRUE_TYPE_OUTLINES[0]].map(result => widthOf(result, 1000)),
    );
  });

  it('takes the glyph index a CIDToGIDMap stream gives the CID', () => {
    const map: TestObject = { number: 13, body: streamBody('/Filter/ASCIIHexDecode', '0000000300010002>') };
    expect(outlinesOf(type0Font('/Identity-H', cidFont('/CIDToGIDMap 13 0 R')), [...fontFile2(4, bytes), map], codes(1, 2, 3))).toStrictEqual(
      [TRUE_TYPE_OUTLINES[3], TRUE_TYPE_OUTLINES[1], TRUE_TYPE_OUTLINES[2]].map(result => widthOf(result, 1000)),
    );
  });
});

describe('a Type 3 font', () => {
  it('gives type3 for every glyph', () => {
    const font =
      '<</Type/Font/Subtype/Type3/FontBBox[0 0 750 750]/FontMatrix[0.001 0 0 0.001 0 0]/CharProcs<</a 12 0 R>>/Encoding<</Differences[97/a]>>/FirstChar 97/LastChar 98/Widths[500 250]>>';
    expect(outlinesOf(font, [{ number: 12, body: streamBody('', '0 0 m 10 10 l S') }], 'ab')).toStrictEqual([{ kind: 'type3' }, { kind: 'type3' }]);
  });
});

const TYPE1 = latin1Bytes('%!PS-AdobeFont-1.0');

describe('cannot-draw', () => {
  it.each([
    ['no embedded program', descriptor(32, ''), [], 'not-embedded', undefined],
    ['a FontFile Type 1 program', descriptor(32, '/FontFile 12 0 R'), [program('', TYPE1)], 'type1', undefined],
    [
      'a FontFile3 Subtype other than Type1C, CIDFontType0C and OpenType over a program that is neither an sfnt nor CFF',
      descriptor(32, '/FontFile3 12 0 R'),
      [program('/Subtype/Type1', TYPE1)],
      'unsupported-program',
      undefined,
    ],
    ['such a FontFile3 without a Subtype', descriptor(32, '/FontFile3 12 0 R'), [program('', TYPE1)], 'unsupported-program', undefined],
    ['a bare CFF2 program', descriptor(32, '/FontFile3 12 0 R'), [program('/Subtype/Type1C', Uint8Array.of(2, 0, 5, 0, 0))], 'cff2', 'font-cff2'],
    [
      'a synthetic CFF font',
      descriptor(32, '/FontFile3 12 0 R'),
      [program('/Subtype/Type1C', cffTable({ glyphs: NAMED_GLYPHS, extraDict: { top: [139, 12, 20] } }))],
      'unsupported-program',
      'font-cff-synthetic',
    ],
  ] as const)(
    'gives the reason for %s, with the width from the font dictionary and the reason of the error behind it',
    (_, fontDescriptor, objects, reason, errorReason) => {
      expect(outlinesOf(simpleFont('Type1', WIDTHS), [fontDescriptor, ...objects], 'AB').map(summary)).toStrictEqual([
        cannotDraw(reason, 500, undefined, errorReason),
        cannotDraw(reason, 250, undefined, errorReason),
      ]);
    },
  );

  it('gives damaged for a glyph whose Font DICT FontMatrix, with the Top DICT one, maps its finite outline past what a double holds, and the outline of one under another Font DICT', () => {
    // [10^305 10^305 −10^305 10^305 0 0] maps x = 200 to infinity and adds −infinity for y = 10, giving NaN, once glyph space takes 1,000 units to the text space unit (ISO 32000-1:2008, 9.2.4).
    const bytes = cffTable({
      glyphs: [CFF_GLYPHS[0], { ...CFF_GLYPHS[1], cid: 5 }, { ...CFF_GLYPHS[2], cid: 6, fd: 1 }],
      keying: { kind: 'cid', fontDicts: [{}, { fontMatrix: [1e305, 1e305, -1e305, 1e305, 0, 0] }] },
    });
    expect(outlinesOf(type0Font('/Identity-H', CID_FONT_TYPE0), cidFontType0C(bytes), codes(5, 6)).map(summary)).toStrictEqual([
      widthOf(CID_OUTLINES[1], 1000),
      cannotDraw('damaged', 1000),
    ]);
  });

  it('gives damaged for a seac glyph whose accent offset moves the accent past what a double holds, and the outline of its base glyph', () => {
    // A's endchar places C, which starts at x = 2^1023, 2^1023 further right (Adobe Technical Note #5177, Appendix C), over B, codes 66 and 67 of StandardEncoding.
    const half = charstringPowerOfTwo(1023);
    const bytes = cffTable({
      glyphs: [
        CFF_GLYPHS[0],
        { advance: 500, sid: 34, data: [...half, ...[0, 66, 67].flatMap(dictNumber), 14] },
        { ...CFF_GLYPHS[2], sid: 35 },
        { advance: 400, sid: 36, data: [...half, ...dictNumber(0), 21, ...[0, 100].flatMap(dictNumber), 5, 14] },
      ],
    });
    expect(outlinesOf(simpleFont('Type1', `/Encoding/WinAnsiEncoding${WIDTHS}`), type1C(bytes), 'AB').map(summary)).toStrictEqual([
      cannotDraw('damaged', 500),
      widthOf(CFF_OUTLINES[2], 250),
    ]);
  });

  it('gives cff2, with no error reason, for an OpenType program with a CFF2 table and no CFF or glyf table, which is refused without an error', () => {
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
      cannotDraw('damaged', 500, 6, 'font-invalid'),
      cannotDraw('damaged', 250, 6, 'font-invalid'),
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
      outline(2, path([MOVE, LINE, CLOSE], [0, 0, 5, 5]), 250, 250),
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
      cannotDraw('damaged', 500, 46, 'font-truncated'),
      widthOf(TRUE_TYPE_OUTLINES[2], 250),
    ]);
  });

  it('gives cid-unknown, with no width, for a code whose CID only an unsupplied predefined CMap could give', () => {
    const cmap: TestObject = {
      number: 13,
      body: streamBody('/Type/CMap', '/UniJIS-UTF16-H usecmap 1 begincodespacerange <0000> <FFFF> endcodespacerange 1 begincidchar <0041> 5 endcidchar'),
    };
    const results = outlinesOf(type0Font('13 0 R', `${CID_FONT_TYPE0}/W[5[500]]`), [...cidFontType0C(cidKeyed(0)), cmap], codes(0x41, 0x42));
    expect(results.map(summary)).toStrictEqual([widthOf(CID_OUTLINES[1], 500), cannotDraw('cid-unknown', undefined)]);
  });
});

describe('the cache', () => {
  const bytes = cffTable({ glyphs: NAMED_GLYPHS, keying: { kind: 'name', encoding: ROTATED } });

  it('keeps each result under the font key and glyph index, and returns it on the next call without reading the glyph again', () => {
    const loaded = load(simpleFont('Type1', `/Encoding/WinAnsiEncoding${WIDTHS}`), type1C(bytes));
    const cache = new GlyphOutlineCache();
    const work = { points: 0, components: 0, steps: 0 };
    const outlines = inOperation(() => fontOutlines(loaded.source, outlineFont(loaded.font), cache, work));
    const [a, b] = pairOf(glyphsOf(loaded.font, latin1Bytes('AB')));
    const first = inOperation(() => outlines.outline(a));
    const size = cache.size;
    expect([first, cache.get({ instance: '10.0' }, 1), { ...work }]).toStrictEqual([
      widthOf(CFF_OUTLINES[1], 500),
      first,
      { points: 5, components: 0, steps: 14 },
    ]);
    const again = inOperation(() => outlines.outline(a));
    expect([again, work, cache.size]).toStrictEqual([first, { points: 5, components: 0, steps: 14 }, size]);
    expect(pathOf(again)).toBe(pathOf(first));
    // A result placed in the cache for glyph 2 is what the next call for B returns, with B's width.
    const placed = outline(2, cffBox(1, 2, 3, 4), 7, 8);
    cache.set({ instance: '10.0' }, 2, placed);
    const taken = inOperation(() => outlines.outline(b));
    expect(taken).toStrictEqual(widthOf(placed, 250));
    expect(pathOf(taken)).toBe(placed.path);
  });

  it('gives a cannot-draw result taken from the cache the width of the code asked for', () => {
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
    const outlines = inOperation(() => fontOutlines(loaded.source, outlineFont(loaded.font), cache));
    const [a, b] = pairOf(glyphsOf(loaded.font, latin1Bytes('AB')));
    const first = inOperation(() => outlines.outline(a));
    const size = cache.size;
    const second = inOperation(() => outlines.outline(b));
    expect([summary(first), summary(second), cache.size]).toStrictEqual([
      cannotDraw('damaged', 500, damaged.layout.charStrings + 8),
      cannotDraw('damaged', 250, damaged.layout.charStrings + 8),
      size,
    ]);
    // A cannot-draw result placed in the cache for glyph 1 comes back with the width of the code asked for.
    cache.set({ instance: '10.0' }, 1, { kind: 'cannot-draw', reason: 'damaged', detail: 'placed', offset: 3, pdfWidth: 1 });
    expect(inOperation(() => outlines.outline(b))).toStrictEqual({ kind: 'cannot-draw', reason: 'damaged', detail: 'placed', offset: 3, pdfWidth: 250 });
  });
});

interface DamagedProgram {
  readonly bytes: Uint8Array;
  readonly offset: number;
}

// A name-keyed program over NAMED_GLYPHS with the built-in encoding `keying` describes, which `patch` damages, given where the Encoding starts, returning the offset of the damage.
// The Encoding sits after the CharStrings INDEX and before the Private DICT, so a count that runs past the Private DICT runs past the table.
const damagedEncoding = (
  keying: { readonly encoding: ReadonlyArray<number>; readonly encodingFormat?: 0 | 1; readonly supplements?: ReadonlyArray<readonly [number, number]> },
  patch: (bytes: Uint8Array, encoding: number) => number,
): DamagedProgram => {
  const table = syntheticCffTable({ name: 'Test', characters: [], glyphs: NAMED_GLYPHS, keying: { kind: 'name', ...keying } });
  const bytes = table.bytes.slice();
  return { bytes, offset: patch(bytes, table.layout.auxiliary) };
};

describe('a damaged built-in Encoding', () => {
  it.each([
    [
      'a format other than 0 or 1',
      () =>
        damagedEncoding({ encoding: ROTATED }, (bytes, encoding) => {
          bytes[encoding] = 2;
          return encoding;
        }),
      'font-invalid',
    ],
    [
      'a format 0 code count past the table',
      () =>
        damagedEncoding({ encoding: ROTATED }, (bytes, encoding) => {
          bytes[encoding + 1] = 255;
          return encoding;
        }),
      'font-truncated',
    ],
    [
      'a format 1 range count past the table',
      () =>
        damagedEncoding({ encoding: [0x61, 0x62, 0x63], encodingFormat: 1 }, (bytes, encoding) => {
          bytes[encoding + 1] = 255;
          return encoding;
        }),
      'font-truncated',
    ],
    [
      'supplements past the table',
      () =>
        // The supplement count follows the format byte, the code count and three codes.
        damagedEncoding({ encoding: ROTATED, supplements: [[0x5a, 34]] }, (bytes, encoding) => {
          bytes[encoding + 5] = 255;
          return encoding + 5;
        }),
      'font-truncated',
    ],
  ] as const)('gives damaged with the offset and the reason of the error for %s, for every code the built-in encoding selects', (_, fixture, errorReason) => {
    const { bytes, offset } = fixture();
    expect(outlinesOf(simpleFont('Type1', WIDTHS), type1C(bytes), 'AB').map(summary)).toStrictEqual([
      cannotDraw('damaged', 500, offset, errorReason),
      cannotDraw('damaged', 250, offset, errorReason),
    ]);
  });

  it('draws the codes Differences names through the charset, since only the others need the Encoding', () => {
    const { bytes, offset } = damagedEncoding({ encoding: ROTATED }, (data, encoding) => {
      data[encoding] = 2;
      return encoding;
    });
    expect(outlinesOf(simpleFont('Type1', `/Encoding<</Differences[66/A]>>${WIDTHS}`), type1C(bytes), 'AB').map(summary)).toStrictEqual([
      cannotDraw('damaged', 500, offset, 'font-invalid'),
      widthOf(CFF_OUTLINES[1], 250),
    ]);
  });
});

describe('the program the descriptor embeds', () => {
  const named = cffTable({ glyphs: NAMED_GLYPHS, keying: { kind: 'name', encoding: ROTATED } });

  it('reads FontFile3 when the descriptor has both FontFile2 and FontFile3', () => {
    const trueType = syntheticTrueType({
      name: 'Test',
      glyphs: TRUE_TYPE_GLYPHS,
      characters: [
        [0x41, 2],
        [0x42, 3],
        [0x43, 1],
      ],
    });
    const cff: TestObject = { number: 14, body: streamBody('/Subtype/Type1C/Filter/ASCIIHexDecode', hex(named)) };
    expect(
      outlinesOf(simpleFont('Type1', '/Encoding/WinAnsiEncoding'), [descriptor(32, '/FontFile2 12 0 R/FontFile3 14 0 R'), program('', trueType), cff], 'ABCD'),
    ).toStrictEqual([CFF_OUTLINES[1], CFF_OUTLINES[2], CFF_OUTLINES[3], CFF_OUTLINES[0]]);
  });

  describe('is read by the bytes it starts with', () => {
    const openTypeCff = syntheticCff({ name: 'Test', glyphs: NAMED_GLYPHS, characters: [], keying: { kind: 'name', encoding: ROTATED } });
    const trueType = syntheticTrueType({
      name: 'Test',
      glyphs: TRUE_TYPE_GLYPHS,
      characters: [
        [0x41, 2],
        [0x42, 3],
      ],
    });
    const cffPair = [CFF_OUTLINES[1], CFF_OUTLINES[2]];

    it.each([
      ['an OpenType font with CFF outlines as Type1C', 'FontFile3', '/Subtype/Type1C', openTypeCff, cffPair],
      ['an OpenType font with CFF outlines as CIDFontType0C', 'FontFile3', '/Subtype/CIDFontType0C', openTypeCff, cffPair],
      ['a TrueType font as Type1C', 'FontFile3', '/Subtype/Type1C', trueType, [TRUE_TYPE_OUTLINES[2], TRUE_TYPE_OUTLINES[3]]],
      ['bare CFF as OpenType', 'FontFile3', '/Subtype/OpenType', named, cffPair],
      ['bare CFF without a Subtype', 'FontFile3', '', named, cffPair],
      ['bare CFF under a Subtype that is not read', 'FontFile3', '/Subtype/Type1', named, cffPair],
      ['bare CFF whose Subtype names an object that does not parse', 'FontFile3', '/Subtype 13 0 R', named, cffPair],
      ['bare CFF as FontFile2', 'FontFile2', '', named, cffPair],
    ] as const)('%s', (_, key, dictionary, bytes, expected) => {
      const objects = [...embedded(32, key, dictionary, bytes), { number: 13, body: ') garbage (' }];
      expect(outlinesOf(simpleFont('Type1', '/Encoding/WinAnsiEncoding'), objects, 'AB')).toStrictEqual(expected);
    });
  });

  it('reads FontFile3 and not FontFile2, whose object does not parse, when the descriptor has both', () => {
    const cff: TestObject = { number: 14, body: streamBody('/Subtype/Type1C/Filter/ASCIIHexDecode', hex(named)) };
    const objects = [descriptor(32, '/FontFile2 12 0 R/FontFile3 14 0 R'), { number: 12, body: '<</Length 3>> ]]] ' }, cff];
    expect(outlinesOf(simpleFont('Type1', '/Encoding/WinAnsiEncoding'), objects, 'AB')).toStrictEqual([CFF_OUTLINES[1], CFF_OUTLINES[2]]);
  });

  it('gives damaged, with no offset, for a program stream that cannot be decoded', () => {
    const objects = [descriptor(32, '/FontFile3 12 0 R'), { number: 12, body: streamBody('/Subtype/Type1C/Filter/FlateDecode', 'not deflate data') }];
    expect(outlinesOf(simpleFont('Type1', WIDTHS), objects, 'AB').map(summary)).toStrictEqual([
      cannotDraw('damaged', 500, undefined, 'stream-data'),
      cannotDraw('damaged', 250, undefined, 'stream-data'),
    ]);
  });

  it('gives damaged, with no offset, for an OpenType program with neither a CFF nor a glyf table', () => {
    const bytes = syntheticSfnt(
      [
        ...syntheticFontTables({ name: 'Test', glyphs: CFF_GLYPHS, characters: [] }, 'truetype', false),
        ['maxp', [...u32(0x00_00_50_00), ...u16(CFF_GLYPHS.length)]],
      ],
      'truetype',
    );
    expect(outlinesOf(simpleFont('TrueType', WIDTHS), embedded(32, 'FontFile3', '/Subtype/OpenType', bytes), 'AB').map(summary)).toStrictEqual([
      cannotDraw('damaged', 500),
      cannotDraw('damaged', 250),
    ]);
  });

  it('reads a decoded program of exactly maxDecodedBytes and throws ResourceLimitError for one a byte past it', () => {
    const at = load(simpleFont('Type1', '/Encoding/WinAnsiEncoding'), type1C(named), { maxDecodedBytes: named.length });
    const [a] = glyphsOf(at.font, latin1Bytes('A'));
    const past = load(simpleFont('Type1', '/Encoding/WinAnsiEncoding'), type1C(named), { maxDecodedBytes: named.length - 1 });
    const [b] = glyphsOf(past.font, latin1Bytes('A'));
    if (a === undefined || b === undefined) {
      throw new Error('the string has one code');
    }
    expect(inOperation(() => fontOutlines(at.source, outlineFont(at.font), new GlyphOutlineCache()).outline(a))).toStrictEqual(CFF_OUTLINES[1]);
    const outlines = inOperation(() => fontOutlines(past.source, outlineFont(past.font), new GlyphOutlineCache()));
    expect(() => inOperation(() => outlines.outline(b))).toThrow(ResourceLimitError);
    expect(() => inOperation(() => outlines.outline(b))).toThrow(expect.objectContaining({ reason: 'max-decoded-bytes' }));
  });
});

describe('a TrueType program under a Type 0 font', () => {
  const bytes = syntheticTrueType({ name: 'Test', glyphs: TRUE_TYPE_GLYPHS, characters: [] });

  it('takes the CID as the glyph index under a CIDFontType0 descendant', () => {
    expect(outlinesOf(type0Font('/Identity-H', CID_FONT_TYPE0), fontFile2(4, bytes), codes(3, 1, 2, 4))).toStrictEqual(
      [TRUE_TYPE_OUTLINES[3], TRUE_TYPE_OUTLINES[1], TRUE_TYPE_OUTLINES[2], TRUE_TYPE_OUTLINES[0]].map(result => widthOf(result, 1000)),
    );
  });

  it.each([
    ['a name other than Identity', '/CIDToGIDMap/Other', []],
    ['a stream that cannot be decoded', '/CIDToGIDMap 13 0 R', [{ number: 13, body: streamBody('/Filter/FlateDecode', 'not deflate data') }]],
  ] as const)('gives damaged, with no offset, under a CIDFontType2 descendant whose CIDToGIDMap is %s', (_, map, objects) => {
    expect(outlinesOf(type0Font('/Identity-H', cidFont(map)), [...fontFile2(4, bytes), ...objects], codes(1, 2)).map(summary)).toStrictEqual([
      cannotDraw('damaged', 1000),
      cannotDraw('damaged', 1000),
    ]);
  });
});

describe('widths', () => {
  it("gives each code the font dictionary's width, beside the program's advance, also when a second code takes the cached outline of the same glyph", () => {
    // Codes 0x41 and 0x42 both select glyph 1, whose advance in the program is 500, the second through a supplement; the widths give them 750 and 250.
    const bytes = cffTable({ glyphs: [CFF_GLYPHS[0], { ...CFF_GLYPHS[1], sid: 34 }], keying: { kind: 'name', encoding: [0x41], supplements: [[0x42, 34]] } });
    const loaded = load(simpleFont('Type1', '/FirstChar 65/LastChar 66/Widths[750 250]'), type1C(bytes));
    const work = { points: 0, components: 0, steps: 0 };
    const outlines = inOperation(() => fontOutlines(loaded.source, outlineFont(loaded.font), new GlyphOutlineCache(), work));
    const [a, b] = pairOf(glyphsOf(loaded.font, latin1Bytes('AB')));
    const first = inOperation(() => outlines.outline(a));
    const second = inOperation(() => outlines.outline(b));
    expect([first, second, work]).toStrictEqual([
      outline(1, CFF_OUTLINES[1].path, 500, 750),
      outline(1, CFF_OUTLINES[1].path, 500, 250),
      { points: 5, components: 0, steps: 14 },
    ]);
    expect(pathOf(second)).toBe(pathOf(first));
  });
});

// The result for each glyph of `shown` and the work after each, through one fontOutlines value.
const readWithWork = (font: string, objects: ReadonlyArray<TestObject>, shown: Uint8Array): Array<readonly [GlyphOutlineResult, OutlineWork]> => {
  const loaded = load(font, objects);
  const work = { points: 0, components: 0, steps: 0 };
  const outlines = inOperation(() => fontOutlines(loaded.source, outlineFont(loaded.font), new GlyphOutlineCache(), work));
  return glyphsOf(loaded.font, shown).map(glyph => [inOperation(() => outlines.outline(glyph)), { ...work }]);
};

describe('the work counter', () => {
  // Glyph 4 places glyph 1, four points, and glyph 2, three points, moved right by 300.
  const bytes = syntheticTrueType({
    name: 'Test',
    glyphs: [...TRUE_TYPE_GLYPHS, { advance: 600, box: [10, 0, 500, 200], components: [{ glyph: 1 }, { glyph: 2, offset: [300, 0], words: true }] }],
    characters: [],
  });
  const font = type0Font('/Identity-H', cidFont('/CIDToGIDMap/Identity'));

  it('adds the points of a CFF glyph once, and nothing when the same glyph is read again', () => {
    expect(
      readWithWork(
        simpleFont('Type1', '/Encoding/WinAnsiEncoding'),
        type1C(cffTable({ glyphs: NAMED_GLYPHS, keying: { kind: 'name', encoding: ROTATED } })),
        latin1Bytes('BAB'),
      ),
    ).toStrictEqual([
      [CFF_OUTLINES[2], { points: 5, components: 0, steps: 14 }],
      [CFF_OUTLINES[1], { points: 10, components: 0, steps: 28 }],
      [CFF_OUTLINES[2], { points: 10, components: 0, steps: 28 }],
    ]);
  });

  it('adds the points a TrueType composite reads and copies and its component records, and nothing when the same glyph is read again', () => {
    // Each component's points are read and copied into the composite, 2 × (4 + 3), and the composite's seven points are copied into the outline.
    const composite = outline(
      4,
      path([MOVE, LINE, LINE, LINE, CLOSE, MOVE, QUADRATIC, CLOSE], [10, 0, 10, 100, 110, 100, 110, 0, 300, 0, 400, 200, 500, 0]),
      600,
      1000,
    );
    expect(readWithWork(font, fontFile2(4, bytes), codes(4, 4))).toStrictEqual([
      [composite, { points: 21, components: 2, steps: 0 }],
      [composite, { points: 21, components: 2, steps: 0 }],
    ]);
  });

  it('adds the points of a simple TrueType glyph as read and as copied into the outline', () => {
    expect(readWithWork(font, fontFile2(4, bytes), codes(1, 1))).toStrictEqual([
      [widthOf(TRUE_TYPE_OUTLINES[1], 1000), { points: 8, components: 0, steps: 0 }],
      [widthOf(TRUE_TYPE_OUTLINES[1], 1000), { points: 8, components: 0, steps: 0 }],
    ]);
  });

  it('adds only the points copied into the outline for a glyph read before as a component', () => {
    expect(readWithWork(font, fontFile2(4, bytes), codes(4, 1)).map(([, work]) => work)).toStrictEqual([
      { points: 21, components: 2, steps: 0 },
      { points: 25, components: 2, steps: 0 },
    ]);
  });
});

// A program status with its cannot-draw and not-kept details, which are prose, left out.
type StatusSummary =
  | { readonly kind: 'drawable' }
  | { readonly kind: 'cannot-draw'; readonly reason: MissingFontReason; readonly errorReason?: CannotDrawErrorReason }
  | { readonly kind: 'not-kept' };

const statusSummary = (status: ProgramStatus): StatusSummary => {
  switch (status.kind) {
    case 'cannot-draw':
      return { kind: status.kind, reason: status.reason, ...errorReasonEntry(status.errorReason) };
    case 'not-kept':
      return { kind: status.kind };
    case 'drawable':
      return status;
  }
};

interface Reading {
  readonly program: readonly [StatusSummary, StatusSummary];
  readonly results: Array<Summary>;
}

// The program status before and after the glyphs are read, and the result for each code of `shown`, through one fontOutlines value reading `replacement`, when given, in place of the descriptor's program.
const readingOf = (font: string, objects: ReadonlyArray<TestObject>, shown: Uint8Array | string, replacement?: Uint8Array): Reading =>
  readingOfLoaded(load(font, objects), shown, replacement);

const readingOfLoaded = (loaded: Loaded, shown: Uint8Array | string, replacement?: Uint8Array): Reading => {
  const glyphs = glyphsOf(loaded.font, bytesOf(shown));
  return inOperation(() => {
    const outlines = fontOutlines(loaded.source, outlineFont(loaded.font), new GlyphOutlineCache(), undefined, replacement);
    const before = statusSummary(outlines.program());
    const results = glyphs.map(glyph => summary(outlines.outline(glyph)));
    return { program: [before, statusSummary(outlines.program())], results };
  });
};

const twice = (status: StatusSummary): readonly [StatusSummary, StatusSummary] => [status, status];

const DRAWABLE = { kind: 'drawable' } as const;
const refused = (reason: MissingFontReason, errorReason?: CannotDrawErrorReason): StatusSummary => ({
  kind: 'cannot-draw',
  reason,
  ...errorReasonEntry(errorReason),
});

describe('the program status', () => {
  const named = cffTable({ glyphs: NAMED_GLYPHS, keying: { kind: 'name', encoding: ROTATED } });

  it.each([
    ['no embedded program', [descriptor(32, '')], 'not-embedded', undefined, undefined],
    ['a FontFile Type 1 program', [descriptor(32, '/FontFile 12 0 R'), program('', latin1Bytes('%!PS-AdobeFont-1.0'))], 'type1', undefined, undefined],
    ['a bare CFF2 program', [descriptor(32, '/FontFile3 12 0 R'), program('/Subtype/Type1C', Uint8Array.of(2, 0, 5, 0, 0))], 'cff2', undefined, 'font-cff2'],
    [
      'a FontFile3 Subtype that is not read, over a program that is neither an sfnt nor CFF',
      [descriptor(32, '/FontFile3 12 0 R'), program('/Subtype/Type1', TYPE1)],
      'unsupported-program',
      undefined,
      undefined,
    ],
    ['a program that cannot be read', type1C(cffTable({ glyphs: NAMED_GLYPHS, malformed: 'two-names' })), 'damaged', 4, 'font-invalid'],
    [
      'a program stream that cannot be decoded',
      [descriptor(32, '/FontFile3 12 0 R'), { number: 12, body: streamBody('/Subtype/Type1C/Filter/FlateDecode', 'not deflate data') }],
      'damaged',
      undefined,
      'stream-data',
    ],
    [
      'a program stream under JBIG2Decode, which is not decoded',
      [descriptor(32, '/FontFile3 12 0 R'), { number: 12, body: streamBody('/Subtype/Type1C/Filter/JBIG2Decode', 'xyzxyz') }],
      'damaged',
      undefined,
      'stream-filter',
    ],
    [
      'a FontFile2 whose object does not parse',
      [descriptor(32, '/FontFile2 12 0 R'), { number: 12, body: '<</Length 3>> ]]] ' }],
      'damaged',
      undefined,
      undefined,
    ],
    ['a FontFile3 whose object does not parse', [descriptor(32, '/FontFile3 12 0 R'), { number: 12, body: ') garbage (' }], 'damaged', undefined, undefined],
    ['a FontFile whose object does not parse', [descriptor(32, '/FontFile 12 0 R'), { number: 12, body: '<</A <</B ' }], 'damaged', undefined, undefined],
  ] as const)('reports %s as a program that cannot be drawn, with the reason of the error behind it', (_, objects, reason, offset, errorReason) => {
    // The Name INDEX of a program that cannot be read starts after its 4-byte header.
    expect(readingOf(simpleFont('Type1', WIDTHS), objects, 'A')).toStrictEqual({
      program: twice(refused(reason, errorReason)),
      results: [cannotDraw(reason, 500, offset, errorReason)],
    });
  });

  it.each([
    ['FontFile2 object', [descriptor(32, '/FontFile2 12 0 R'), program('', syntheticTrueType({ name: 'Test', glyphs: TRUE_TYPE_GLYPHS, characters: [] }))], 12],
    ['FontFile3 object', [descriptor(32, '/FontFile3 12 0 R'), program('/Subtype/Type1C', named)], 12],
  ] as const)('reports a program whose %s is not at its cross-reference offset as damaged, with xref-entry-offset', (_, objects, misplaced) => {
    expect(readingOfLoaded(loadMisplacedFont(simpleFont('Type1', WIDTHS), objects, [misplaced]), 'A')).toStrictEqual({
      program: twice(refused('damaged', 'xref-entry-offset')),
      results: [cannotDraw('damaged', 500, undefined, 'xref-entry-offset')],
    });
  });

  it('reports drawable for a program one of whose glyphs gives damaged', () => {
    // Glyph 1's reserved operator 2 follows the CharStrings INDEX header (a count of 2 bytes, an offSize byte and 3 one-byte offsets), .notdef's endchar and one operand byte.
    const table = syntheticCffTable({
      name: 'Test',
      characters: [],
      glyphs: [
        { advance: 0, data: [14] },
        { advance: 0, sid: 34, data: [...dictNumber(10), 2] },
      ],
      keying: { kind: 'name', encoding: [0x41] },
    });
    expect(readingOf(simpleFont('Type1', WIDTHS), type1C(table.bytes), 'A')).toStrictEqual({
      program: twice(DRAWABLE),
      results: [cannotDraw('damaged', 500, table.layout.charStrings + 8)],
    });
  });

  it('reports drawable for a Type 0 font one of whose codes gives cid-unknown', () => {
    const cmap: TestObject = {
      number: 13,
      body: streamBody('/Type/CMap', '/UniJIS-UTF16-H usecmap 1 begincodespacerange <0000> <FFFF> endcodespacerange 1 begincidchar <0041> 5 endcidchar'),
    };
    expect(readingOf(type0Font('13 0 R', CID_FONT_TYPE0), [...cidFontType0C(cidKeyed(0)), cmap], codes(0x41, 0x42))).toStrictEqual({
      program: twice(DRAWABLE),
      results: [widthOf(CID_OUTLINES[1], 1000), cannotDraw('cid-unknown', undefined)],
    });
  });

  it('reports drawable for a Type 3 font', () => {
    const font =
      '<</Type/Font/Subtype/Type3/FontBBox[0 0 750 750]/FontMatrix[0.001 0 0 0.001 0 0]/CharProcs<</a 12 0 R>>/Encoding<</Differences[97/a]>>/FirstChar 97/LastChar 98/Widths[500 250]>>';
    expect(readingOf(font, [{ number: 12, body: streamBody('', '0 0 m 10 10 l S') }], 'a')).toStrictEqual({
      program: twice(DRAWABLE),
      results: [{ kind: 'type3' }],
    });
  });
});

describe("a program read in place of the descriptor's", () => {
  const trueType = syntheticTrueType({ name: 'Test', glyphs: TRUE_TYPE_GLYPHS, characters: [] });
  const named = cffTable({ glyphs: NAMED_GLYPHS, keying: { kind: 'name', encoding: ROTATED } });
  const cidKeyedOpenType = syntheticCff({
    name: 'Test',
    characters: [],
    glyphs: [CFF_GLYPHS[0], { ...CFF_GLYPHS[1], cid: 5 }, { ...CFF_GLYPHS[2], cid: 6, fd: 1 }, { ...CFF_GLYPHS[3], cid: 9 }],
    keying: { kind: 'cid', fontDicts: [{}, { fontMatrix: [0.002, 0, 0, 0.001, 0.003, -0.002] }] },
    charsetFormat: 2,
  });
  // CIDs 5, 6, 7 and 9 have the glyph indices 2, 3, 1 and 1 in the CIDToGIDMap, where the charset of the CID-keyed programs gives them 1, 2, none and 3.
  const map: TestObject = { number: 13, body: streamBody('/Filter/ASCIIHexDecode', '00000000000000000000000200030001000000010000>') };
  const cidFontType2 = type0Font('/Identity-H', cidFont('/CIDToGIDMap 13 0 R'));

  describe('for a Type 0 font', () => {
    it.each([
      ['a bare CID-keyed CFF program, for a font that embeds none', cidKeyed(2), [descriptor(4, ''), map]],
      ['an OpenType CID-keyed CFF program, for a font that embeds none', cidKeyedOpenType, [descriptor(4, ''), map]],
      ['a bare CID-keyed CFF program, for a font that embeds a TrueType program', cidKeyed(2), [...fontFile2(4, trueType), map]],
    ] as const)('draws each CID through the charset of %s, not through the CIDToGIDMap', (_, replacement, objects) => {
      expect(readingOf(cidFontType2, objects, codes(9, 5, 6, 7), replacement)).toStrictEqual({
        program: twice(DRAWABLE),
        results: [CID_OUTLINES[3], CID_OUTLINES[1], CID_OUTLINES[2], CID_OUTLINES[0]].map(result => widthOf(result, 1000)),
      });
    });

    it.each([
      [
        'a TrueType program under a CIDFontType2 descendant',
        type0Font('/Identity-H', cidFont('/CIDToGIDMap/Identity')),
        trueType,
        'unsupported-program',
        undefined,
        undefined,
      ],
      ['a TrueType program under a CIDFontType0 descendant', type0Font('/Identity-H', CID_FONT_TYPE0), trueType, 'unsupported-program', undefined, undefined],
      ['a bare name-keyed CFF program', type0Font('/Identity-H', CID_FONT_TYPE0), named, 'unsupported-program', undefined, undefined],
      [
        'an OpenType name-keyed CFF program',
        type0Font('/Identity-H', CID_FONT_TYPE0),
        syntheticCff({ name: 'Test', glyphs: NAMED_GLYPHS, characters: [], keying: { kind: 'name', encoding: ROTATED } }),
        'unsupported-program',
        undefined,
        undefined,
      ],
      [
        'an OpenType program with CFF2 outlines alone',
        type0Font('/Identity-H', CID_FONT_TYPE0),
        syntheticSfnt(
          [
            ...syntheticFontTables({ name: 'Test', glyphs: CFF_GLYPHS, characters: [] }, 'cff', false),
            ['CFF2', [2, 0, 5, 0, 0]],
            ['maxp', [...u32(0x00_00_50_00), ...u16(4)]],
          ],
          'cff',
        ),
        'cff2',
        undefined,
        undefined,
      ],
      [
        'a program that cannot be read',
        type0Font('/Identity-H', CID_FONT_TYPE0),
        cffTable({ glyphs: NAMED_GLYPHS, malformed: 'two-names' }),
        'damaged',
        4,
        'font-invalid',
      ],
    ] as const)('uses no glyph of %s, for the whole font', (_, font, replacement, reason, offset, errorReason) => {
      // Codes 1 and 2 are glyphs 1 and 2 of each program, by glyph index or through the charset of a name-keyed program; the Name INDEX of the program that cannot be read starts after its 4-byte header.
      expect(readingOf(font, [descriptor(4, '')], codes(1, 2), replacement)).toStrictEqual({
        program: twice(refused(reason, errorReason)),
        results: [cannotDraw(reason, 1000, offset, errorReason), cannotDraw(reason, 1000, offset, errorReason)],
      });
    });
  });

  describe('for a simple font', () => {
    it('reads an sfnt with glyf outlines as FontFile2, selecting through its cmap, in place of an embedded CFF program', () => {
      // WinAnsiEncoding names code 0x80 Euro, U+20AC; the subtable maps U+0080 itself to another glyph.
      const replacement = syntheticTrueType({
        name: 'Test',
        glyphs: TRUE_TYPE_GLYPHS,
        characters: [
          [0x41, 3],
          [0x20_ac, 1],
          [0x80, 2],
        ],
        unitsPerEm: 2000,
      });
      expect(readingOf(simpleFont('TrueType', '/Encoding/WinAnsiEncoding'), type1C(named), Uint8Array.of(0x41, 0x80, 0x44), replacement)).toStrictEqual({
        program: twice(DRAWABLE),
        results: [outline(3, trueTypeBox(10, 10, 20, 45), 200), outline(1, trueTypeBox(5, 0, 55, 50), 250), outline(0, trueTypeBox(0, 0, 25, 30), 50)],
      });
    });

    it('reads an sfnt with CFF outlines as FontFile3 OpenType, in place of an embedded CFF program', () => {
      const replacement = syntheticCff({ name: 'Test', glyphs: NAMED_GLYPHS, characters: [], unitsPerEm: 2000, keying: { kind: 'name', encoding: ROTATED } });
      expect(readingOf(simpleFont('Type1', '/Encoding/WinAnsiEncoding'), type1C(named), 'ABCD', replacement)).toStrictEqual({
        program: twice(DRAWABLE),
        results: [
          outline(1, cffBox(5, 0, 55, 50), 250),
          outline(2, cffBox(0, 5, 100, 15), 150),
          outline(3, cffBox(10, 10, 20, 45), 200),
          outline(0, cffBox(0, 0, 25, 30), 50),
        ],
      });
    });

    it('reads anything else as a bare CFF program, FontFile3 Type1C, through its built-in encoding, in place of an embedded TrueType program', () => {
      expect(readingOf(simpleFont('Type1'), fontFile2(32, trueType), 'ABC', named)).toStrictEqual({
        program: twice(DRAWABLE),
        results: [CFF_OUTLINES[2], CFF_OUTLINES[3], CFF_OUTLINES[1]],
      });
    });

    it.each([
      [
        'an sfnt with neither CFF nor glyf outlines',
        syntheticSfnt(
          [...syntheticFontTables({ name: 'Test', glyphs: CFF_GLYPHS, characters: [] }, 'truetype', false), ['maxp', [...u32(0x00_00_50_00), ...u16(4)]]],
          'truetype',
        ),
        'damaged',
        undefined,
        undefined,
      ],
      ['a bare CFF2 program', Uint8Array.of(2, 0, 5, 0, 0), 'cff2', undefined, 'font-cff2'],
      // A bare CFF header holds 4 bytes, so three bytes end before its offSize byte at offset 3.
      ['three bytes', Uint8Array.of(1, 0, 4), 'damaged', 3, 'font-truncated'],
      ['no bytes', new Uint8Array(), 'damaged', 0, 'font-truncated'],
    ] as const)(
      'reports %s as a program that cannot be drawn, in place of a drawable embedded one, with the reason of the error behind it',
      (_, replacement, reason, offset, errorReason) => {
        expect(readingOf(simpleFont('Type1', `/Encoding/WinAnsiEncoding${WIDTHS}`), type1C(named), 'AB', replacement)).toStrictEqual({
          program: twice(refused(reason, errorReason)),
          results: [cannotDraw(reason, 500, offset, errorReason), cannotDraw(reason, 250, offset, errorReason)],
        });
      },
    );
  });

  // ISO 32000-1:2008, 9.6.2.2 and 9.6.6.2: the built-in encoding of a standard 14 font that embeds no program is the one Annex D gives it, the Symbol encoding (D.5) for Symbol, the ZapfDingbats encoding (D.6) for ZapfDingbats and StandardEncoding for the others, whatever program draws it.
  describe('for a standard 14 font that embeds no program', () => {
    // Glyphs 1 to 5 named alpha, beta, gamma, delta and pi, which the Symbol encoding gives codes 0x61, 0x62, 0x67, 0x64 and 0x70, and which the program's own built-in encoding gives codes 0x70, 0x67, 0x64, 0x62 and 0x61, so that it disagrees with every name.
    const greek = cffTable({
      glyphs: [
        CFF_GLYPHS[0],
        { advance: 610, box: [10, 0, 110, 100], name: 'alpha' },
        { advance: 520, box: [0, 10, 200, 30], name: 'beta' },
        { advance: 430, box: [20, 20, 40, 90], name: 'gamma' },
        { advance: 340, box: [5, 5, 15, 75], name: 'delta' },
        { advance: 250, box: [30, 0, 90, 40], name: 'pi' },
      ],
      keying: { kind: 'name', encoding: [0x70, 0x67, 0x64, 0x62, 0x61] },
    });
    const GREEK = [
      outline(1, cffBox(10, 0, 110, 100), 610),
      outline(2, cffBox(0, 10, 200, 30), 520),
      outline(3, cffBox(20, 20, 40, 90), 430),
      outline(4, cffBox(5, 5, 15, 75), 340),
      outline(5, cffBox(30, 0, 90, 40), 250),
    ] as const;
    const GREEK_NAMES = '/Differences[97/alpha/beta 100/delta 103/gamma 112/pi]';
    // The widths the Symbol metrics give alpha, beta, gamma, delta and pi, scaled from glyph space as the model scales them.
    const SYMBOL_WIDTHS = [631, 549, 411.00000000000006, 494, 549];
    const symbolWidths = (indices: ReadonlyArray<number>, widths: ReadonlyArray<number>): Array<Outline> =>
      indices.map((index, at) => widthOf(GREEK[index - 1] ?? GREEK[0], widths[at] ?? 0));

    it('selects the glyphs the Symbol encoding names for Symbol with no Encoding, as a Differences array naming them does, not through the program built-in encoding', () => {
      const reading = readingOf('<</Type/Font/Subtype/Type1/BaseFont/Symbol>>', [], 'abgdp', greek);
      expect(reading).toStrictEqual({ program: twice(DRAWABLE), results: symbolWidths([1, 2, 3, 4, 5], SYMBOL_WIDTHS) });
      expect(reading).toStrictEqual(readingOf(`<</Type/Font/Subtype/Type1/BaseFont/Symbol/Encoding<<${GREEK_NAMES}>>>>`, [], 'abgdp', greek));
    });

    it('selects the codes a Differences array without BaseEncoding lists by name and the rest through the Symbol encoding', () => {
      // 0x61 is named beta; 0x62 is beta and 0x70 pi in the Symbol encoding, where the program's own encoding gives them delta and alpha.
      expect(readingOf('<</Type/Font/Subtype/Type1/BaseFont/Symbol/Encoding<</Differences[97/beta]>>>>', [], 'abp', greek)).toStrictEqual({
        program: twice(DRAWABLE),
        results: symbolWidths([2, 2, 5], [549, 549, 549]),
      });
    });

    it('selects the glyph the ZapfDingbats encoding names for ZapfDingbats with no Encoding, as a Differences array naming it does', () => {
      // The ZapfDingbats encoding gives code 0x34 a20; the program's own encoding gives 0x34 glyph 2, a21.
      const dingbats = cffTable({
        glyphs: [CFF_GLYPHS[0], { advance: 700, box: [10, 0, 110, 100], name: 'a20' }, { advance: 300, box: [0, 10, 200, 30], name: 'a21' }],
        keying: { kind: 'name', encoding: [0x35, 0x34] },
      });
      const reading = readingOf('<</Type/Font/Subtype/Type1/BaseFont/ZapfDingbats>>', [], '45', dingbats);
      expect(reading).toStrictEqual({
        program: twice(DRAWABLE),
        results: [outline(1, cffBox(10, 0, 110, 100), 700, 846), outline(2, cffBox(0, 10, 200, 30), 300, 762)],
      });
      expect(reading).toStrictEqual(readingOf('<</Type/Font/Subtype/Type1/BaseFont/ZapfDingbats/Encoding<</Differences[52/a20/a21]>>>>', [], '45', dingbats));
    });

    it('selects through StandardEncoding for Helvetica with no Encoding', () => {
      const named = cffTable({ glyphs: NAMED_GLYPHS, keying: { kind: 'name', encoding: ROTATED } });
      expect(readingOf('<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>', [], 'ABC', named)).toStrictEqual({
        program: twice(DRAWABLE),
        results: [widthOf(CFF_OUTLINES[1], 667), widthOf(CFF_OUTLINES[2], 667), widthOf(CFF_OUTLINES[3], 722)],
      });
    });

    it('selects through StandardEncoding for Helvetica with a nonsymbolic descriptor that names no program', () => {
      const named = cffTable({ glyphs: NAMED_GLYPHS, keying: { kind: 'name', encoding: ROTATED } });
      expect(readingOf('<</Type/Font/Subtype/Type1/BaseFont/Helvetica/FontDescriptor 11 0 R>>', [descriptor(32, '')], 'ABC', named)).toStrictEqual({
        program: twice(DRAWABLE),
        results: [widthOf(CFF_OUTLINES[1], 667), widthOf(CFF_OUTLINES[2], 667), widthOf(CFF_OUTLINES[3], 722)],
      });
    });

    // ISO 32000-1:2008, Table 114: an Encoding name that is not predefined leaves every code to the built-in encoding.
    it('selects through the Symbol encoding for Symbol whose Encoding is a name that is not predefined', () => {
      expect(readingOf('<</Type/Font/Subtype/Type1/BaseFont/Symbol/Encoding/Foo>>', [], 'abgdp', greek)).toStrictEqual({
        program: twice(DRAWABLE),
        results: symbolWidths([1, 2, 3, 4, 5], SYMBOL_WIDTHS),
      });
    });

    it('keeps the built-in encoding of a program Symbol embeds', () => {
      expect(
        readingOf('<</Type/Font/Subtype/Type1/BaseFont/Symbol/FontDescriptor 11 0 R>>', embedded(4, 'FontFile3', '/Subtype/Type1C', greek), 'abgdp'),
      ).toStrictEqual({
        program: twice(DRAWABLE),
        results: symbolWidths([5, 4, 2, 3, 1], SYMBOL_WIDTHS),
      });
    });

    it('keeps the built-in encoding of the program given for Symbol whose embedded program cannot be read', () => {
      const damaged = embedded(4, 'FontFile3', '/Subtype/Type1C', cffTable({ glyphs: NAMED_GLYPHS, malformed: 'two-names' }));
      expect(readingOf('<</Type/Font/Subtype/Type1/BaseFont/Symbol/FontDescriptor 11 0 R>>', damaged, 'abgdp', greek)).toStrictEqual({
        program: twice(DRAWABLE),
        results: symbolWidths([5, 4, 2, 3, 1], SYMBOL_WIDTHS),
      });
    });

    it('selects by name under a Differences array over a BaseEncoding, not through the encoding Annex D gives the font', () => {
      expect(
        readingOf(`<</Type/Font/Subtype/Type1/BaseFont/Symbol/Encoding<</BaseEncoding/WinAnsiEncoding${GREEK_NAMES}>>>>`, [], 'abgdp', greek),
      ).toStrictEqual({
        program: twice(DRAWABLE),
        results: symbolWidths([1, 2, 3, 4, 5], SYMBOL_WIDTHS),
      });
    });

    it.each([
      ['a nonsymbolic font outside the standard 14', '/ArialMT', 32],
      ['Helvetica with a symbolic descriptor, whose built-in encoding is not known', '/Helvetica', 4],
    ] as const)('keeps the built-in encoding of the program given for %s', (_, baseFont, flags) => {
      const named = cffTable({ glyphs: NAMED_GLYPHS, keying: { kind: 'name', encoding: ROTATED } });
      expect(readingOf(`<</Type/Font/Subtype/Type1/BaseFont${baseFont}/FontDescriptor 11 0 R>>`, [descriptor(flags, '')], 'ABC', named)).toStrictEqual({
        program: twice(DRAWABLE),
        results: [CFF_OUTLINES[2], CFF_OUTLINES[3], CFF_OUTLINES[1]],
      });
    });
  });
});

interface Charged {
  readonly charged: number;
  readonly points: number;
  readonly components: number;
  readonly steps: number;
  readonly outcome: GlyphOutlineResult['kind'] | ResourceLimitError['reason'];
}

// What each read of a glyph of `shown` charges the operation's meter and adds to the work, with its result's kind or the limit it was refused for, all in one operation after a read of the glyph of `warm` that decodes the program.
const chargesOf = (font: string, objects: ReadonlyArray<TestObject>, warm: Uint8Array, shown: Uint8Array): Array<Charged> => {
  const loaded = load(font, objects);
  const [first] = glyphsOf(loaded.font, warm);
  const glyphs = glyphsOf(loaded.font, shown);
  if (first === undefined) {
    throw new Error('the warming string has no code');
  }
  return inOperation(() => {
    const work = { points: 0, components: 0, steps: 0 };
    const outlines = fontOutlines(loaded.source, outlineFont(loaded.font), new GlyphOutlineCache(), work);
    outlines.outline(first);
    return glyphs.map(glyph => {
      const before = currentMeter().used;
      const { points, components, steps } = work;
      const result = outlines.outline(glyph);
      const outcome = result.kind === 'refused' ? result.error.reason : result.kind;
      return {
        charged: currentMeter().used - before,
        points: work.points - points,
        components: work.components - components,
        steps: work.steps - steps,
        outcome,
      };
    });
  });
};

describe('the charge for outline work', () => {
  const cidFontType2 = type0Font('/Identity-H', cidFont('/CIDToGIDMap/Identity'));

  it('charges 16 bytes for each point and each charstring step a CFF glyph adds, and nothing for a result from the cache', () => {
    // The charstring of B is its width, a rmoveto of two numbers, a rlineto of eight and endchar, 14 steps, and it draws five points.
    const bytes = cffTable({ glyphs: NAMED_GLYPHS, keying: { kind: 'name', encoding: ROTATED } });
    expect(chargesOf(simpleFont('Type1', '/Encoding/WinAnsiEncoding'), type1C(bytes), latin1Bytes('A'), latin1Bytes('BB'))).toStrictEqual([
      { charged: 304, points: 5, components: 0, steps: 14, outcome: 'outline' },
      { charged: 0, points: 0, components: 0, steps: 0, outcome: 'outline' },
    ]);
  });

  // A name-keyed program whose glyph A draws nothing in 2,001 steps, 1,000 pairs of a number and a drop and an endchar, and whose glyphs B and C are the seac of A and A at 0, 0, five steps of their own; its glyph D is damaged, three steps and the reserved operator 2.
  const blank = Array.from({ length: 1000 }, () => [139, 12, 18]).flat();
  const seac = [139, 139, 204, 204, 14];
  const composed = type1C(
    cffTable({
      glyphs: [
        { advance: 0, data: [14] },
        { advance: 0, sid: 34, data: [...blank, 14] },
        { advance: 0, sid: 35, data: seac },
        { advance: 0, sid: 36, data: seac },
        { advance: 0, sid: 37, data: [139, 139, 21, 2] },
      ],
    }),
  );
  const winAnsi = simpleFont('Type1', '/Encoding/WinAnsiEncoding');

  it('charges the steps of a CFF glyph that draws nothing, of every glyph a seac composes each time one does, and of a refused glyph', () => {
    expect(chargesOf(winAnsi, composed, latin1Bytes('?'), latin1Bytes('ABCD'))).toStrictEqual([
      { charged: 2001 * 16, points: 0, components: 0, steps: 2001, outcome: 'outline' },
      { charged: 4007 * 16, points: 0, components: 0, steps: 4007, outcome: 'outline' },
      { charged: 4007 * 16, points: 0, components: 0, steps: 4007, outcome: 'outline' },
      { charged: 4 * 16, points: 0, components: 0, steps: 4, outcome: 'cannot-draw' },
    ]);
  });

  it('ends the operation at the first charstring step past the processed bytes left', () => {
    const loaded = load(winAnsi, composed);
    const [notdef, , b] = glyphsOf(loaded.font, latin1Bytes('?AB'));
    if (notdef === undefined || b === undefined) {
      throw new Error('the string has no codes');
    }
    // The bytes charged and the steps walked when the operation has room for `left` bytes once the program is read.
    const readWithin = (left: number) => {
      const work = { points: 0, components: 0, steps: 0 };
      const read = (maxProcessedBytes: number, glyphs: ReadonlyArray<FontGlyph>): number => {
        const budgets = operationBudgets({ maxProcessedBytes, maxImageBytes: 0 });
        withBudgets(budgets, () => {
          const outlines = fontOutlines(loaded.source, outlineFont(loaded.font), new GlyphOutlineCache(), work);
          for (const glyph of glyphs) {
            outlines.outline(glyph);
          }
        });
        return budgets.meter.used;
      };
      // The first read parses the objects the document then keeps.
      read(Number.MAX_SAFE_INTEGER, [notdef]);
      const program = read(Number.MAX_SAFE_INTEGER, [notdef]);
      work.steps = 0;
      try {
        return { charged: read(program + left, [notdef, b]) - program, steps: work.steps };
      } catch (error) {
        return { refused: error instanceof ResourceLimitError ? error.reason : error, steps: work.steps };
      }
    };
    // Glyph 0 takes one step and B 4,007.
    expect([readWithin(4007 * 16), readWithin(4007 * 16 - 1), readWithin(100 * 16)]).toStrictEqual([
      { charged: 4007 * 16, steps: 4008 },
      { refused: 'max-processed-bytes', steps: 4008 },
      { refused: 'max-processed-bytes', steps: 102 },
    ]);
  });

  it('charges 16 bytes for each component record a TrueType composite walks', () => {
    // Glyph 2 places glyph 1, which has no data, three times.
    const bytes = syntheticTrueType({
      name: 'Test',
      glyphs: [TRUE_TYPE_GLYPHS[0], { advance: 0 }, { advance: 0, components: [{ glyph: 1 }, { glyph: 1 }, { glyph: 1 }] }],
      characters: [],
    });
    expect(chargesOf(cidFontType2, fontFile2(4, bytes), codes(0), codes(2))).toStrictEqual([
      { charged: 48, points: 0, components: 3, steps: 0, outcome: 'outline' },
    ]);
  });

  it('charges the points a damaged glyf entry declares, and those a composite copies before it fails', () => {
    const box = [0, 0, 0, 0, 0, 0, 0, 0];
    const bytes = syntheticTrueType({
      name: 'Test',
      glyphs: [
        // A box of four points.
        TRUE_TYPE_GLYPHS[1],
        // 600 points whose flags are the same short x coordinate, repeated, with no coordinates after them.
        { advance: 0, data: [...u16(1), ...box, ...u16(599, 0), 0x3b, 255, 0x3b, 255, 0x3b, 87] },
        // Three contours whose ends do not increase, the last of them declaring fewer points than there are contours.
        { advance: 0, data: [...u16(3), ...box, ...u16(5, 4, 1, 0)] },
        // A composite that places glyph 0 by matching a point, which the glyph has none of yet: ARGS_ARE_XY_VALUES is clear.
        { advance: 0, data: [...u16(0xff_ff), ...box, ...u16(0, 0), 0, 0] },
      ],
      characters: [],
    });
    expect(chargesOf(cidFontType2, fontFile2(4, bytes), codes(0), codes(1, 2, 3))).toStrictEqual([
      { charged: 9600, points: 600, components: 0, steps: 0, outcome: 'cannot-draw' },
      { charged: 48, points: 3, components: 0, steps: 0, outcome: 'cannot-draw' },
      { charged: 144, points: 8, components: 1, steps: 0, outcome: 'cannot-draw' },
    ]);
  });

  it('charges the points and records a read that is refused for glyph-outline-points added', () => {
    // Glyph 1 has 65,536 points, too many to keep for reuse, and glyph 2 places it twice: it is read (65,536), copied (65,536) and read again (65,536) before the second copy would pass the limit.
    // Glyph 2 is written byte by byte, a composite header and two records of byte offsets (flags ARGS_ARE_XY_VALUES, with MORE_COMPONENTS on the first), since maxp cannot hold the 131,072 points its components would count.
    const bytes = syntheticTrueType({
      name: 'Test',
      glyphs: [
        TRUE_TYPE_GLYPHS[0],
        { advance: 0, contours: [Array.from({ length: 65_536 }, (_, index) => [index, 0, true] as const)] },
        { advance: 0, data: [0xff, 0xff, 0, 0, 0, 0, 0, 0, 0, 0, ...u16(0x00_22, 1), 0, 0, ...u16(0x00_02, 1), 100, 0] },
      ],
      characters: [],
    });
    expect(chargesOf(cidFontType2, fontFile2(4, bytes), codes(0), codes(2))).toStrictEqual([
      { charged: 3_145_760, points: 196_608, components: 2, steps: 0, outcome: 'glyph-outline-points' },
    ]);
  });
});

describe('an outline past a glyph-outline limit', () => {
  // Glyph 1 is a box and glyph k + 1 places glyph k, so glyph 18 has 16 levels of composites below it, glyphs 17 to 2, MAX_OUTLINE_COMPONENT_DEPTH, and glyph 19 has 17.
  const chain = Array.from({ length: 18 }, (_, index): SyntheticGlyph => ({ advance: 300, components: [{ glyph: index + 1 }] }));
  const bytes = syntheticTrueType({ name: 'Test', glyphs: [TRUE_TYPE_GLYPHS[0], { advance: 300, box: [0, 0, 200, 300] }, ...chain], characters: [] });
  // The CIDToGIDMap gives CID 0 glyph 0, CIDs 1 and 2 glyph 19 and CID 3 glyph 18.
  const map: TestObject = { number: 13, body: streamBody('/Filter/ASCIIHexDecode', '0000001300130012>') };

  it('gives refused with the glyph index, and gives it again for another code selecting that glyph without reading it or charging anything', () => {
    const loaded = load(type0Font('/Identity-H', cidFont('/CIDToGIDMap 13 0 R/W[1[400]]')), [...fontFile2(4, bytes), map]);
    const reads = inOperation(() => {
      const work = { points: 0, components: 0, steps: 0 };
      const outlines = fontOutlines(loaded.source, outlineFont(loaded.font), new GlyphOutlineCache(), work);
      // Reading glyph 0 first decodes the program, so that what follows charges outline work alone.
      const [warm] = glyphsOf(loaded.font, codes(0));
      if (warm === undefined) {
        throw new Error('the warming string has no code');
      }
      outlines.outline(warm);
      return glyphsOf(loaded.font, codes(1, 2, 3)).map(glyph => {
        const before = currentMeter().used;
        const { points, components } = work;
        const result = outlines.outline(glyph);
        const shown =
          result.kind === 'refused' ? { kind: result.kind, glyph: result.glyph, reason: result.error.reason, pdfWidth: result.pdfWidth } : result.kind;
        return { shown, charged: currentMeter().used - before, points: work.points - points, components: work.components - components };
      });
    });
    // CID 1 walks 17 component records, glyph 19 placing 18 down to glyph 3 placing 2, and reads no point before glyph 2, the 17th level, passes the limit: 17 × 16 = 272.
    // CID 3 walks glyph 18's 17 records down to glyph 1, whose 4 points are read, copied at each of the 17 levels and copied into the outline, 4 + 68 + 4 = 76: (76 + 17) × 16 = 1488.
    expect(reads).toStrictEqual([
      { shown: { kind: 'refused', glyph: 19, reason: 'glyph-outline-depth', pdfWidth: 400 }, charged: 272, points: 0, components: 17 },
      { shown: { kind: 'refused', glyph: 19, reason: 'glyph-outline-depth', pdfWidth: 1000 }, charged: 0, points: 0, components: 0 },
      { shown: 'outline', charged: 1488, points: 76, components: 17 },
    ]);
  });

  it('gives a glyph refused again the error of the first glyph the program refused for that limit', () => {
    // Glyph 20 places glyph 19, so both pass the depth limit; CID 1 selects glyph 19 and CID 2 glyph 20.
    const deeper = syntheticTrueType({
      name: 'Test',
      glyphs: [TRUE_TYPE_GLYPHS[0], { advance: 300, box: [0, 0, 200, 300] }, ...chain, { advance: 300, components: [{ glyph: 19 }] }],
      characters: [],
    });
    const twoDeep: TestObject = { number: 13, body: streamBody('/Filter/ASCIIHexDecode', '000000130014>') };
    const loaded = load(type0Font('/Identity-H', cidFont('/CIDToGIDMap 13 0 R')), [...fontFile2(4, deeper), twoDeep]);
    const errors = inOperation(() => {
      const outlines = fontOutlines(loaded.source, outlineFont(loaded.font), new GlyphOutlineCache());
      return glyphsOf(loaded.font, codes(1, 2, 2)).map(glyph => {
        const result = outlines.outline(glyph);
        return result.kind === 'refused' ? result.error : undefined;
      });
    });
    const [first, second, again] = errors;
    expect([first?.reason, second?.reason, second === first, again === first]).toStrictEqual(['glyph-outline-depth', 'glyph-outline-depth', false, true]);
  });
});

describe('the origin of a TrueType outline', () => {
  it.each([
    [1000, [100, 0, 100, 500, 400, 500, 400, 0], 700],
    [2000, [50, 0, 50, 250, 200, 250, 200, 0], 350],
  ] as const)(
    'moves the outline by lsb − xMin, so that the first phantom point lies on the origin, at %i units per em',
    (unitsPerEm, points, programAdvance) => {
      // The glyf header gives xMin 300 and the points run from x 300 to 600, while hmtx gives the glyph a left side bearing of 100.
      const shifted = {
        advance: 700,
        box: [100, 0, 400, 500],
        data: [...u16(1), ...i16(300, 0, 600, 500), ...u16(3, 0), 1, 1, 1, 1, ...i16(300, 0, 300, 0), ...i16(0, 500, 0, -500)],
      } as const satisfies SyntheticGlyph;
      const bytes = syntheticTrueType({ name: 'Test', glyphs: [TRUE_TYPE_GLYPHS[0], shifted], characters: [], unitsPerEm });
      expect(outlinesOf(type0Font('/Identity-H', cidFont('/CIDToGIDMap/Identity')), fontFile2(4, bytes), codes(1))).toStrictEqual([
        outline(1, path([MOVE, LINE, LINE, LINE, CLOSE], points), programAdvance, 1000),
      ]);
    },
  );
});

describe('damaged programs', () => {
  // The values each byte of a program is changed to in turn.
  const VALUES = [0x00, 0x01, 0x7f, 0x80, 0xff] as const;

  // Every truncation of `bytes`, and every change of one byte to one of VALUES other than the byte there, each with a description.
  function* damaged(bytes: Uint8Array): Generator<readonly [string, Uint8Array]> {
    for (let length = 0; length < bytes.length; length++) {
      yield [`cut to ${String(length)} bytes`, bytes.slice(0, length)];
    }
    for (const [at, byte] of bytes.entries()) {
      for (const value of VALUES) {
        if (value !== byte) {
          const changed = bytes.slice();
          changed[at] = value;
          yield [`byte ${String(at)} set to ${String(value)}`, changed];
        }
      }
    }
  }

  // The shapes of font this file reads, each with the program it embeds and a string that reads every glyph.
  const namedCff = cffTable({ glyphs: NAMED_GLYPHS, keying: { kind: 'name', encoding: ROTATED, supplements: [[0x5a, 34]] } });
  const sweepTrueType = syntheticTrueType({
    name: 'Test',
    glyphs: [
      ...TRUE_TYPE_GLYPHS,
      { advance: 600, box: [10, 0, 500, 200], components: [{ glyph: 1 }, { glyph: 2, offset: [300, 0], words: true, flags: 0x02_00 }] },
    ],
    characters: [],
    cmapSubtables: [
      {
        platform: 3,
        encoding: 0,
        format: 4,
        mappings: [
          [0x41, 1],
          [0x42, 2],
          [0x43, 3],
          [0x44, 4],
        ],
      },
      {
        platform: 3,
        encoding: 1,
        format: 4,
        mappings: [
          [0x41, 4],
          [0x42, 3],
          [0x43, 2],
          [0x44, 1],
        ],
      },
      {
        platform: 1,
        encoding: 0,
        format: 0,
        mappings: [
          [0x41, 2],
          [0x42, 4],
          [0x43, 1],
          [0x44, 3],
        ],
      },
    ],
    post: { names: [0, 'one', 'two', 'three', 'four'] },
    omit: ['name', 'OS/2', 'vhea', 'vmtx'],
  });
  const openTypeCff = syntheticCff({ name: 'Test', glyphs: NAMED_GLYPHS, characters: [], keying: { kind: 'name', encoding: ROTATED }, omit: ['name', 'OS/2'] });
  const shapes: ReadonlyArray<readonly [string, string, Uint8Array, (bytes: Uint8Array) => ReadonlyArray<TestObject>, Uint8Array]> = [
    ['Type1C with WinAnsiEncoding', simpleFont('Type1', '/Encoding/WinAnsiEncoding'), namedCff, type1C, latin1Bytes('ABCD')],
    ['Type1C without an Encoding', simpleFont('Type1'), namedCff, type1C, latin1Bytes('ABCZD')],
    ['Type1C with Differences', simpleFont('Type1', '/Encoding<</Differences[66/A/B]>>'), namedCff, type1C, latin1Bytes('ABCD')],
    ['CIDFontType0C', type0Font('/Identity-H', CID_FONT_TYPE0), cidKeyed(2), cidFontType0C, codes(9, 5, 6, 7)],
    ['TrueType, Symbolic, without an Encoding', simpleFont('TrueType'), sweepTrueType, bytes => fontFile2(4, bytes), latin1Bytes('ABCDE')],
    [
      'TrueType, Nonsymbolic, WinAnsiEncoding',
      simpleFont('TrueType', '/Encoding/WinAnsiEncoding'),
      sweepTrueType,
      bytes => fontFile2(32, bytes),
      latin1Bytes('ABCDE'),
    ],
    [
      'TrueType, neither flag, MacRomanEncoding',
      simpleFont('TrueType', '/Encoding/MacRomanEncoding'),
      sweepTrueType,
      bytes => fontFile2(0, bytes),
      latin1Bytes('ABCDE'),
    ],
    [
      'TrueType, Nonsymbolic, Differences',
      simpleFont('TrueType', '/Encoding<</Differences[65/four/two/missing]>>'),
      sweepTrueType,
      bytes => fontFile2(32, bytes),
      latin1Bytes('ABC'),
    ],
    ['CIDFontType2', type0Font('/Identity-H', cidFont('/CIDToGIDMap/Identity')), sweepTrueType, bytes => fontFile2(4, bytes), codes(1, 2, 3, 4, 5)],
    ['TrueType under CIDFontType0', type0Font('/Identity-H', CID_FONT_TYPE0), sweepTrueType, bytes => fontFile2(4, bytes), codes(1, 2, 3, 4, 5)],
    ['OpenType wrapping CFF', simpleFont('Type1'), openTypeCff, bytes => embedded(32, 'FontFile3', '/Subtype/OpenType', bytes), latin1Bytes('ABCD')],
    [
      'OpenType wrapping glyf',
      simpleFont('TrueType', '/Encoding/WinAnsiEncoding'),
      sweepTrueType,
      bytes => embedded(32, 'FontFile3', '/Subtype/OpenType', bytes),
      latin1Bytes('ABCDE'),
    ],
  ];

  it.each(shapes)('throw nothing but ResourceLimitError for every truncation and changed byte of the program of %s', (_, font, bytes, objects, shown) => {
    const kinds = (program: Uint8Array): Array<GlyphOutlineResult['kind']> => {
      const loaded = load(font, objects(program));
      const outlines = inOperation(() => fontOutlines(loaded.source, outlineFont(loaded.font), new GlyphOutlineCache()));
      return glyphsOf(loaded.font, shown).map(glyph => inOperation(() => outlines.outline(glyph)).kind);
    };
    expect(kinds(bytes).every(kind => kind === 'outline')).toBe(true);
    const escaped: Array<string> = [];
    for (const [damage, program] of damaged(bytes)) {
      const loaded = load(font, objects(program));
      const glyphs = glyphsOf(loaded.font, shown);
      const record = (where: string, error: unknown): void => {
        if (!(error instanceof ResourceLimitError)) {
          escaped.push(`${damage}, ${where}: ${error instanceof Error ? `${error.name}: ${error.message}` : String(error)}`);
        }
      };
      // Each glyph is read in a try of its own, so that a ResourceLimitError for one glyph cannot hide what a later one throws.
      inOperation(() => {
        let outlines: FontOutlines | undefined;
        try {
          outlines = fontOutlines(loaded.source, outlineFont(loaded.font), new GlyphOutlineCache());
        } catch (error) {
          record('fontOutlines', error);
        }
        for (const [index, glyph] of glyphs.entries()) {
          try {
            outlines?.outline(glyph);
          } catch (error) {
            record(`glyph ${String(index)} of the string`, error);
          }
        }
      });
    }
    expect(escaped).toStrictEqual([]);
  });

  const replacements: ReadonlyArray<readonly [string, string, Uint8Array, Uint8Array]> = [
    ['a bare CID-keyed CFF program, for a Type 0 font', type0Font('/Identity-H', cidFont('/CIDToGIDMap/Identity')), cidKeyed(2), codes(9, 5, 6, 7)],
    ['a TrueType program, for a simple font', simpleFont('TrueType', '/Encoding/WinAnsiEncoding'), sweepTrueType, latin1Bytes('ABCDE')],
    ['an OpenType program wrapping CFF, for a simple font', simpleFont('Type1'), openTypeCff, latin1Bytes('ABCD')],
  ];

  it.each(replacements)(
    "throw nothing but ResourceLimitError for every truncation and changed byte of %s read in place of the descriptor's",
    (_, font, bytes, shown) => {
      const loaded = load(font, [descriptor(32, '')]);
      const glyphs = glyphsOf(loaded.font, shown);
      const outlinesOf = (replacement: Uint8Array): FontOutlines =>
        fontOutlines(loaded.source, outlineFont(loaded.font), new GlyphOutlineCache(), undefined, replacement);
      expect(
        inOperation(() => {
          const outlines = outlinesOf(bytes);
          return [outlines.program().kind, ...glyphs.map(glyph => outlines.outline(glyph).kind)];
        }),
      ).toStrictEqual(['drawable', ...glyphs.map(() => 'outline')]);
      const escaped: Array<string> = [];
      inOperation(() => {
        for (const [damage, replacement] of damaged(bytes)) {
          const outlines = outlinesOf(replacement);
          // The status and each glyph are read in a try of their own, so that a ResourceLimitError for one cannot hide what a later one throws.
          const reads: ReadonlyArray<readonly [string, () => void]> = [
            [
              'the program status',
              () => {
                outlines.program();
              },
            ],
            ...glyphs.map((glyph, index): readonly [string, () => void] => [
              `glyph ${String(index)} of the string`,
              () => {
                outlines.outline(glyph);
              },
            ]),
          ];
          for (const [where, read] of reads) {
            try {
              read();
            } catch (error) {
              if (!(error instanceof ResourceLimitError)) {
                escaped.push(`${damage}, ${where}: ${error instanceof Error ? `${error.name}: ${error.message}` : String(error)}`);
              }
            }
          }
        }
      });
      expect(escaped).toStrictEqual([]);
    },
  );
});

// A Type1C simple font of NAMED_GLYPHS, whose built-in encoding gives A code 0x43, B code 0x41 and C code 0x42, with the Encoding entry `encoding` and a FontDescriptor written in the font dictionary with `descriptor`; the program is stream 12.
const writtenInFont = (encoding: string, descriptor = '/Flags 32/FontFile3 12 0 R'): string =>
  `<</Type/Font/Subtype/Type1/BaseFont/Test${encoding}/FontDescriptor<</Type/FontDescriptor/FontName/Test${descriptor}>>>>`;

const ALL_CODES = Uint8Array.from({ length: 256 }, (_, code) => code);

// The program of `writtenInFont`.
const NAMED_PROGRAM = cffTable({ glyphs: NAMED_GLYPHS, keying: { kind: 'name', encoding: ROTATED } });

// The result for each code from 0 to 255 and the processed bytes making the outlines and reading them charge, for the font `font` of a document of its own that holds only the object parsed last in an operation and none between operations, so that each object the outlines read is parsed and charged again, read through outlineFont or, `asWritten`, through the same OutlineFont with the FontDescriptor entry as written; with `provided`, the outlines are read from the program in place of the descriptor's, as for a program fontProvider gives.
const everyCode = (
  font: string,
  objects: ReadonlyArray<TestObject>,
  asWritten: boolean,
  provided?: Uint8Array,
): { readonly results: Array<GlyphOutlineResult>; readonly charged: number } => {
  const loaded = load(font, [...objects, program('/Subtype/Type1C', NAMED_PROGRAM)], {
    parsedObjectCacheBytes: 0,
  });
  const glyphs = glyphsOf(loaded.font, ALL_CODES);
  const read = outlineFont(loaded.font);
  const given = asWritten ? { ...read, descriptor: loaded.font.dictionary.get(pdfName('FontDescriptor').bytes) } : read;
  return inOperation(() => {
    const before = currentMeter().used;
    const outlines = fontOutlines(loaded.source, given, new GlyphOutlineCache(), undefined, provided);
    const results = glyphs.map(glyph => outlines.outline(glyph));
    return { results, charged: currentMeter().used - before };
  });
};

// Each code whose result is a glyph other than .notdef, with the glyph.
const drawnCodes = (results: ReadonlyArray<GlyphOutlineResult>): Array<readonly [number, number]> =>
  results.flatMap((result, code) => (result.kind === 'outline' && result.glyph !== 0 ? [[code, result.glyph] as const] : []));

// Through the built-in encoding, 0x41 is B (glyph 2), 0x42 C (glyph 3) and 0x43 A (glyph 1); a code named A, B or C selects glyph 1, 2 or 3.
const BUILT_IN = [
  [0x41, 2],
  [0x42, 3],
  [0x43, 1],
] as const;

const WRITTEN_IN_FONT: ReadonlyArray<readonly [string, string, ReadonlyArray<TestObject>, ReadonlyArray<readonly [number, number]>]> = [
  [
    'Differences naming codes past 255, in a run crossing 255 to 256',
    writtenInFont('/Encoding<</Differences[254/A/B/C 300/A]>>'),
    [],
    [...BUILT_IN, [254, 1], [255, 2]],
  ],
  ['Differences starting at a negative code', writtenInFont('/Encoding<</Differences[-1/A/B]>>'), [], [[0, 2], ...BUILT_IN]],
  ['Differences naming a new code after a gap', writtenInFont('/Encoding<</Differences[65/A 70/B]>>'), [], [[0x41, 1], ...BUILT_IN.slice(1), [70, 2]]],
  [
    'Differences going back to a code no earlier name gave',
    writtenInFont('/Encoding<</Differences[66/A/B 65/C]>>'),
    [],
    [
      [0x41, 3],
      [0x42, 1],
      [0x43, 2],
    ],
  ],
  [
    'Differences naming a code twice',
    writtenInFont('/Encoding<</Differences[65/A 65/C]>>'),
    [],
    [
      [0x41, 3],
      [0x42, 3],
      [0x43, 1],
    ],
  ],
  [
    'Differences with references to an integer, a name and a string, a name right after the first',
    writtenInFont('/Encoding<</Differences[20 0 R/A 21 0 R 22 0 R/B]>>'),
    [
      { number: 20, body: '66' },
      { number: 21, body: '/C' },
      { number: 22, body: '(x)' },
    ],
    [
      [0x41, 2],
      [0x42, 1],
      [0x43, 3],
      [0x44, 2],
    ],
  ],
  [
    'Differences naming a code again after a reference to an integer',
    writtenInFont('/Encoding<</Differences[65/A 24 0 R 65/C]>>'),
    [{ number: 24, body: '70' }],
    [
      [0x41, 3],
      [0x42, 3],
      [0x43, 1],
    ],
  ],
  [
    'Differences going on after a reference with the code the run before it reached',
    writtenInFont('/Encoding<</Differences[65/A 24 0 R 66/B]>>'),
    [{ number: 24, body: '70' }],
    [
      [0x41, 1],
      [0x42, 2],
      [0x43, 1],
    ],
  ],
  [
    'Differences naming a code after a gap before a reference to a name',
    writtenInFont('/Encoding<</Differences[65/A 68 21 0 R]>>'),
    [{ number: 21, body: '/C' }],
    [[0x41, 1], ...BUILT_IN.slice(1), [0x44, 3]],
  ],
  [
    'a Differences array written as an object of its own',
    writtenInFont('/Encoding<</Differences 26 0 R>>'),
    [{ number: 26, body: '[65/C/A]' }],
    [
      [0x41, 3],
      [0x42, 1],
      [0x43, 1],
    ],
  ],
  ['a Differences entry that is an integer', writtenInFont('/Encoding<</Differences 5>>'), [], BUILT_IN],
  ['a Differences entry that is a dictionary', writtenInFont('/Encoding<</Differences<</A 1>>>>'), [], BUILT_IN],
  [
    'a predefined BaseEncoding',
    writtenInFont('/Encoding<</BaseEncoding/WinAnsiEncoding/Differences[66/C]>>'),
    [],
    [
      [0x41, 1],
      [0x42, 3],
      [0x43, 3],
    ],
  ],
  [
    'a BaseEncoding written as an object of its own',
    writtenInFont('/Encoding<</BaseEncoding 27 0 R/Differences[66/C]>>'),
    [{ number: 27, body: '/MacRomanEncoding' }],
    [
      [0x41, 1],
      [0x42, 3],
      [0x43, 3],
    ],
  ],
  [
    'a BaseEncoding that is not predefined, written as an object of its own',
    writtenInFont('/Encoding<</BaseEncoding 27 0 R/Differences[66/A]>>'),
    [{ number: 27, body: '/StandardEncoding' }],
    [
      [0x41, 2],
      [0x42, 1],
      [0x43, 1],
    ],
  ],
  [
    'an Encoding dictionary written as an object of its own',
    writtenInFont('/Encoding 29 0 R'),
    [{ number: 29, body: '<</Differences[65/C]>>' }],
    [[0x41, 3], ...BUILT_IN.slice(1)],
  ],
  [
    'a descriptor whose Flags and FontFile3 are references and whose MissingWidth is an array',
    writtenInFont('/Encoding<</Differences[66/A]>>', '/Flags 28 0 R/FontFile3 12 0 R/MissingWidth[250]'),
    [{ number: 28, body: '32' }],
    [
      [0x41, 2],
      [0x42, 1],
      [0x43, 1],
    ],
  ],
];

// A simple TrueType font with its descriptor, Flags `flags`, written in the font dictionary, whose program, stream 12, maps U+F041 to glyph 1 through its (3,0) cmap subtable and U+0041 to glyph 2 through its (3,1) subtable: the glyph code 0x41 selects through outlineFont and through the same OutlineFont with the descriptor as written.
const symbolicSelection = (flags: number): Array<number | string> => {
  const bytes = syntheticTrueType({
    name: 'T',
    glyphs: [{ advance: 500 }, { advance: 500, box: [0, 0, 500, 700] }, { advance: 500, box: [0, 0, 500, 300] }],
    characters: [],
    cmapSubtables: [
      { platform: 3, encoding: 0, format: 4, mappings: [[0xf0_41, 1]] },
      { platform: 3, encoding: 1, format: 4, mappings: [[0x41, 2]] },
    ],
  });
  const loaded = load(
    `<</Type/Font/Subtype/TrueType/BaseFont/T/Encoding/WinAnsiEncoding/FontDescriptor<</Type/FontDescriptor/FontName/T/Flags ${String(flags)}/FontFile2 12 0 R>>>>`,
    [program('', bytes)],
  );
  const [glyph] = glyphsOf(loaded.font, Uint8Array.of(0x41));
  const read = outlineFont(loaded.font);
  return [read, { ...read, descriptor: loaded.font.dictionary.get(pdfName('FontDescriptor').bytes) }].map(font =>
    inOperation(() => {
      const result = glyph === undefined ? undefined : fontOutlines(loaded.source, font, new GlyphOutlineCache()).outline(glyph);
      return result?.kind === 'outline' ? result.glyph : String(result?.kind);
    }),
  );
};

// A value outlineFont keeps of a descriptor, written as PDF syntax, with a dictionary's entries in the order it keeps them.
const written = (value: PdfDirectObject | undefined): string => {
  if (value?.kind === 'dictionary') {
    return `<<${[...value.entries.entries()].map(([key, item]) => `/${latin1Text(key)} ${written(item)}`).join(' ')}>>`;
  }
  if (value?.kind === 'integer') {
    return String(value.value);
  }
  return value?.kind === 'reference' ? `${String(value.objectNumber)} ${String(value.generation)} R` : String(value?.kind);
};

// What outlineFont keeps of a Type1C font whose Encoding entry is `encoding` and whose descriptor holds an array and a dictionary as entries.
const keptUnder = (encoding: string): OutlineFont =>
  outlineFont(load(writtenInFont(encoding, '/Flags<</A 1>>/MissingWidth[250]/FontFile3 12 0 R'), [program('/Subtype/Type1C', NAMED_PROGRAM)]).font);

describe('what outlineFont keeps of a descriptor and an Encoding written in the font dictionary, entry by entry', () => {
  it('keeps no array or dictionary written as a descriptor entry, and of an Encoding a bit for each code from 0 to 255 its Differences names', () => {
    const named = new Uint8Array(32);
    // Codes 65 and 66 are bits 1 and 2 of byte 8, and code 255 bit 7 of byte 31; 256 and −1 name no code.
    named[8] = 0b110;
    named[31] = 0x80;
    const differences = keptUnder('/Encoding<</Differences[65/A/B 65/C 255/A/B -1/C]>>');
    expect([written(differences.descriptor), differences.encoding]).toStrictEqual(['<</FontFile3 12 0 R>>', { kind: 'dictionary', predefined: false, named }]);
    // Under a predefined BaseEncoding every code takes its name, so no bit is kept.
    expect(keptUnder('/Encoding<</BaseEncoding/WinAnsiEncoding/Differences[65/A]>>').encoding).toStrictEqual({
      kind: 'dictionary',
      predefined: true,
      named: undefined,
    });
  });
});

describe('what outlineFont keeps of a TrueType descriptor written in the font dictionary', () => {
  it('keeps its Flags, which choose the cmap subtable a code selects its glyph through', () => {
    expect([symbolicSelection(4), symbolicSelection(32)]).toStrictEqual([
      [1, 1],
      [2, 2],
    ]);
  });
});

describe('what each code draws under an Encoding and a descriptor written in the font dictionary', () => {
  it.each(WRITTEN_IN_FONT)('draws every code as the descriptor as written draws it, charged alike, under %s', (_, font, objects, drawn) => {
    const kept = everyCode(font, objects, false);
    const written = everyCode(font, objects, true);
    expect([drawnCodes(kept.results), kept.results, kept.charged]).toStrictEqual([drawn, written.results, written.charged]);
  });
});

describe("what each code draws under an Encoding and a descriptor written in the font dictionary, from a program given in place of the descriptor's", () => {
  it.each(WRITTEN_IN_FONT)('draws every code as the descriptor as written draws it, charged alike, under %s', (_, font, objects, drawn) => {
    // The descriptor names no program, so the outlines are read from the one given, as renderPage reads a program fontProvider gives for a font that embeds none.
    const unembedded = font.replace('/FontFile3 12 0 R', '');
    const kept = everyCode(unembedded, objects, false, NAMED_PROGRAM);
    const written = everyCode(unembedded, objects, true, NAMED_PROGRAM);
    expect([unembedded === font, drawnCodes(kept.results), kept.results, kept.charged]).toStrictEqual([false, drawn, written.results, written.charged]);
  });
});
