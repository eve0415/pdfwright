import type { InspectWarning } from '../../content/inspectWarning.ts';
import type { LoadedDocument } from '../../document/loadDocument.ts';
import type { CMapProvider } from '../../font/cmap/cmapProvider.ts';
import type { TestObject } from '../../testing/pdfBuilder.ts';
import type { TestPage } from '../../testing/textPdf.ts';
import type { ExtractTextOptions, PageGlyph, PageText } from './extractText.ts';

import * as fc from 'fast-check';
import { describe, expect, it, vi } from 'vitest';

import { createBudget } from '../../document/budget.ts';
import { loadDocument } from '../../document/loadDocument.ts';
import { InvalidArgumentError } from '../../error/invalidArgumentError.ts';
import { ResourceLimitError } from '../../error/resourceLimitError.ts';
import { MAX_COMPARED_FONT_STEPS } from '../../font/fontValueComparison.ts';
import { pdfArray, pdfName, pdfReference } from '../../object/pdfObject.ts';
import { buildPdf, latin1Bytes, latin1Text, streamBody } from '../../testing/pdfBuilder.ts';
import { syntheticTrueType } from '../../testing/syntheticTrueType.ts';
import { textPdfBytes } from '../../testing/textPdf.ts';
import {
  UNREADABLE_CONTENT_WARNINGS,
  UNREADABLE_RESOURCES_WARNINGS,
  unreadableContentDocument,
  unreadableResourcesDocument,
} from '../../testing/unreadableContent.ts';

import { extractText } from './extractText.ts';
import { matchText } from './matchText.ts';

// Code 32 is 250 thousandths wide, A (65) 600 and B (66) 500; the descriptor gives descent −200 and ascent 800.
const WIDTHS = [250, ...Array.from({ length: 32 }, () => 0), 600, 500].join(' ');
const SIMPLE_FONT: TestObject = {
  number: 101,
  body: `<</Type/Font/Subtype/Type1/BaseFont/Test/FirstChar 32/LastChar 66/Widths[${WIDTHS}]/FontDescriptor 110 0 R>>`,
};
const SIMPLE_DESCRIPTOR: TestObject = {
  number: 110,
  body: '<</Type/FontDescriptor/FontName/Test/Flags 32/FontBBox[0 -200 1000 800]/ItalicAngle 0/Ascent 800/Descent -200/CapHeight 700/StemV 80>>',
};
// An Identity-H font whose CID 32 is 500 thousandths wide and every other CID 1000, with descent −120 and ascent 880.
const HORIZONTAL_FONT: TestObject = { number: 102, body: '<</Type/Font/Subtype/Type0/BaseFont/Test/Encoding/Identity-H/DescendantFonts[104 0 R]>>' };
const CID_FONT: TestObject = {
  number: 104,
  body: '<</Type/Font/Subtype/CIDFontType2/BaseFont/Test/CIDSystemInfo<</Registry(Adobe)/Ordering(Identity)/Supplement 0>>/DW 1000/W[32[500]]/FontDescriptor 111 0 R>>',
};
const CID_DESCRIPTOR: TestObject = {
  number: 111,
  body: '<</Type/FontDescriptor/FontName/Test/Flags 4/FontBBox[0 -120 1000 880]/ItalicAngle 0/Ascent 880/Descent -120/CapHeight 700/StemV 80>>',
};
const FONTS = [SIMPLE_FONT, SIMPLE_DESCRIPTOR, HORIZONTAL_FONT, CID_FONT, CID_DESCRIPTOR];
const FONT_RESOURCES = '/Font<</F1 101 0 R/H 102 0 R>>';

const extract = (page: TestPage, objects: ReadonlyArray<TestObject> = [], options: ExtractTextOptions = {}): PageText =>
  extractText(loadDocument(textPdfBytes({ pages: [page], objects: [...FONTS, ...objects] })), 0, options);

const glyphs = (content: string, objects: ReadonlyArray<TestObject> = [], resources = FONT_RESOURCES): ReadonlyArray<PageGlyph> =>
  extract({ content, resources }, objects).glyphs;

// A Type 3 font, object `number`, whose procedure for a, object `number` + 1, runs `procedure` with the fonts `font` names.
const type3 = (number: number, procedure: string, font: string): Array<TestObject> => [
  {
    number,
    body: `<</Type/Font/Subtype/Type3/FontBBox[0 0 1000 1000]/FontMatrix[0.001 0 0 0.001 0 0]/CharProcs<</a ${String(number + 1)} 0 R>>/Encoding<</Differences[97/a]>>/FirstChar 97/LastChar 97/Widths[1000]/Resources<</Font<<${font}>>>>>>`,
  },
  { number: number + 1, body: streamBody('', `1000 0 d0 ${procedure}`) },
];

// A tint transform from no ink to the DeviceCMYK colour.
const inkTint = (colour: string): string => `<</FunctionType 2/Domain[0 1]/C0[0 0 0 0]/C1[${colour}]/N 1>>`;

// Rectangles over the whole page in one colour, each a little inside the one before it.
const nestedFills = (count: number, colour: string): string =>
  `${colour} ${Array.from({ length: count }, (_, at) => `${String(at / 10)} ${String(at / 10)} ${String(600 - at / 5)} ${String(800 - at / 5)} re f`).join(' ')}`;

// A Type 3 font, object `number`, whose procedure for A starts with `operator` and fills a square.
const squareFont = (number: number, operator: string): Array<TestObject> => [
  {
    number,
    body: `<</Type/Font/Subtype/Type3/FontBBox[0 0 1000 1000]/FontMatrix[0.001 0 0 0.001 0 0]/CharProcs<</A ${String(number + 1)} 0 R>>/Encoding<</Differences[65/A]>>/FirstChar 65/LastChar 65/Widths[1000]>>`,
  },
  { number: number + 1, body: streamBody('', `1000 0 ${operator} 0 0 700 700 re f`) },
];

// A catalog whose Version lies in an object stream of two members, which a maxObjectStreamMembers of 1 refuses to read.
const versionInObjectStream = (content: string): Uint8Array =>
  buildPdf([
    {
      xref: 'stream',
      objects: [
        { number: 1, body: '<</Type/Catalog/Pages 2 0 R/Version 7 0 R>>' },
        { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
        { number: 3, body: `<</Type/Page/Parent 2 0 R/MediaBox[0 0 600 800]/Contents 4 0 R/Resources<<${FONT_RESOURCES}>>>>` },
        { number: 4, body: streamBody('', content) },
        ...FONTS,
      ],
      objectStreams: [
        {
          number: 20,
          members: [
            { number: 7, body: '/2.0' },
            { number: 8, body: 'null' },
          ],
        },
      ],
      trailer: '/Root 1 0 R',
    },
  ]).bytes;

// What extracting a page charges that shows A in `sequences` sequences with the tag, which name one property list whose ActualText is a string of `length` characters.
const chargedNaming = (tag: string, sequences: number, length: number): number => {
  const document = loadDocument(
    textPdfBytes({
      pages: [
        {
          content: `BT /F1 10 Tf ${Array.from({ length: sequences }, () => `/${tag} /P BDC (A) Tj EMC`).join(' ')} ET`,
          resources: `${FONT_RESOURCES}/Properties<</P 120 0 R>>`,
        },
      ],
      objects: [...FONTS, { number: 120, body: `<</ActualText(${'x'.repeat(length)})>>` }],
    }),
  );
  const budget = createBudget([document]);
  budget.run(() => extractText(document, 0));
  return budget.processedBytes.spent;
};

// What extracting that page charges more for an ActualText 800 characters longer.
const chargedForLongerText = (tag: string, sequences: number): number => chargedNaming(tag, sequences, 1000) - chargedNaming(tag, sequences, 200);

const round = (values: ReadonlyArray<number>): Array<number> => values.map(value => Math.round(value * 1e6) / 1e6 + 0);

const origins = (shown: ReadonlyArray<PageGlyph>): Array<Array<number>> => shown.map(glyph => round(glyph.origin));

const at = (shown: ReadonlyArray<PageGlyph>, index: number): PageGlyph => {
  const glyph = shown[index];
  if (glyph === undefined) {
    throw new Error(`no glyph ${String(index)} among ${String(shown.length)}`);
  }
  return glyph;
};

const one = (shown: ReadonlyArray<PageGlyph>): PageGlyph => {
  if (shown.length !== 1) {
    throw new Error(`expected one glyph, found ${String(shown.length)}`);
  }
  return at(shown, 0);
};

const toUnicode = (entries: string): TestObject => ({
  number: 130,
  body: streamBody(
    '',
    `/CIDInit /ProcSet findresource begin 12 dict begin begincmap 1 begincodespacerange <00> <FF> endcodespacerange ${entries} endcmap end end`,
  ),
});
const simple = (encoding: string, extra = ''): TestObject => ({
  number: 105,
  body: `<</Type/Font/Subtype/Type1/BaseFont/Test/FirstChar 65/LastChar 66/Widths[600 500]/Encoding ${encoding}${extra}/FontDescriptor 110 0 R>>`,
});
const textOf = (content: string, objects: ReadonlyArray<TestObject>, options: ExtractTextOptions = {}): Array<Array<unknown>> =>
  extract({ content, resources: '/Font<</T 105 0 R>>' }, objects, options).glyphs.map(glyph => [glyph.text, glyph.toUnicode, glyph.encodingText, glyph.reason]);

const type0 = (encoding: string, ordering: string, extra = ''): ReadonlyArray<TestObject> => [
  { number: 105, body: `<</Type/Font/Subtype/Type0/BaseFont/Test/Encoding ${encoding}/DescendantFonts[106 0 R]${extra}>>` },
  {
    number: 106,
    body: `<</Type/Font/Subtype/CIDFontType2/BaseFont/Test/CIDSystemInfo<</Registry(Adobe)/Ordering(${ordering})/Supplement 0>>/DW 1000/FontDescriptor 111 0 R>>`,
  },
];
const cmapFile = (name: string, body: string): Uint8Array =>
  latin1Bytes(
    `/CIDInit /ProcSet findresource begin 12 dict begin begincmap /CMapName /${name} def ${body} endcmap CMapName currentdict /CMap defineresource pop end end`,
  );
// CID 2115 is 山 in Adobe-Japan1; the provider's maps are cut down to that one character.
const PROVIDED = new Map([
  ['Adobe-Japan1-UCS2', cmapFile('Adobe-Japan1-UCS2', '1 begincodespacerange <0000> <FFFF> endcodespacerange 1 beginbfchar <0843> <5C71> endbfchar')],
  [
    '90ms-RKSJ-H',
    cmapFile(
      '90ms-RKSJ-H',
      '/CIDSystemInfo 3 dict dup begin /Registry (Adobe) def /Ordering (Japan1) def /Supplement 2 def end def 2 begincodespacerange <00> <80> <8140> <9FFC> endcodespacerange 1 begincidchar <8E52> 2115 endcidchar',
    ),
  ],
]);
const provider: CMapProvider = { cmap: name => PROVIDED.get(name) };

const spans = (content: string, resources = FONT_RESOURCES, objects: ReadonlyArray<TestObject> = []): PageText => extract({ content, resources }, objects);

const vertical = (cidFont: string): ReadonlyArray<TestObject> => [
  { number: 105, body: '<</Type/Font/Subtype/Type0/BaseFont/Test/Encoding/Identity-V/DescendantFonts[106 0 R]>>' },
  {
    number: 106,
    body: `<</Type/Font/Subtype/CIDFontType2/BaseFont/Test/CIDSystemInfo<</Registry(Adobe)/Ordering(Identity)/Supplement 0>>/DW 1000${cidFont}/FontDescriptor 111 0 R>>`,
  },
];
const boxes = (shown: ReadonlyArray<PageGlyph>): Array<unknown> =>
  shown.map(glyph => [glyph.writingMode, round(glyph.origin), round(glyph.advance), round(glyph.quad)]);

// A Type 3 font whose glyph a is drawn by the procedure given, with an ExtGState Opaque of its own.
const type3Font = (procedure: string): ReadonlyArray<TestObject> => [
  {
    number: 105,
    body: '<</Type/Font/Subtype/Type3/FontBBox[0 0 1000 1000]/FontMatrix[0.001 0 0 0.001 0 0]/CharProcs<</a 106 0 R>>/Encoding<</Differences[97/a]>>/FirstChar 97/LastChar 97/Widths[1000]/Resources<</ExtGState<</Opaque<</ca 1/CA 1>>>>>>>>',
  },
  { number: 106, body: streamBody('', procedure) },
];

// A Type 3 font whose code 97 (a) is `width` glyph units wide, 1000 when omitted, and drawn by one procedure.
const type3Glyphs = (
  content: string,
  { matrix, bbox = '0 0 0 0', width = 1000, procedure }: { matrix: string; bbox?: string; width?: number; procedure: string },
): ReadonlyArray<PageGlyph> =>
  glyphs(
    content,
    [
      {
        number: 105,
        body: `<</Type/Font/Subtype/Type3/FontBBox[${bbox}]/FontMatrix[${matrix}]/CharProcs<</a 106 0 R>>/Encoding<</Differences[97/a]>>/FirstChar 97/LastChar 97/Widths[${String(width)}]>>`,
      },
      { number: 106, body: streamBody('', procedure) },
    ],
    '/Font<</T 105 0 R>>',
  );

const shownIn = (content: string, cidFont = ''): ReadonlyArray<PageGlyph> => glyphs(content, vertical(cidFont), '/Font<</V 105 0 R>>');

const notdef = (content: string, objects: ReadonlyArray<TestObject>): Array<Array<unknown>> =>
  glyphs(content, objects, '/Font<</T 105 0 R>>').map(glyph => [glyph.notdef, glyph.reason, glyph.actualText]);

const cidNotdefFont = (map: string): ReadonlyArray<TestObject> => [
  { number: 105, body: '<</Type/Font/Subtype/Type0/BaseFont/Test/Encoding/Identity-H/DescendantFonts[106 0 R]/ToUnicode 107 0 R>>' },
  {
    number: 106,
    body: `<</Type/Font/Subtype/CIDFontType2/BaseFont/Test/CIDSystemInfo<</Registry(Adobe)/Ordering(Identity)/Supplement 0>>/CIDToGIDMap ${map}/FontDescriptor 111 0 R>>`,
  },
  { number: 107, body: streamBody('', 'begincmap 1 begincodespacerange <0000> <FFFF> endcodespacerange 1 beginbfchar <0001> <0041> endbfchar endcmap') },
  { number: 108, body: streamBody('', '\u0000\u0000\u0000\u0000') },
];

const clipped = (clip: string): Array<string> => glyphs(`${clip} BT /F1 10 Tf 100 200 Td (A) Tj ET`).map(glyph => glyph.clip);

// How much of the core box of an A at (100, 200), 100–106 by 198.8–208, a clip and white fills painted after it hide.
const coreHiddenUnder = (clip: string, fills = ''): Array<string> =>
  glyphs(`${clip} BT /F1 10 Tf 100 200 Td (A) Tj ET 1 g ${fills}`).map(glyph => glyph.coreHidden);

// Whether a glyph at (100, 200) drawn under a clip is covered by white fills painted after it.
const coveredUnder = (clip: string, fills: string): Array<boolean> =>
  glyphs(`${clip} BT /F1 10 Tf 100 200 Td (A) Tj ET 1 g ${fills}`).map(glyph => glyph.covered);

// A Type 0 font whose embedded Encoding CMap maps codes 0–255 to CIDs 0–255 and uses 90ms-RKSJ-H for the rest, and whose ToUnicode maps <0001> to 山 and <8E52> to X.
const usingUnavailable = (codespace: string): ReadonlyArray<TestObject> => [
  ...type0('131 0 R', 'Japan1', '/ToUnicode 132 0 R'),
  {
    number: 131,
    body: streamBody(
      '/Type/CMap/CMapName/Embedded',
      `/90ms-RKSJ-H usecmap begincmap 1 begincodespacerange ${codespace} endcodespacerange 1 begincidrange <0000> <00FF> 0 endcidrange endcmap`,
    ),
  },
  {
    number: 132,
    body: streamBody('', 'begincmap 1 begincodespacerange <0000> <FFFF> endcodespacerange 2 beginbfchar <0001> <5C71> <8E52> <0058> endbfchar endcmap'),
  },
];

// Each glyph's CID, text, reason, position and ToUnicode text, and whether the cmap-unavailable warnings name 90ms-RKSJ-H, for <0001> <8E52> <0001> shown in that font.
const readUsingUnavailable = (codespace: string): Array<unknown> => {
  const text = extract({ content: 'BT /T 10 Tf <0001> Tj <8E52> Tj <0001> Tj ET', resources: '/Font<</T 105 0 R>>' }, usingUnavailable(codespace));
  return [
    text.glyphs.map(glyph => [glyph.cid, glyph.text, glyph.reason, glyph.positionKnown, glyph.toUnicode]),
    text.warnings.filter(warning => warning.code === 'cmap-unavailable').map(warning => warning.detail.includes('90ms-RKSJ-H')),
  ];
};

// A Type 0 font, T or V, whose CIDFontType2 descendant embeds the program as FontFile2, every glyph 1000 thousandths wide.
const embeddedFont = (encoding: 'Identity-H' | 'Identity-V', program: Uint8Array): ReadonlyArray<TestObject> => [
  { number: 105, body: `<</Type/Font/Subtype/Type0/BaseFont/Test/Encoding/${encoding}/DescendantFonts[106 0 R]>>` },
  {
    number: 106,
    body: '<</Type/Font/Subtype/CIDFontType2/BaseFont/Test/CIDSystemInfo<</Registry(Adobe)/Ordering(Identity)/Supplement 0>>/DW 1000/FontDescriptor 113 0 R>>',
  },
  { number: 113, body: `${CID_DESCRIPTOR.body.slice(0, -2)}/FontFile2 114 0 R>>` },
  { number: 114, body: streamBody('', latin1Text(program)) },
];

// The glyph the embedded cmap gives 山, and whether the program lacks a usable cmap, for each font of a page showing one glyph of such a font.
const embeddedCmap = (program: Uint8Array): ReadonlyArray<unknown> =>
  extract({ content: 'BT /T 10 Tf <0001> Tj ET', resources: '/Font<</T 105 0 R>>' }, embeddedFont('Identity-H', program)).fonts.map(font => [
    font.cmap?.glyph(0x5c_71),
    font.cmapMissing,
  ]);

// A Type 3 font whose code 97 (a) is one unit wide and drawn by a procedure with d1 box 0 0 1 1, which its FontMatrix moves `shift` units sideways.
const shiftedType3 = (number: number, shift: string): ReadonlyArray<TestObject> => [
  {
    number,
    body: `<</Type/Font/Subtype/Type3/FontBBox[0 0 1 1]/FontMatrix[1 0 0 1 ${shift} 0]/CharProcs<</a ${String(number + 1)} 0 R>>/Encoding<</Differences[97/a]>>/FirstChar 97/LastChar 97/Widths[1]>>`,
  },
  { number: number + 1, body: streamBody('', '1 0 0 0 1 1 d1 0 0 1 1 re f') },
];

// A closed path of 100 teeth 100 wide and 600 high from y 0, whose 201 edges each span most of the height, then `end`.
const teeth = (end: string): string =>
  ['0 0 m', ...Array.from({ length: 100 }, (_, index) => `${String(100 * index + 50)} 600 l ${String(100 * index + 100)} 0 l`), 'h', end].join(' ');
const FILLS = Array.from({ length: 20 }, (_, index) => `${String(10 + 4 * index)} 50 3 3 re f`).join(' ');

describe('text extraction', () => {
  it('places each glyph at the origin the text rendering matrix gives, with its advance and advance box', () => {
    const shown = glyphs('BT /F1 10 Tf 100 200 Td (AB) Tj ET');
    const [a, b] = [at(shown, 0), at(shown, 1)];
    expect(shown).toHaveLength(2);
    // 9.4.4: Trm = [Tfs×Th 0 0 Tfs 0 Trise] × Tm × CTM; the box spans w0 = 0.6 and descent −0.2 to ascent 0.8, times Tfs 10.
    expect([latin1Text(a.code), a.font, round(a.origin), round(a.advance), round(a.quad), a.fontSize]).toStrictEqual([
      'A',
      '101.0',
      [100, 200],
      [6, 0],
      [100, 198, 106, 198, 106, 208, 100, 208],
      10,
    ]);
    expect([b.index, round(b.origin), round(b.advance)]).toStrictEqual([1, [106, 200], [5, 0]]);
  });

  it('adds character spacing to every glyph', () => {
    // 9.4.4: tx = ((w0 − Tj/1000) × Tfs + Tc + Tw) × Th = 0.6 × 10 + 2.
    const shown = glyphs('BT /F1 10 Tf 2 Tc 100 200 Td (AB) Tj ET');
    expect([origins(shown), round(at(shown, 0).advance)]).toStrictEqual([
      [
        [100, 200],
        [108, 200],
      ],
      [8, 0],
    ]);
  });

  it('adds word spacing to single-byte code 32 only, never to a two-byte code 32', () => {
    // 9.3.3: word spacing applies to "the single-byte character code 32 in a string when using a simple font or a composite font that defines code 32 as a single-byte code".
    expect(origins(glyphs('BT /F1 10 Tf 5 Tw 100 200 Td ( A) Tj ET'))).toStrictEqual([
      [100, 200],
      [107.5, 200],
    ]);
    expect(origins(glyphs('BT /H 10 Tf 5 Tw 100 200 Td <00200041> Tj ET'))).toStrictEqual([
      [100, 200],
      [105, 200],
    ]);
  });

  it('scales the box and the horizontal spacing by the horizontal scaling', () => {
    // 9.3.4: Th = Tz / 100 scales the glyph and Tc and Tw in horizontal writing: (0.6 × 10 + 1) × 0.5.
    const shown = glyphs('BT /F1 10 Tf 50 Tz 1 Tc 100 200 Td (AB) Tj ET');
    expect([round(at(shown, 0).quad), round(at(shown, 0).advance), round(at(shown, 1).origin)]).toStrictEqual([
      [100, 198, 103, 198, 103, 208, 100, 208],
      [3.5, 0],
      [103.5, 200],
    ]);
  });

  it('moves to the next line by the leading with T*, the quote and the double quote', () => {
    // Table 108 and Table 109: T*, ' and " move to the next line by −TL; " also sets Tw and Tc.
    const shown = glyphs('BT /F1 10 Tf 12 TL 50 700 Td (A) Tj T* (A) Tj (A) \' 3 1 (A B) " ET');
    expect(origins(shown)).toStrictEqual([
      [50, 700],
      [50, 688],
      [50, 676],
      [50, 664],
      [57, 664],
      [63.5, 664],
    ]);
  });

  it('raises the origin by the text rise', () => {
    expect(origins(glyphs('BT /F1 10 Tf 3 Ts 100 200 Td (A) Tj ET'))).toStrictEqual([[100, 203]]);
  });

  it('subtracts TJ numbers from the position of the next glyph', () => {
    // Table 109: a TJ number "shall be subtracted from the current horizontal or vertical coordinate", in thousandths of text space.
    expect(origins(glyphs('BT /F1 10 Tf 100 200 Td [(A) -500 (B)] TJ ET'))).toStrictEqual([
      [100, 200],
      [111, 200],
    ]);
  });

  it('transforms by the text matrix and the CTM', () => {
    const scaled = one(glyphs('2 0 0 2 10 20 cm BT /F1 10 Tf 1 0 0 1 5 5 Tm (A) Tj ET'));
    expect([round(scaled.origin), round(scaled.advance), scaled.fontSize]).toStrictEqual([[20, 30], [12, 0], 20]);
    const rotated = one(glyphs('BT /F1 10 Tf 0 1 -1 0 300 300 Tm (A) Tj ET'));
    expect([round(rotated.origin), round(rotated.advance), round(rotated.quad)]).toStrictEqual([
      [300, 300],
      [0, 6],
      [302, 300, 302, 306, 292, 306, 292, 300],
    ]);
  });

  it('places text in a form by its Matrix and names the form as the source', () => {
    const form = {
      number: 120,
      body: streamBody(`/Type/XObject/Subtype/Form/BBox[0 0 500 500]/Matrix[1 0 0 1 50 60]/Resources<<${FONT_RESOURCES}>>`, 'BT /F1 10 Tf (A) Tj ET'),
    };
    const glyph = one(extract({ content: '/X Do', resources: '/XObject<</X 120 0 R>>' }, [form]).glyphs);
    expect([round(glyph.origin), glyph.source]).toStrictEqual([[50, 60], { kind: 'form', reference: pdfReference(120, 0), inPattern: false }]);
  });

  it('reads annotation appearances only when asked, under the appearance matrix', () => {
    // 12.5.5: the BBox [0 0 100 50] is mapped onto the Rect [200 300 400 400], a scale of 2 and a translation of (200, 300).
    const appearance = {
      number: 121,
      body: streamBody(`/Type/XObject/Subtype/Form/BBox[0 0 100 50]/Resources<<${FONT_RESOURCES}>>`, 'BT /F1 10 Tf 10 10 Td (A) Tj ET'),
    };
    const annotation = { number: 122, body: '<</Type/Annot/Subtype/FreeText/Rect[200 300 400 400]/F 4/AP<</N 121 0 R>>>>' };
    const page: TestPage = { content: '', resources: FONT_RESOURCES, entries: '/Annots[122 0 R]' };
    expect(extract(page, [appearance, annotation]).glyphs).toStrictEqual([]);
    const glyph = one(extract(page, [appearance, annotation], { annotations: 'printable' }).glyphs);
    expect([round(glyph.origin), glyph.fontSize, glyph.source]).toStrictEqual([[220, 320], 20, { kind: 'annotation', index: 0 }]);
  });

  it('reports the marked-content sequences and MCIDs each glyph lies in', () => {
    const glyph = one(glyphs('/P <</MCID 3>> BDC /Artifact BMC BT /F1 10 Tf (A) Tj ET EMC EMC'));
    expect(glyph.markedContent.map(({ tag, mcid }) => [latin1Text(tag), mcid])).toStrictEqual([
      ['P', 3],
      ['Artifact', undefined],
    ]);
  });

  it('shares one list of marked-content sequences between the glyphs shown while the same sequences are open', () => {
    // The second BMC opens a sequence and the first EMC ends it, so the glyphs before, inside and after it have lists of their own.
    const lists = glyphs('/P <</MCID 3>> BDC BT /F1 10 Tf (A) Tj (AB) Tj /Q BMC (A) Tj (B) Tj EMC (A) Tj ET EMC').map(glyph => glyph.markedContent);
    expect(lists.map(list => list.map(({ tag, mcid }) => [latin1Text(tag), mcid]))).toStrictEqual([
      [['P', 3]],
      [['P', 3]],
      [['P', 3]],
      [
        ['P', 3],
        ['Q', undefined],
      ],
      [
        ['P', 3],
        ['Q', undefined],
      ],
      [['P', 3]],
    ]);
    expect(lists.map(list => lists.indexOf(list))).toStrictEqual([0, 0, 0, 3, 3, 5]);
  });

  it('shares tag arrays with equal decoded bytes even past the stream’s shared names', () => {
    const names = Array.from({ length: 130 }, (_, index) => `/P${String(index)} MP`).join(' ');
    const suffix = 'q'.repeat(199);
    const content = (first: string): string =>
      `${names} BT /F1 10 Tf /T${suffix} BMC ${first} EMC /U${suffix} BMC (B) Tj EMC /#54${suffix} <</MCID 3>> BDC (A) Tj EMC ET`;
    using spell = vi.spyOn(String, 'fromCharCode');
    glyphs(content('(A) Tj'));
    const spellings = spell.mock.calls.filter(bytes => bytes.length === 200).length;
    spell.mockClear();
    const shown = glyphs(content('(A) Tj (B) Tj'));
    const tags = shown.flatMap(glyph => glyph.markedContent.map(({ tag }) => tag));
    expect(shown.map(glyph => [glyph.text, glyph.markedContent.map(({ tag, mcid }) => [latin1Text(tag), mcid])])).toStrictEqual([
      ['A', [[`T${suffix}`, undefined]]],
      ['B', [[`T${suffix}`, undefined]]],
      ['B', [[`U${suffix}`, undefined]]],
      ['A', [[`T${suffix}`, 3]]],
    ]);
    expect(tags.map(tag => tags.indexOf(tag))).toStrictEqual([0, 0, 2, 0]);
    expect(spell.mock.calls.filter(bytes => bytes.length === 200)).toHaveLength(spellings);
  });

  it('reports the code, CID, glyph index and text layers the font gives', () => {
    // 9.7.4.2, Table 117: a CIDToGIDMap stream gives the glyph index of CID n in bytes 2n and 2n + 1, here glyph 7 for CID 65 at bytes 130 and 131.
    const mapped: ReadonlyArray<TestObject> = [
      { number: 105, body: '<</Type/Font/Subtype/Type0/BaseFont/Test/Encoding/Identity-H/DescendantFonts[106 0 R]>>' },
      {
        number: 106,
        body: '<</Type/Font/Subtype/CIDFontType2/BaseFont/Test/CIDSystemInfo<</Registry(Adobe)/Ordering(Identity)/Supplement 0>>/DW 1000/CIDToGIDMap 107 0 R/FontDescriptor 111 0 R>>',
      },
      { number: 107, body: streamBody('', `${'\u0000'.repeat(130)}\u0000\u0007`) },
    ];
    const glyph = one(glyphs('BT /T 10 Tf <0041> Tj ET', mapped, '/Font<</T 105 0 R>>'));
    expect([[...glyph.code], glyph.cid, glyph.gid, glyph.toUnicode, glyph.encodingText, glyph.notdef, glyph.writingMode]).toStrictEqual([
      [0, 65],
      65,
      7,
      null,
      null,
      false,
      0,
    ]);
  });

  it('refuses a document loadDocument did not return, even a copy of one', () => {
    const copy = { ...loadDocument(textPdfBytes({ pages: [{}] })) };
    expect(() => extractText(copy, 0)).toThrow(InvalidArgumentError);
  });

  it('lists the fonts glyphs are shown with in the order of first use, with whether each is a simple TrueType font', () => {
    const trueType: TestObject = {
      number: 105,
      body: '<</Type/Font/Subtype/TrueType/BaseFont/Test/FirstChar 65/LastChar 65/Widths[600]/FontDescriptor 110 0 R>>',
    };
    const text = extract(
      { content: 'BT /H 10 Tf <0041> Tj /F1 10 Tf (A) Tj /T 10 Tf (A) Tj /H 10 Tf <0041> Tj ET', resources: '/Font<</F1 101 0 R/H 102 0 R/T 105 0 R>>' },
      [trueType],
    );
    expect(text.fonts.map(font => [font.key, font.simpleTrueType, font.cmap, font.cmapMissing])).toStrictEqual([
      ['102.0', false, undefined, false],
      ['101.0', false, undefined, false],
      ['105.0', true, undefined, false],
    ]);
  });

  it('reports no cmap for a simple TrueType font, though it embeds a program with a (3,1) cmap', () => {
    const program = syntheticTrueType({ name: 'Test', glyphs: [{ advance: 1000 }, { advance: 1000, box: [100, 0, 900, 700] }], characters: [[0x41, 1]] });
    const text = extract({ content: 'BT /T 10 Tf (A) Tj ET', resources: '/Font<</T 205 0 R>>' }, [
      { number: 205, body: '<</Type/Font/Subtype/TrueType/BaseFont/Test/FirstChar 65/LastChar 65/Widths[600]/FontDescriptor 210 0 R>>' },
      { number: 210, body: '<</Type/FontDescriptor/FontName/Test/Flags 32/FontFile2 211 0 R>>' },
      { number: 211, body: streamBody('', latin1Text(program)) },
    ]);
    expect(text.fonts).toStrictEqual([{ key: '205.0', cmap: undefined, cmapMissing: false, simpleTrueType: true }]);
  });

  it('reports a CIDFontType2 font whose embedded program has no readable cmap', () => {
    // ISO 32000-1:2008, Table 122: FontFile2 holds the TrueType program; the first 20 bytes of one end inside its table directory.
    const program = syntheticTrueType({ name: 'Test', glyphs: [{ advance: 1000 }, { advance: 1000, box: [100, 0, 900, 700] }], characters: [[0x5c_71, 1]] });
    expect([embeddedCmap(program), embeddedCmap(program.subarray(0, 20))]).toStrictEqual([[[1, false]], [[undefined, true]]]);
  });

  it('counts a string the font cannot split as one glyph against maxGlyphs', () => {
    const font: TestObject = { number: 105, body: '<</Type/Font/Subtype/Type0/BaseFont/Test/Encoding/90ms-RKSJ-H/DescendantFonts[104 0 R]>>' };
    const page = { content: 'BT /J 10 Tf <8341> Tj <8341> Tj ET', resources: '/Font<</J 105 0 R>>' };
    expect(extract(page, [font], { maxGlyphs: 2 }).glyphs.map(glyph => glyph.reason)).toStrictEqual([
      'predefined-cmap-unavailable',
      'predefined-cmap-unavailable',
    ]);
    expect(() => extract(page, [font], { maxGlyphs: 1 })).toThrow(ResourceLimitError);
    expect(() => extract(page, [font], { maxGlyphs: 1 })).toThrow(expect.objectContaining({ reason: 'max-glyphs' }));
  });

  it('reports a page that fills rectangles and shows no glyphs', () => {
    const text = extract({ content: '1 g 0 0 600 800 re f 0 g 10 10 20 20 re f' });
    expect([text.glyphs, text.complete, text.warnings]).toStrictEqual([[], true, []]);
  });

  it.each([
    ['a non-integer MCID', '<</MCID 3.5>>', undefined],
    ['an MCID given by reference', '<</MCID 140 0 R>>', 7],
    ['an MCID that is not a number', '<</MCID (x)>>', undefined],
  ])('reads %s', (_, properties, mcid) => {
    // 14.7.4.2: MCID is an integer marked-content identifier.
    const glyph = one(glyphs(`/P ${properties} BDC BT /F1 10 Tf (A) Tj ET EMC`, [{ number: 140, body: '7' }]));
    expect(glyph.markedContent.map(sequence => sequence.mcid)).toStrictEqual([mcid]);
  });

  it('estimates the extent of a font without a descriptor', () => {
    // Without Descent, Ascent or FontBBox, and with no standard font's metrics to fall back on, the box spans the default −200 to 800 thousandths: at 10 points from (100, 200), 198 to 208.
    const font: TestObject = { number: 105, body: '<</Type/Font/Subtype/Type1/BaseFont/Test/FirstChar 65/LastChar 65/Widths[600]>>' };
    const glyph = one(glyphs('BT /T 10 Tf 100 200 Td (A) Tj ET', [font], '/Font<</T 105 0 R>>'));
    const described = one(glyphs('BT /F1 10 Tf 100 200 Td (A) Tj ET'));
    expect([round(glyph.quad), glyph.extentEstimated, described.extentEstimated]).toStrictEqual([[100, 198, 106, 198, 106, 208, 100, 208], true, false]);
  });

  it('names the innermost form as the source of text in a form drawn in an annotation appearance or a soft mask', () => {
    const form: TestObject = {
      number: 120,
      body: streamBody(`/Type/XObject/Subtype/Form/BBox[0 0 600 800]/Resources<<${FONT_RESOURCES}>>`, 'BT /F1 10 Tf (A) Tj ET'),
    };
    const appearance: TestObject = {
      number: 121,
      body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 600 800]/Resources<</XObject<</X 120 0 R>>>>', '/X Do'),
    };
    const annotation: TestObject = { number: 122, body: '<</Type/Annot/Subtype/FreeText/Rect[0 0 600 800]/F 4/AP<</N 121 0 R>>>>' };
    const mask: TestObject = {
      number: 125,
      body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 600 800]/Group<</S/Transparency/CS/DeviceGray>>/Resources<</XObject<</X 120 0 R>>>>', '/X Do'),
    };
    const annotated = extract({ content: '', entries: '/Annots[122 0 R]' }, [form, appearance, annotation], { annotations: 'printable' });
    const masked = extract({ content: '/M gs', resources: '/ExtGState<</M<</SMask<</S/Luminosity/G 125 0 R>>>>>>' }, [form, mask]);
    expect([...annotated.glyphs, ...masked.glyphs].map(glyph => glyph.source)).toStrictEqual([
      { kind: 'form', reference: pdfReference(120, 0), inPattern: false },
      { kind: 'form', reference: pdfReference(120, 0), inPattern: false },
    ]);
  });

  it('keeps a string the font cannot split as one entry and loses the position after it', () => {
    const font: TestObject = { number: 105, body: '<</Type/Font/Subtype/Type0/BaseFont/Test/Encoding/90ms-RKSJ-H/DescendantFonts[104 0 R]>>' };
    const shown = glyphs('BT /F1 10 Tf 100 200 Td (A) Tj /J 10 Tf <8341> Tj /F1 10 Tf (A) Tj 0 -20 Td (A) Tj ET', [font], '/Font<</F1 101 0 R/J 105 0 R>>');
    expect(shown.map(glyph => [[...glyph.code], glyph.font, round(glyph.origin), glyph.positionKnown])).toStrictEqual([
      [[65], '101.0', [100, 200], true],
      [[0x83, 0x41], '105.0', [106, 200], true],
      [[65], '101.0', [106, 200], false],
      [[65], '101.0', [100, 180], true],
    ]);
  });

  it('places each glyph of two strings of different lengths at the text matrix in force when it is shown', () => {
    // A scaled and rotated CTM, Tz, Tc, Ts and a TJ number between the strings; the second font has no Widths, so the position is lost after its first glyph.
    const unknown: TestObject = { number: 105, body: '<</Type/Font/Subtype/Type1/BaseFont/Unknown>>' };
    const shown = glyphs(
      '1.2 0.5 -0.75 1.6 300 40 cm BT /F1 12 Tf 80 Tz 1.5 Tc 3 Ts 10 20 Td [(AB A) -250 (BAABBA)] TJ /U 10 Tf (AB) Tj ET',
      [unknown],
      '/Font<</F1 101 0 R/U 105 0 R>>',
    );
    expect(shown.map(glyph => [[...glyph.code], round(glyph.origin), round(glyph.advance), round(glyph.quad), glyph.positionKnown])).toStrictEqual([
      [[65], [294.75, 81.8], [8.352, 3.48], [296.55, 77.96, 303.462, 80.84, 294.462, 100.04, 287.55, 97.16], true],
      [[66], [303.102, 85.28], [7.2, 3], [304.902, 81.44, 310.662, 83.84, 301.662, 103.04, 295.902, 100.64], true],
      [[32], [310.302, 88.28], [4.32, 1.8], [312.102, 84.44, 314.982, 85.64, 305.982, 104.84, 303.102, 103.64], true],
      [[65], [314.622, 90.08], [8.352, 3.48], [316.422, 86.24, 323.334, 89.12, 314.334, 108.32, 307.422, 105.44], true],
      [[66], [325.854, 94.76], [7.2, 3], [327.654, 90.92, 333.414, 93.32, 324.414, 112.52, 318.654, 110.12], true],
      [[65], [333.054, 97.76], [8.352, 3.48], [334.854, 93.92, 341.766, 96.8, 332.766, 116, 325.854, 113.12], true],
      [[65], [341.406, 101.24], [8.352, 3.48], [343.206, 97.4, 350.118, 100.28, 341.118, 119.48, 334.206, 116.6], true],
      [[66], [349.758, 104.72], [7.2, 3], [351.558, 100.88, 357.318, 103.28, 348.318, 122.48, 342.558, 120.08], true],
      [[66], [356.958, 107.72], [7.2, 3], [358.758, 103.88, 364.518, 106.28, 355.518, 125.48, 349.758, 123.08], true],
      [[65], [364.158, 110.72], [8.352, 3.48], [365.958, 106.88, 372.87, 109.76, 363.87, 128.96, 356.958, 126.08], true],
      [[65], [372.51, 114.2], [0, 0], [374.01, 111, 374.01, 111, 366.51, 127, 366.51, 127], true],
      [[66], [372.51, 114.2], [0, 0], [374.01, 111, 374.01, 111, 366.51, 127, 366.51, 127], false],
    ]);
  });

  it('reports the CropBox and a bad page index', () => {
    const text = extract({ content: '', entries: '/CropBox[10 20 300 400]' });
    expect([text.page, text.cropBox, text.mediaBox, text.complete, text.warnings]).toStrictEqual([0, [10, 20, 300, 400], [0, 0, 600, 800], true, []]);
    expect(() => extractText(loadDocument(textPdfBytes({ pages: [{}] })), 1)).toThrow(InvalidArgumentError);
  });

  it('reports the zero-based index of the page it reads', () => {
    const document = loadDocument(
      textPdfBytes({
        pages: [{ content: 'BT /F1 10 Tf (A) Tj ET', resources: FONT_RESOURCES }, { entries: '/CropBox[10 20 300 400]' }],
        objects: FONTS,
      }),
    );
    expect(extractText(document, 1)).toStrictEqual({
      page: 1,
      glyphs: [],
      fonts: [],
      actualText: [],
      cropBox: [10, 20, 300, 400],
      mediaBox: [0, 0, 600, 800],
      complete: true,
      warnings: [],
    });
  });

  it('reports page boxes that cannot be read as unknown, with a warning, and still reads the glyphs', () => {
    // Table 30: CropBox is a rectangle, which a string is not.
    const text = extract({ content: 'BT /F1 10 Tf 100 200 Td (A) Tj ET', resources: FONT_RESOURCES, entries: '/CropBox (x)' });
    expect([
      text.cropBox,
      text.mediaBox,
      text.complete,
      text.glyphs.length,
      text.warnings.map(warning => [warning.code, warning.detail.includes('CropBox')]),
    ]).toStrictEqual([undefined, undefined, false, 1, [['content-unreadable', true]]]);
  });

  it('reports content warnings before unreadable page boxes', () => {
    const boxDetail: unknown = expect.stringMatching(/^the page boxes cannot be read:.*CropBox/u);
    expect(extract({ content: 'm', entries: '/CropBox (x)' })).toStrictEqual({
      page: 0,
      glyphs: [],
      fonts: [],
      actualText: [],
      cropBox: undefined,
      mediaBox: undefined,
      complete: false,
      warnings: [
        { code: 'bad-operands', detail: 'm at offset 0 of content stream 0' },
        { code: 'content-unreadable', detail: boxDetail },
      ],
    });
  });

  it('refuses option values outside their types', () => {
    const document = loadDocument(textPdfBytes({ pages: [{}] }));
    for (const [key, value] of [
      ['annotations', 'bogus'],
      ['maxGlyphs', -1],
      ['maxGlyphs', 1.5],
      ['maxGlyphs', Number.NaN],
      ['maxGlyphs', Infinity],
      ['maxGlyphs', '10'],
    ] as const) {
      const options: ExtractTextOptions = {};
      Reflect.set(options, key, value);
      expect(() => extractText(document, 0, options)).toThrow(InvalidArgumentError);
    }
    expect(extractText(document, 0, { maxGlyphs: 0 }).glyphs).toStrictEqual([]);
  });

  it('refuses a page that shows more glyphs than maxGlyphs, counting each execution of a form', () => {
    const form: TestObject = {
      number: 120,
      body: streamBody(`/Type/XObject/Subtype/Form/BBox[0 0 600 800]/Resources<<${FONT_RESOURCES}>>`, 'BT /F1 10 Tf (AB) Tj ET'),
    };
    const page = { content: '/Fm Do /Fm Do /Fm Do', resources: '/XObject<</Fm 120 0 R>>' };
    expect(extract(page, [form], { maxGlyphs: 6 }).glyphs).toHaveLength(6);
    expect(() => extract(page, [form], { maxGlyphs: 5 })).toThrow(ResourceLimitError);
    expect(() => extract(page, [form], { maxGlyphs: 5 })).toThrow(expect.objectContaining({ reason: 'max-glyphs' }));
  });

  it('refuses a page whose text and Type 3 glyph procedures together show more glyphs than maxGlyphs, counting each run of a procedure', () => {
    // Type 3 font 130 shows aa in Type 3 font 132 for a, which shows AAA in F1 for a. The page shows a and AAAA: 5 glyphs, which are its text; the procedures show 2 and 2 × 3: 13 in all.
    const objects = [...type3(130, 'BT /I 10 Tf (aa) Tj ET', '/I 132 0 R'), ...type3(132, 'BT /F1 10 Tf (AAA) Tj ET', '/F1 101 0 R')];
    const page = { content: 'BT /O 10 Tf (a) Tj /F1 10 Tf (AAAA) Tj ET', resources: '/Font<</O 130 0 R/F1 101 0 R>>' };
    expect(extract(page, objects, { maxGlyphs: 13 }).glyphs.map(glyph => [glyph.font, glyph.text])).toStrictEqual([
      ['130.0', 'a'],
      ['101.0', 'A'],
      ['101.0', 'A'],
      ['101.0', 'A'],
      ['101.0', 'A'],
    ]);
    expect(() => extract(page, objects, { maxGlyphs: 12 })).toThrow(ResourceLimitError);
    expect(() => extract(page, objects, { maxGlyphs: 12 })).toThrow(expect.objectContaining({ reason: 'max-glyphs' }));
  });

  describe('interpreter limits', () => {
    const FORM: TestObject = { number: 121, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 600 800]', '0 g 0 0 1 1 re f') };
    const LONG_FORM: TestObject = { number: 122, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 600 800]', `%${'x'.repeat(1000)}\n0 g`) };

    it('stops a page at maxOperations, counting the operations of a form each time it is drawn', () => {
      // Two Do operators and two executions of the form's three operators make 8, where counting the form once would make 5.
      const page = { content: '/Fm Do /Fm Do', resources: '/XObject<</Fm 121 0 R>>' };
      expect(extract(page, [FORM], { maxOperations: 8 })).toStrictEqual(extract(page, [FORM]));
      expect(() => extract(page, [FORM], { maxOperations: 7 })).toThrow(ResourceLimitError);
      expect(() => extract(page, [FORM], { maxOperations: 7 })).toThrow(expect.objectContaining({ reason: 'max-operations' }));
    });

    it('stops a page at maxContentBytes, counting the bytes of a form each time it is drawn', () => {
      // The page's 14 bytes and two executions of the form's 1,005 make 2,024, where counting the form once would make 1,019.
      const page = { content: '/Fm Do\n/Fm Do\n', resources: '/XObject<</Fm 122 0 R>>' };
      expect(extract(page, [LONG_FORM], { maxContentBytes: 2024 })).toStrictEqual(extract(page, [LONG_FORM]));
      expect(() => extract(page, [LONG_FORM], { maxContentBytes: 2023 })).toThrow(ResourceLimitError);
      expect(() => extract(page, [LONG_FORM], { maxContentBytes: 2023 })).toThrow(expect.objectContaining({ reason: 'max-content-bytes' }));
    });

    it.each([
      ['ten glyphs', 'BT /F1 10 Tf 15 50 Td (AAAAAAAAAA) Tj ET'],
      ['twenty opaque fills', `0 g ${FILLS}`],
    ])('charges the clip tests of %s inside a clip whose edges each span the marks to maxProcessedBytes', (_name, marks) => {
      const read = (end: string, maxProcessedBytes?: number): PageText =>
        extractText(
          loadDocument(
            textPdfBytes({ pages: [{ content: `${teeth(end)} ${marks}`, resources: FONT_RESOURCES }], objects: FONTS }),
            maxProcessedBytes === undefined ? {} : { maxProcessedBytes },
          ),
          0,
        );
      // The same path without W is read within 100,000 bytes; as a clip, every test of the marks inside its first tooth walks its 201 edges, which passes that.
      expect(read('n', 100_000)).toStrictEqual(read('n'));
      expect(read('W n').complete).toBe(true);
      expect(() => read('W n', 100_000)).toThrow(ResourceLimitError);
      expect(() => read('W n', 100_000)).toThrow(expect.objectContaining({ reason: 'max-processed-bytes' }));
    });

    it('charges the W entries of a composite font as they are built, so a W of groups that all name one array is bounded by maxProcessedBytes', () => {
      // 300 groups name the 1,000 widths of object 120 from CID 0: 300,000 entries charged 144 bytes each, 43,200,000 bytes, before they are built.
      const array: TestObject = { number: 120, body: `[${Array.from({ length: 1000 }, () => '700').join(' ')}]` };
      const font: TestObject = { ...CID_FONT, body: CID_FONT.body.replace('/W[32[500]]', `/W[${'0 120 0 R '.repeat(300)}]`) };
      const read = (maxProcessedBytes: number): PageText =>
        extractText(
          loadDocument(
            textPdfBytes({
              pages: [{ content: 'BT /H 10 Tf 15 50 Td <0020> Tj ET', resources: FONT_RESOURCES }],
              objects: [...FONTS.filter(object => object !== CID_FONT), font, array],
            }),
            {
              maxProcessedBytes,
            },
          ),
          0,
        );
      expect(read(50_000_000).glyphs.map(glyph => [glyph.cid, glyph.width])).toStrictEqual([[32, 0.7]]);
      expect(() => read(43_000_000)).toThrow(ResourceLimitError);
      expect(() => read(43_000_000)).toThrow(expect.objectContaining({ reason: 'max-processed-bytes' }));
    });

    const APPEARANCE: TestObject = { number: 130, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 10 10]', 'q Q') };
    const ANNOTATION: TestObject = { number: 131, body: '<</Type/Annot/Subtype/Square/Rect[0 0 10 10]/F 4/AP<</N 130 0 R>>>>' };
    const ANNOTATED = { content: 'q Q', entries: '/Annots[131 0 R]' };

    it('bounds a page after the first', () => {
      const page = { content: '/Fm Do /Fm Do', resources: '/XObject<</Fm 121 0 R>>' };
      const document = loadDocument(textPdfBytes({ pages: [{ content: '' }, page], objects: [...FONTS, FORM] }));
      expect(extractText(document, 1, { maxOperations: 8 })).toStrictEqual(extractText(document, 1));
      expect(() => extractText(document, 1, { maxOperations: 7 })).toThrow(expect.objectContaining({ reason: 'max-operations' }));
      expect(() => extractText(document, 1, { maxContentBytes: 13 })).toThrow(expect.objectContaining({ reason: 'max-content-bytes' }));
    });

    it('counts the operations and bytes of an annotation appearance only when it is read', () => {
      // The page's 2 operations and 3 bytes and the appearance's 2 and 3 make 4 and 6.
      const options = { annotations: 'printable' } as const;
      expect(extract(ANNOTATED, [APPEARANCE, ANNOTATION], { ...options, maxOperations: 4, maxContentBytes: 6 })).toStrictEqual(
        extract(ANNOTATED, [APPEARANCE, ANNOTATION], options),
      );
      expect(() => extract(ANNOTATED, [APPEARANCE, ANNOTATION], { ...options, maxOperations: 3 })).toThrow(
        expect.objectContaining({ reason: 'max-operations' }),
      );
      expect(() => extract(ANNOTATED, [APPEARANCE, ANNOTATION], { ...options, maxContentBytes: 5 })).toThrow(
        expect.objectContaining({ reason: 'max-content-bytes' }),
      );
      expect(extract(ANNOTATED, [APPEARANCE, ANNOTATION], { maxOperations: 2, maxContentBytes: 3 }).complete).toBe(true);
    });

    it('stops a page with content at a limit of 0', () => {
      expect(() => extract({ content: 'q Q' }, [], { maxOperations: 0 })).toThrow(expect.objectContaining({ reason: 'max-operations' }));
      expect(() => extract({ content: 'q Q' }, [], { maxContentBytes: 0 })).toThrow(expect.objectContaining({ reason: 'max-content-bytes' }));
    });

    it('refuses a limit that is not a non-negative safe integer, and accepts 0 for a page with no content', () => {
      const document = loadDocument(textPdfBytes({ pages: [{ content: '' }] }));
      for (const key of ['maxOperations', 'maxContentBytes']) {
        for (const value of [-1, 1.5, Number.NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, '10']) {
          const options: ExtractTextOptions = {};
          Reflect.set(options, key, value);
          expect(() => extractText(document, 0, options)).toThrow(InvalidArgumentError);
        }
      }
      expect(extractText(document, 0, { maxOperations: 0, maxContentBytes: 0 }).complete).toBe(true);
    });
  });

  describe('glyph text', () => {
    it('takes ToUnicode first, then the glyph name of the encoding', () => {
      // 9.10.2: ToUnicode first; for a simple font the glyph name the encoding gives the code.
      expect(
        textOf('BT /T 10 Tf (AB) Tj ET', [simple('/WinAnsiEncoding', '/ToUnicode 130 0 R'), toUnicode('1 beginbfchar <41> <0058> endbfchar')]),
      ).toStrictEqual([
        ['X', 'X', 'A', undefined],
        ['B', null, 'B', undefined],
      ]);
    });

    it('gives no text for a glyph name that maps to nothing, and marks notdef glyphs', () => {
      expect(textOf('BT /T 10 Tf (AB) Tj ET', [simple('<</Differences[65/foo/.notdef]>>')])).toStrictEqual([
        [null, null, null, 'no-mapping'],
        [null, null, null, 'notdef'],
      ]);
    });

    it('maps CIDs of the Adobe collections through the registry–ordering–UCS2 map the provider supplies', () => {
      // 9.10.2: a descendant in "the Adobe-GB1, Adobe-CNS1, Adobe-Japan1, or Adobe-Korea1 character collection" maps through registry–ordering–UCS2.
      const objects = type0('/Identity-H', 'Japan1');
      expect(textOf('BT /T 10 Tf <0843> Tj ET', objects, { cmapProvider: provider })).toStrictEqual([['山', null, '山', undefined]]);
      expect(textOf('BT /T 10 Tf <0843> Tj ET', objects)).toStrictEqual([[null, null, null, 'predefined-cmap-unavailable']]);
      expect(textOf('BT /T 10 Tf <0843> Tj ET', type0('/Identity-H', 'Identity'), { cmapProvider: provider })).toStrictEqual([
        [null, null, null, 'no-mapping'],
      ]);
    });

    it('splits strings by a predefined CMap the provider supplies, and keeps them whole without one', () => {
      const objects = type0('/90ms-RKSJ-H', 'Japan1');
      const withProvider = extract({ content: 'BT /T 10 Tf <8E52> Tj ET', resources: '/Font<</T 105 0 R>>' }, objects, { cmapProvider: provider }).glyphs;
      expect(withProvider.map(glyph => [[...glyph.code], glyph.cid, glyph.text])).toStrictEqual([[[0x8e, 0x52], 2115, '山']]);
      expect(textOf('BT /T 10 Tf <8E52> Tj ET', objects)).toStrictEqual([[null, null, null, 'predefined-cmap-unavailable']]);
    });

    it('gives no text or CID for codes an embedded CMap leaves to a usecmap CMap the provider did not supply', () => {
      // The embedded CMap maps codes 0–255 itself; other codes depend on 90ms-RKSJ-H, which its usecmap names and no provider supplies.
      const expected = [
        [
          [1, '山', undefined, true, '山'],
          [undefined, null, 'predefined-cmap-unavailable', true, 'X'],
          [1, '山', undefined, false, '山'],
        ],
        [true],
      ];
      expect([readUsingUnavailable('<0000> <FFFF>'), readUsingUnavailable('<0000> <00FF>')]).toStrictEqual([expected, expected]);
    });

    it('reports a string whose font cannot be decoded as undecodable', () => {
      const objects = [...type0('131 0 R', 'Identity'), { number: 131, body: streamBody('/Type/CMap/Filter/Unknown', 'data') }];
      expect(textOf('BT /T 10 Tf <0041> Tj ET', objects)).toStrictEqual([[null, null, null, 'undecodable']]);
    });
  });

  describe('actual text', () => {
    it('records the span each glyph is shown in, and its text', () => {
      // 14.9.4: replacement text is given "through an ActualText entry in a property list attached to the marked-content sequence with a Span tag".
      const text = spans('BT /H 10 Tf /Span <</ActualText <FEFF5C71>>> BDC <2F2D> Tj EMC <0041> Tj ET');
      expect([text.actualText, text.glyphs.map(glyph => glyph.actualText)]).toStrictEqual([[{ text: '山', language: undefined, glyphs: [0] }], [0, undefined]]);
    });

    it('spans strings and forms shown inside the sequence, and reads property lists by name', () => {
      const form = { number: 120, body: streamBody(`/Type/XObject/Subtype/Form/BBox[0 0 500 500]/Resources<<${FONT_RESOURCES}>>`, 'BT /F1 10 Tf (B) Tj ET') };
      const text = spans(
        '/Span /P1 BDC BT /F1 10 Tf (A) Tj ET /X Do EMC',
        `${FONT_RESOURCES}/XObject<</X 120 0 R>>/Properties<</P1<</ActualText (AB)/Lang (en)>>>>`,
        [form],
      );
      expect(text.actualText).toStrictEqual([{ text: 'AB', language: 'en', glyphs: [0, 1] }]);
    });

    it('lets the outermost of nested spans replace the glyphs and keeps the inner ones', () => {
      const text = spans('BT /F1 10 Tf /Span <</ActualText (xy)>> BDC (A) Tj /Span <</ActualText (y)>> BDC (B) Tj EMC EMC ET');
      expect([text.actualText.map(span => [span.text, span.glyphs]), text.glyphs.map(glyph => glyph.actualText)]).toStrictEqual([
        [
          ['xy', [0, 1]],
          ['y', [1]],
        ],
        [0, 0],
      ]);
    });

    it('ignores ActualText on sequences with other tags', () => {
      const text = spans('BT /F1 10 Tf /P <</ActualText (x)>> BDC (A) Tj EMC ET');
      expect([text.actualText, text.glyphs.map(glyph => glyph.actualText)]).toStrictEqual([[], [undefined]]);
    });

    it('takes the language of a language escape before the Lang entry', () => {
      // 7.9.2.2: the escape 001B 6A61 001B names Japanese for the text after it.
      const text = spans('BT /F1 10 Tf /Span <</ActualText <FEFF001B6A61001B5C71>/Lang (en)>> BDC (A) Tj EMC ET');
      expect(text.actualText).toStrictEqual([{ text: '山', language: 'ja', glyphs: [0] }]);
    });

    // PDF 2.0 adds UTF-8 text strings, marked by the bytes EF BB BF and holding the escape character as one byte 27; before PDF 2.0 the same bytes are PDFDocEncoding text (ISO 32000-1:2008, 7.9.2.2), and the catalog Version counts where it is later than the header (7.5.2).
    it.each([
      ['a PDF 1.7 file', '', { text: 'ï»¿˙ja˙å±±', language: 'en', glyphs: [0] }],
      ['a catalog Version 2.0', '/Version/2.0', { text: '山', language: 'ja', glyphs: [0] }],
    ])('reads an ActualText stored as UTF-8 as %s holds it', (_name, catalog, expected) => {
      const content = 'BT /F1 10 Tf /Span <</ActualText <EFBBBF1B6A611BE5B1B1>/Lang (en)>> BDC (A) Tj EMC ET';
      const text = extractText(loadDocument(textPdfBytes({ pages: [{ content, resources: FONT_RESOURCES }], objects: FONTS, catalog })), 0);
      expect(text.actualText).toStrictEqual([expected]);
    });

    // Only a string marked as UTF-8 reads differently by version (ISO 32000-1:2008, 7.9.2.2), so other text does not need the catalog Version.
    it.each([
      ['no ActualText', 'BT /F1 10 Tf (AB) Tj ET', ['A', 'B'], []],
      [
        'an ActualText in PDFDocEncoding',
        'BT /F1 10 Tf /Span <</ActualText (xy)>> BDC (A) Tj EMC ET',
        ['A'],
        [{ text: 'xy', language: undefined, glyphs: [0] }],
      ],
      [
        'an ActualText in UTF-16BE',
        'BT /F1 10 Tf /Span <</ActualText <FEFF5C71>>> BDC (A) Tj EMC ET',
        ['A'],
        [{ text: '山', language: undefined, glyphs: [0] }],
      ],
    ])('reads a page with %s whose catalog Version lies beyond maxObjectStreamMembers', (_, content, shown, actualText) => {
      const text = extractText(loadDocument(versionInObjectStream(content), { maxObjectStreamMembers: 1 }), 0);
      expect([text.glyphs.map(glyph => glyph.text), text.actualText]).toStrictEqual([shown, actualText]);
    });

    it('reads a UTF-8 ActualText by a catalog Version at maxObjectStreamMembers and refuses one past it', () => {
      const bytes = versionInObjectStream('BT /F1 10 Tf /Span <</ActualText <EFBBBFE5B1B1>>> BDC (A) Tj EMC ET');
      expect(extractText(loadDocument(bytes, { maxObjectStreamMembers: 2 }), 0).actualText).toStrictEqual([{ text: '山', language: undefined, glyphs: [0] }]);
      const past = () => extractText(loadDocument(bytes, { maxObjectStreamMembers: 1 }), 0);
      expect(past).toThrow(ResourceLimitError);
      expect(past).toThrow(expect.objectContaining({ reason: 'max-object-stream-members' }));
    });

    // ISO 32000-1:2008, 7.9.2.2: an escape holds a 2-byte ISO 639 code, which is letters, so other code units are text; an odd final byte is not a code unit.
    it.each([
      ['codes that are not letters', '<FEFF001B3132001B5C71>', '\u001Bㄲ\u001B山'],
      ['an odd byte after the last code unit', '<FEFF5C7100>', '山�'],
      ['a byte order marker after an escape', '<FEFF001B6A61001BFEFF0041>', '﻿A'],
    ])('decodes an ActualText with %s as metadata text strings are decoded', (_, value, expected) => {
      const text = spans(`BT /F1 10 Tf /Span <</ActualText ${value}>> BDC (A) Tj EMC ET`);
      expect(text.actualText.map(span => span.text)).toStrictEqual([expected]);
    });

    it.each([
      ['a name', '/x', []],
      ['a reference to a string', '140 0 R', [{ text: 'AB', language: undefined, glyphs: [0] }]],
      ['a reference to a missing object', '141 0 R', []],
    ])('spans glyphs only under an ActualText string: %s', (_, value, expected) => {
      // 14.9.4: ActualText is a text string.
      const text = spans(`BT /F1 10 Tf /Span <</ActualText ${value}>> BDC (A) Tj EMC ET`, FONT_RESOURCES, [{ number: 140, body: '(AB)' }]);
      expect([text.actualText, text.complete]).toStrictEqual([expected, true]);
    });

    it('charges a string that several sequences name through one property list once, at its length', () => {
      // A Q sequence reads the property list and not its ActualText, so what it charges for a longer string is the parse of the list alone.
      const parsed = chargedForLongerText('Q', 1);
      expect([chargedForLongerText('Span', 1), chargedForLongerText('Span', 3)]).toStrictEqual([parsed + 800, parsed + 800]);
    });

    it('lists no span inside which no glyph is shown', () => {
      const text = spans('/Span <</ActualText (x)>> BDC EMC BT /F1 10 Tf (A) Tj ET');
      expect([text.actualText, text.glyphs.map(glyph => glyph.actualText)]).toStrictEqual([[], [undefined]]);
    });
  });

  describe('vertical writing', () => {
    // CID 65 is 1000 thousandths wide; Identity-V selects writing mode 1.
    it('places the glyph by its position vector and its vertical displacement with the default DW2', () => {
      // 9.7.4.3: without W2 the position vector is (w0 ÷ 2, DW2[0]) and w1 is DW2[1], by default [880 −1000]; 9.2.4: the text position is origin 1.
      expect(boxes(shownIn('BT /V 20 Tf 80 200 Td <00410041> Tj ET'))).toStrictEqual([
        [1, [80, 200], [0, -20], [70, 180, 90, 180, 90, 200, 70, 200]],
        [1, [80, 180], [0, -20], [70, 160, 90, 160, 90, 180, 70, 180]],
      ]);
    });

    it('reads W2 in both forms and a DW2 of the font', () => {
      // 9.7.4.3: each W2 group is "c [ w11y v1x v1y w12y v2x v2y … ]" or "cfirst clast w11y v1x v1y".
      expect(boxes(shownIn('BT /V 20 Tf 80 200 Td <0041> Tj ET', '/W2[65[-500 250 772]]'))).toStrictEqual([
        [1, [80, 200], [0, -10], [75, 190, 95, 190, 95, 200, 75, 200]],
      ]);
      expect(boxes(shownIn('BT /V 20 Tf 80 200 Td <0042> Tj ET', '/W2[65 70 -800 400 900]'))).toStrictEqual([
        [1, [80, 200], [0, -16], [72, 184, 92, 184, 92, 200, 72, 200]],
      ]);
      expect(boxes(shownIn('BT /V 20 Tf 80 200 Td <0041> Tj ET', '/DW2[900 -1100]'))).toStrictEqual([
        [1, [80, 200], [0, -22], [70, 178, 90, 178, 90, 200, 70, 200]],
      ]);
    });

    it('adds character spacing without horizontal scaling, which scales only the glyph', () => {
      // 9.4.4: ty = (w1 − Tj/1000) × Tfs + Tc + Tw; 9.3.4 scales Tc and Tw only "If the writing mode is horizontal".
      expect(boxes(shownIn('BT /V 20 Tf 50 Tz 2 Tc 80 200 Td <00410041> Tj ET'))).toStrictEqual([
        [1, [80, 200], [0, -18], [75, 180, 85, 180, 85, 200, 75, 200]],
        [1, [80, 182], [0, -18], [75, 162, 85, 162, 85, 182, 75, 182]],
      ]);
    });

    it('gives a string a vertical font cannot split no size, at the text position', () => {
      const font: TestObject = { number: 105, body: '<</Type/Font/Subtype/Type0/BaseFont/Test/Encoding/90ms-RKSJ-V/DescendantFonts[104 0 R]>>' };
      expect(boxes(glyphs('BT /J 10 Tf 80 200 Td <8341> Tj ET', [font], '/Font<</J 105 0 R>>'))).toStrictEqual([
        [1, [80, 200], [0, 0], [80, 200, 80, 200, 80, 200, 80, 200]],
      ]);
    });

    it('subtracts TJ numbers from the vertical coordinate', () => {
      // Table 109: the number is "subtracted from the current horizontal or vertical coordinate, depending on the writing mode", so −500 moves the next glyph up by 10.
      expect(origins(shownIn('BT /V 20 Tf 80 200 Td [<0041> -500 <0041>] TJ ET'))).toStrictEqual([
        [80, 200],
        [80, 190],
      ]);
    });
  });

  describe('type 3 glyphs', () => {
    it('boxes a glyph by its d1 bounding box through the font matrix', () => {
      // 9.6.5, Table 113: d1's operands are "wx wy llx lly urx ury"; Table 112: glyph space maps to text space by FontMatrix.
      const glyph = one(
        type3Glyphs('BT /T 10 Tf 100 200 Td (a) Tj ET', { matrix: '0.001 0 0 0.001 0 0', procedure: '1000 0 0 -100 800 700 d1 0 0 800 700 re f' }),
      );
      expect([round(glyph.origin), round(glyph.advance), round(glyph.quad), glyph.extentEstimated]).toStrictEqual([
        [100, 200],
        [10, 0],
        [100, 199, 110, 199, 110, 207, 100, 207],
        false,
      ]);
    });

    it('puts the box in order after a font matrix that flips the y axis, as Chromium writes it', () => {
      // Chromium writes FontMatrix [.001 0 0 -.001 0 0], a FontBBox with its top below its bottom, and a y-flipped text matrix under a y-flipped CTM.
      const content = '1 0 0 -1 0 800 cm BT /T 10 Tf 1 0 0 -1 50 100 Tm (a) Tj ET';
      const glyph = one(
        type3Glyphs(content, { matrix: '.001 0 0 -.001 0 0', bbox: '100 120 900 -880', procedure: '1000 0 100 -880 900 120 d1 100 -880 800 1000 re f' }),
      );
      expect([round(glyph.origin), round(glyph.advance), round(glyph.quad)]).toStrictEqual([
        [50, 700],
        [10, 0],
        [50, 698.8, 60, 698.8, 60, 708.8, 50, 708.8],
      ]);
    });

    it('takes the horizontal component of a width under a rotated font matrix', () => {
      // Table 112, Widths: "If FontMatrix specifies a rotation, only the horizontal component of the transformed width shall be used."
      const glyph = one(
        type3Glyphs('BT /T 10 Tf 100 200 Td (a) Tj ET', {
          matrix: '0.000866 0.0005 -0.0005 0.000866 0 0',
          procedure: '1000 0 0 0 800 700 d1 0 0 800 700 re f',
        }),
      );
      expect([round(glyph.advance), round(glyph.quad)]).toStrictEqual([
        [8.66, 0],
        [100, 200, 108.66, 200, 108.66, 210.062, 100, 210.062],
      ]);
    });

    it('falls back to the FontBBox for a d0 procedure and for an empty d1 box', () => {
      const d0 = one(
        type3Glyphs('BT /T 10 Tf 100 200 Td (a) Tj ET', { matrix: '0.001 0 0 0.001 0 0', bbox: '0 -300 1000 900', procedure: '1000 0 d0 0 0 800 700 re f' }),
      );
      const space = one(
        type3Glyphs('BT /T 10 Tf 100 200 Td (a) Tj ET', { matrix: '0.001 0 0 0.001 0 0', bbox: '0 -300 1000 900', procedure: '224 0 0 0 0 0 d1' }),
      );
      expect([round(d0.quad), round(space.quad)]).toStrictEqual([
        [100, 197, 110, 197, 110, 209, 100, 209],
        [100, 197, 110, 197, 110, 209, 100, 209],
      ]);
    });
  });

  describe('visibility', () => {
    const states = '/ExtGState<</Clear<</ca 0>>/NoStroke<</CA 0>>/Half<</ca 0.5>>/Masked<</SMask<</S/Luminosity/G 125 0 R>>>>>>';
    const maskGroup: TestObject = {
      number: 125,
      body: streamBody(
        `/Type/XObject/Subtype/Form/BBox[0 0 600 800]/Group<</S/Transparency/CS/DeviceGray>>/Resources<<${FONT_RESOURCES}>>`,
        'BT /F1 10 Tf (B) Tj ET',
      ),
    };
    const flags = (content: string, objects: ReadonlyArray<TestObject> = [], resources = ''): Array<Array<unknown>> =>
      glyphs(content, [maskGroup, ...objects], `${FONT_RESOURCES}${states}${resources}`).map(glyph => [glyph.visible, glyph.invisibleBecause]);

    it('makes render modes 3 and 7 invisible', () => {
      // 9.3.6, Table 106: mode 3 is "Neither fill nor stroke text (invisible)" and mode 7 "Add text to path for clipping".
      expect(flags('BT /F1 10 Tf 1 Tr (A) Tj 3 Tr (A) Tj 7 Tr (A) Tj ET')).toStrictEqual([
        [true, undefined],
        [false, 'render-mode'],
        [false, 'render-mode'],
      ]);
    });

    it('makes text invisible when every paint of its render mode has alpha 0', () => {
      const shown = glyphs('BT /F1 10 Tf /Clear gs (A) Tj 2 Tr (A) Tj 0 Tr /NoStroke gs 1 Tr (A) Tj ET', [maskGroup], `${FONT_RESOURCES}${states}`);
      expect(shown.map(glyph => [glyph.visible, glyph.invisibleBecause, glyph.fillAlpha, glyph.strokeAlpha])).toStrictEqual([
        [false, 'alpha', 0, 1],
        [true, undefined, 0, 1],
        [false, 'alpha', 0, 0],
      ]);
    });

    it('applies the alpha of an enclosing transparency group', () => {
      // 11.6.4.4: "The nonstroking alpha constant shall also be applied when painting a transparency group’s results onto its backdrop".
      const group = {
        number: 126,
        body: streamBody(`/Type/XObject/Subtype/Form/BBox[0 0 600 800]/Group<</S/Transparency>>/Resources<<${FONT_RESOURCES}>>`, 'BT /F1 10 Tf (A) Tj ET'),
      };
      expect(flags('/Clear gs /G Do', [group], '/XObject<</G 126 0 R>>')).toStrictEqual([[false, 'alpha']]);
    });

    it('keeps text under a soft mask visible and makes text inside the mask group invisible', () => {
      const shown = glyphs('/Masked gs BT /F1 10 Tf (A) Tj ET', [maskGroup], `${FONT_RESOURCES}${states}`);
      expect(shown.map(glyph => [latin1Text(glyph.code), glyph.source.kind, glyph.visible, glyph.invisibleBecause, glyph.softMasked])).toStrictEqual([
        ['B', 'soft-mask', false, 'soft-mask-group', false],
        ['A', 'page', true, undefined, true],
      ]);
    });

    it('makes render modes that fill or stroke visible unless every paint they make has alpha 0', () => {
      // 9.3.6, Table 106: modes 2 and 6 fill and stroke, 4 fills and 5 strokes, each adding to the clip; each row is modes 2, 4, 5 and 6 under one ExtGState.
      const seen = ['', '/Clear gs', '/NoStroke gs', '/Clear gs /NoStroke gs'].map(state =>
        [2, 4, 5, 6].flatMap(mode =>
          flags(`q ${state} BT /F1 10 Tf ${String(mode)} Tr (A) Tj ET Q`).map(([visible, reason]) => (visible === true ? 'visible' : reason)),
        ),
      );
      expect(seen).toStrictEqual([
        ['visible', 'visible', 'visible', 'visible'],
        ['visible', 'alpha', 'visible', 'visible'],
        ['visible', 'visible', 'alpha', 'visible'],
        ['alpha', 'alpha', 'alpha', 'alpha'],
      ]);
    });

    const type3Flags = (procedure: string, content: string): Array<unknown> =>
      glyphs(content, type3Font(procedure), `/Font<</T 105 0 R>>${states}`).map(glyph => (glyph.visible ? 'visible' : glyph.invisibleBecause));

    it('makes a d1 Type 3 glyph invisible only in render mode 3 or at fill alpha 0', () => {
      // 9.3.6: "Only a value of 3 for text rendering mode shall have any effect on text displayed in a Type 3 font"; each row is modes 0 to 7 under one ExtGState.
      const seen = ['', '/Clear gs', '/NoStroke gs'].map(state =>
        [0, 1, 2, 3, 4, 5, 6, 7].flatMap(mode => type3Flags('1000 0 0 0 800 700 d1 0 0 800 700 re f', `q ${state} BT /T 10 Tf ${String(mode)} Tr (a) Tj ET Q`)),
      );
      expect(seen).toStrictEqual([
        ['visible', 'visible', 'visible', 'render-mode', 'visible', 'visible', 'visible', 'visible'],
        ['alpha', 'alpha', 'alpha', 'render-mode', 'alpha', 'alpha', 'alpha', 'alpha'],
        ['visible', 'visible', 'visible', 'render-mode', 'visible', 'visible', 'visible', 'visible'],
      ]);
    });

    // Table 113: a d1 glyph's description "is executed solely to determine the glyph's shape", painted in the colour of the text at its fill alpha; a d0 glyph's own operators paint it, each at its own alpha. Each row gives modes 0 and 1 under ca 0, under CA 0 and under both.
    it.each([
      ['a d1 glyph that fills', '1000 0 0 0 800 700 d1 0 0 800 700 re f', ['alpha', 'alpha', 'visible', 'visible', 'alpha', 'alpha']],
      ['a d1 glyph that strokes', '1000 0 0 0 800 700 d1 100 w 100 100 500 500 re S', ['alpha', 'alpha', 'visible', 'visible', 'alpha', 'alpha']],
      ['a d0 glyph that fills', '1000 0 d0 0 0 800 700 re f', ['alpha', 'alpha', 'visible', 'visible', 'alpha', 'alpha']],
      ['a d0 glyph that strokes', '1000 0 d0 100 w 100 100 500 500 re S', ['visible', 'visible', 'alpha', 'alpha', 'alpha', 'alpha']],
      ['a d0 glyph that sets its own alpha', '1000 0 d0 /Opaque gs 0 0 800 700 re f', ['visible', 'visible', 'visible', 'visible', 'visible', 'visible']],
      [
        'a glyph whose procedure declares neither d0 nor d1 and strokes',
        '100 w 100 100 500 500 re S',
        ['visible', 'visible', 'alpha', 'alpha', 'alpha', 'alpha'],
      ],
    ])('makes %s invisible when what it paints has alpha 0', (_, procedure, expected) => {
      const seen = ['/Clear gs', '/NoStroke gs', '/Clear gs /NoStroke gs'].flatMap(state =>
        [0, 1].flatMap(mode => type3Flags(procedure, `q ${state} BT /T 10 Tf ${String(mode)} Tr (a) Tj ET Q`)),
      );
      expect(seen).toStrictEqual(expected);
    });

    it('makes Type 3 text in a transparency group drawn at alpha 0 invisible', () => {
      const group: TestObject = {
        number: 126,
        body: streamBody(
          '/Type/XObject/Subtype/Form/BBox[0 0 600 800]/Group<</S/Transparency>>/Resources<</Font<</T 105 0 R>>>>',
          'BT /T 10 Tf 1 Tr (a) Tj ET',
        ),
      };
      const type3: ReadonlyArray<TestObject> = [
        {
          number: 105,
          body: '<</Type/Font/Subtype/Type3/FontBBox[0 0 1000 1000]/FontMatrix[0.001 0 0 0.001 0 0]/CharProcs<</a 106 0 R>>/Encoding<</Differences[97/a]>>/FirstChar 97/LastChar 97/Widths[1000]>>',
        },
        { number: 106, body: streamBody('', '1000 0 0 0 800 700 d1 0 0 800 700 re f') },
        group,
      ];
      const shown = (state: string): Array<unknown> =>
        glyphs(`${state} /G Do`, type3, `${states}/XObject<</G 126 0 R>>`).map(glyph => [glyph.visible, glyph.invisibleBecause]);
      // 11.6.4.4: the group's result is composited at the ca in force where it is drawn, whatever the alphas inside it.
      expect([shown(''), shown('/Clear gs')]).toStrictEqual([[[true, undefined]], [[false, 'alpha']]]);
    });

    it('multiplies the alpha constants by the alpha of the enclosing transparency group', () => {
      // 11.6.4.4: the group is painted at the ca in force where it is drawn, 0.5, so text at ca 0.6 and CA 0.25 inside it is seen at 0.3 and 0.125.
      const group: TestObject = {
        number: 126,
        body: streamBody(
          `/Type/XObject/Subtype/Form/BBox[0 0 600 800]/Group<</S/Transparency>>/Resources<<${FONT_RESOURCES}/ExtGState<</Inner<</ca 0.6/CA 0.25>>>>>>`,
          '/Inner gs BT /F1 10 Tf (A) Tj ET',
        ),
      };
      const shown = glyphs('/Half gs /G Do', [maskGroup, group], `${FONT_RESOURCES}${states}/XObject<</G 126 0 R>>`);
      expect(shown.map(glyph => [round([glyph.fillAlpha ?? Number.NaN, glyph.strokeAlpha ?? Number.NaN]), glyph.softMasked])).toStrictEqual([
        [[0.3, 0.125], false],
      ]);
    });

    it('marks text in a transparency group drawn under a soft mask as soft-masked', () => {
      // Table 52: the soft mask resets to None inside the group, which is composited through the mask where it is drawn.
      const group: TestObject = {
        number: 126,
        body: streamBody(`/Type/XObject/Subtype/Form/BBox[0 0 600 800]/Group<</S/Transparency>>/Resources<<${FONT_RESOURCES}>>`, 'BT /F1 10 Tf (A) Tj ET'),
      };
      const shown = glyphs('/Masked gs /G Do', [maskGroup, group], `${FONT_RESOURCES}${states}/XObject<</G 126 0 R>>`);
      expect(shown.filter(glyph => glyph.source.kind === 'form').map(glyph => [glyph.visible, glyph.softMasked])).toStrictEqual([[true, true]]);
    });

    it.each([
      ['render mode before alpha', '/Clear gs BT /F1 10 Tf 3 Tr (A) Tj ET', 'BT /F1 10 Tf (B) Tj ET', 'render-mode'],
      ['alpha before the soft mask group', '/Masked gs BT /F1 10 Tf (A) Tj ET', '/Clear gs BT /F1 10 Tf (B) Tj ET', 'alpha'],
      ['the soft mask group before a degenerate matrix', '/Masked gs BT /F1 10 Tf (A) Tj ET', 'BT /F1 10 Tf 0 Tz (B) Tj ET', 'soft-mask-group'],
    ])('reports the first reason a glyph is invisible: %s', (_, content, maskContent, reason) => {
      const mask: TestObject = {
        number: 125,
        body: streamBody(
          `/Type/XObject/Subtype/Form/BBox[0 0 600 800]/Group<</S/Transparency/CS/DeviceGray>>/Resources<<${FONT_RESOURCES}${states}>>`,
          maskContent,
        ),
      };
      const shown = glyphs(content, [mask], `${FONT_RESOURCES}${states}`);
      const glyph = shown.find(({ code }) => latin1Text(code) === (reason === 'render-mode' ? 'A' : 'B'));
      expect(glyph?.invisibleBecause).toBe(reason);
    });

    it('reports a degenerate matrix before an empty Type 3 glyph', () => {
      const glyph = one(type3Glyphs('BT /T 10 Tf 0 Tz (a) Tj ET', { matrix: '0.001 0 0 0.001 0 0', procedure: '1000 0 0 0 800 700 d1' }));
      expect([glyph.empty, glyph.invisibleBecause]).toStrictEqual([true, 'degenerate']);
    });

    it('makes text whose em square is under half a unit of default user space invisible, and text at half a unit visible', () => {
      expect(flags('BT /F1 0.4999 Tf (A) Tj ET BT /F1 0.5 Tf (A) Tj ET')).toStrictEqual([
        [false, 'degenerate'],
        [true, undefined],
      ]);
    });

    it('makes text with a degenerate rendering matrix invisible', () => {
      expect(flags('BT /F1 10 Tf 0 Tz (A) Tj ET 0.0001 0 0 0.0001 0 0 cm BT /F1 10 Tf (A) Tj ET')).toStrictEqual([
        [false, 'degenerate'],
        [false, 'degenerate'],
      ]);
    });

    it('makes text flattened by a shear invisible', () => {
      // 1 0 0.9999 0.0001 cm keeps both axes long but squeezes the em square to a thousandth of a point across.
      expect(flags('1 0 0.9999 0.0001 0 0 cm BT /F1 10 Tf 100 200 Td (A) Tj ET')).toStrictEqual([[false, 'degenerate']]);
    });

    it.each([
      ['its UserUnit makes half a point of', 2, '0.25', true],
      ['is under half a point with its UserUnit', 2, '0.2499', false],
      // 7.7.3.3, Table 30 has UserUnit a positive number in a range each reader chooses, so one below 1 reads as the default of 1.
      ['is half a unit of user space on a page whose UserUnit is below 1', 0.5, '0.5', true],
      ['is under half a unit of user space on a page whose UserUnit is not positive', -4, '0.4999', false],
    ])('measures the em square on paper: text that %s', (_, userUnit, size, visible) => {
      const glyph = one(extract({ content: `BT /F1 ${size} Tf (A) Tj ET`, resources: FONT_RESOURCES, entries: `/UserUnit ${String(userUnit)}` }).glyphs);
      expect([glyph.visible, glyph.invisibleBecause]).toStrictEqual([visible, visible ? undefined : 'degenerate']);
    });

    it('reports a UserUnit that cannot be read with the page boxes, and measures the text at a UserUnit of 1', () => {
      const text = extract({ content: 'BT /F1 0.4 Tf (A) Tj ET', resources: FONT_RESOURCES, entries: '/UserUnit (x)' });
      expect([one(text.glyphs).invisibleBecause, text.complete, text.warnings.map(({ code }) => code)]).toStrictEqual([
        'degenerate',
        false,
        ['content-unreadable'],
      ]);
    });

    // A font drawn in device pixels, as Ghostscript writes bitmap fonts: an identity FontMatrix under a tiny Tf, so that a glyph of 48 units is seen where one unit of text space is not.
    it.each<[string, string, { bbox?: string; width?: number; procedure: string }, boolean]>([
      ['a d1 box half a point high', '0.0105 Tf', { procedure: '60 0 0 0 48 48 d1 0 0 48 48 re f' }, true],
      ['a d1 box under half a point high', '0.0104 Tf', { procedure: '60 0 0 0 48 48 d1 0 0 48 48 re f' }, false],
      ['a d1 box longer than it is high, as of a hyphen', '0.12 Tf', { procedure: '30 0 2 14 22 18 d1 2 14 20 4 re f' }, true],
      ['a small d1 box in a FontBBox of its font, as of a full stop', '0.12 Tf', { bbox: '0 0 48 48', procedure: '15 0 5 0 8 3 d1 5 0 3 3 re f' }, true],
      ['a FontBBox alone, after d0', '0.12 Tf', { bbox: '0 0 48 48', procedure: '60 0 d0 0 0 48 48 re f' }, true],
      ['the d1 box of a glyph with no width', '0.12 Tf', { width: 0, procedure: '0 0 0 0 48 48 d1 0 0 48 48 re f' }, true],
      ['a d1 box 19 times as high as the glyph is wide', '0.12 Tf', { width: 5, procedure: '5 0 0 0 5 96 d1 0 0 5 96 re f' }, true],
      ['no box at all, after d0', '0.12 Tf', { procedure: '60 0 d0 0 0 48 48 re f' }, false],
      ['a box flattened sideways', '0.12 Tf 0.1 Tz', { procedure: '60 0 0 0 48 48 d1 0 0 48 48 re f' }, false],
    ])('sees a Type 3 glyph many units of text space high by its boxes: %s', (_, size, font, visible) => {
      const glyph = one(type3Glyphs(`BT /T ${size} 100 200 Td (a) Tj ET`, { matrix: '1 0 0 1 0 0', width: 60, ...font }));
      expect([glyph.visible, glyph.invisibleBecause]).toStrictEqual([visible, visible ? undefined : 'degenerate']);
    });

    it.each([
      ['its d1 box', { procedure: '60 0 0 0 48 48 d1 0 0 48 48 re f' }],
      ['the FontBBox after d0', { bbox: '0 0 48 48', procedure: '60 0 d0 0 0 48 48 re f' }],
    ])('measures a cut into a Type 3 glyph many units of text space high by the whole of %s', (_, font) => {
      // At 0.12 Tf from (100, 200) the glyph spans 200 to 205.76, and the fill hides it above 201.
      const glyph = one(type3Glyphs('BT /T 0.12 Tf 100 200 Td (a) Tj ET 0 201 600 20 re f', { matrix: '1 0 0 1 0 0', width: 60, ...font }));
      expect([glyph.covered, glyph.coreHidden]).toStrictEqual([false, 'partly']);
    });

    // Glyphs of a font drawn in device pixels, each shown from (100, 200) and hidden from 1/6 of its height up, or only in its lowest pixel.
    it.each<[string, { size: string; from: string; to: string }, { bbox?: string; width: number; procedure: string }]>([
      ['no width', { size: '0.12', from: '201', to: '200.12' }, { width: 0, procedure: '0 0 0 0 48 48 d1 0 0 48 48 re f' }],
      ['a box far higher than its width', { size: '0.12', from: '202', to: '200.12' }, { width: 5, procedure: '5 0 0 0 5 96 d1 0 0 5 96 re f' }],
      ['a box far higher than its width of a pixel', { size: '0.12', from: '202', to: '200.12' }, { width: 1, procedure: '1 0 0 0 1 96 d1 0 0 1 96 re f' }],
      [
        '12 pixels and no box of its own',
        { size: '0.72', from: '201.44', to: '200.72' },
        { bbox: '0 0 10 12', width: 10, procedure: '10 0 d0 0 0 10 12 re f' },
      ],
    ])('measures a cut into a Type 3 glyph drawn in device pixels by its whole height: a glyph with %s', (_, { size, from, to }, font) => {
      const shown = [`0 ${from} 600 20 re f`, `0 190 600 ${String(Number(to) - 190)} re f`].map(
        fill => one(type3Glyphs(`BT /T ${size} Tf 100 200 Td (a) Tj ET ${fill}`, { matrix: '1 0 0 1 0 0', ...font })).coreHidden,
      );
      expect(shown).toStrictEqual(['partly', 'partly']);
    });

    it('tells a font drawn in device pixels by the widest of its glyphs, for a glyph one pixel wide', () => {
      const font: ReadonlyArray<TestObject> = [
        {
          number: 105,
          body: '<</Type/Font/Subtype/Type3/FontBBox[0 0 10 12]/FontMatrix[1 0 0 1 0 0]/CharProcs<</i 106 0 R>>/Encoding<</Differences[105/i 109/m]>>/FirstChar 105/LastChar 109/Widths[1 0 0 0 -10]>>',
        },
        { number: 106, body: streamBody('', '1 0 d0 0 0 1 12 re f') },
      ];
      // At 0.72 Tf from (100, 200) the glyph rises to 208.64, and the fill leaves its lowest two pixels.
      const shown = glyphs('BT /T 0.72 Tf 100 200 Td (i) Tj ET 0 201.44 600 20 re f', font, '/Font<</T 105 0 R>>');
      expect(one(shown).coreHidden).toBe('partly');
    });

    it('measures a Type 3 glyph drawn in device pixels without any box by the em box of the widest glyph', () => {
      // The font's width of 10 pixels stands for its em, so that at 0.72 Tf the box spans 0.864 below the baseline at 200 to 6.336 above it.
      const shown = ['0 0 600 206.3 re W n', '0 0 600 203 re W n', '0 0 600 199.1 re W n'].map(
        clip =>
          one(type3Glyphs(`${clip} BT /T 0.72 Tf 100 200 Td (a) Tj ET`, { matrix: '1 0 0 1 0 0', width: 10, procedure: '10 0 d0 0 0 10 12 re f' })).coreHidden,
      );
      expect(shown).toStrictEqual(['none', 'partly', 'entirely']);
    });

    it('measures a Type 3 glyph by what its font matrix makes of it, not by its glyph units', () => {
      // An identity FontMatrix at 0.002 Tf draws a glyph 0.002 points square; a FontMatrix of 0.0001 at 4 Tf draws a 10000-unit glyph 4 points square.
      const unit = type3Glyphs('BT /T 0.002 Tf 100 200 Td (a) Tj ET', { matrix: '1 0 0 1 0 0', procedure: '1 0 0 0 1 1 d1 0 0 1 1 re f' });
      const fine = type3Glyphs('BT /T 4 Tf 100 200 Td (a) Tj ET', {
        matrix: '0.0001 0 0 0.0001 0 0',
        procedure: '10000 0 0 0 10000 10000 d1 0 0 10000 10000 re f',
      });
      expect([...unit, ...fine].map(glyph => [glyph.visible, glyph.invisibleBecause])).toStrictEqual([
        [false, 'degenerate'],
        [true, undefined],
      ]);
    });

    it('does not place glyphs in a tiling pattern cell against the clip', () => {
      // The cell is repeated wherever the pattern paints, here a one-point square, which is not tracked.
      const pattern: TestObject = {
        number: 127,
        body: streamBody(
          `/PatternType 1/PaintType 1/TilingType 1/BBox[0 0 600 800]/XStep 600/YStep 800/Resources<<${FONT_RESOURCES}>>`,
          'BT /F1 10 Tf 100 200 Td (A) Tj ET',
        ),
      };
      const shown = glyphs('/Pattern cs /P scn 0 0 1 1 re f', [pattern], `${FONT_RESOURCES}/Pattern<</P 127 0 R>>`);
      expect(shown.map(glyph => [glyph.source.kind, glyph.clip])).toStrictEqual([['pattern', 'unknown']]);
    });

    it('sees glyphs in a tiling pattern cell at the transparency of the paint that draws the cell', () => {
      // ISO 32000-1:2008, 11.6.7: the cell starts at the default transparency parameters and is composited with those of the paint.
      const pattern: TestObject = {
        number: 127,
        body: streamBody(
          `/PatternType 1/PaintType 1/TilingType 1/BBox[0 0 600 800]/XStep 600/YStep 800/Resources<<${FONT_RESOURCES}>>`,
          'BT /F1 10 Tf 100 200 Td (A) Tj ET',
        ),
      };
      const form: TestObject = {
        number: 128,
        body: streamBody(
          `/Type/XObject/Subtype/Form/BBox[0 0 600 800]/Resources<</Pattern<</P 127 0 R>>/ExtGState<</Opaque<</ca 1>>>>>>`,
          '/Opaque gs /Pattern cs /P scn 0 0 1 1 re f',
        ),
      };
      const shown = (content: string): Array<unknown> =>
        glyphs(content, [maskGroup, pattern, form], `${FONT_RESOURCES}${states}/Pattern<</P 127 0 R>>/XObject<</Fm 128 0 R>>`)
          .filter(glyph => glyph.source.kind === 'pattern')
          .map(glyph => [glyph.visible, glyph.fillAlpha, glyph.softMasked]);
      expect([
        shown('/Clear gs /Fm Do'),
        shown('/Pattern cs /P scn /Masked gs 0 0 1 1 re f'),
        shown('/Pattern cs /P scn /Clear gs 0 0 1 1 re f'),
      ]).toStrictEqual([[[true, 1, false]], [[true, 1, true]], [[false, 0, false]]]);
    });

    it('marks glyphs a later opaque rectangle covers, but not under a translucent or an earlier one', () => {
      const shown = glyphs(
        'BT /F1 10 Tf 100 200 Td (A) Tj ET BT /F1 10 Tf 300 200 Td (A) Tj ET BT /F1 10 Tf 500 200 Td (A) Tj ET 1 g 90 190 30 30 re f q /Half gs 290 190 30 30 re f Q 490 190 30 30 re f',
        [],
        `${FONT_RESOURCES}${states}`,
      );
      expect(shown.map(glyph => glyph.covered)).toStrictEqual([true, false, true]);
      expect(glyphs('1 g 90 190 30 30 re f BT /F1 10 Tf 100 200 Td (A) Tj ET').map(glyph => [glyph.covered, glyph.coreHidden])).toStrictEqual([
        [false, 'none'],
      ]);
    });

    it('marks glyphs a later rectangle covers when another glyph on the page has a quad that is not finite', () => {
      // Two scalings by 10^200 overflow the CTM, so the first glyph's quad is not finite and the glyph is left out; the second glyph lies under the white rectangle.
      const huge = `1${'0'.repeat(200)}.0`;
      const shown = glyphs(
        `q ${huge} 0 0 ${huge} 0 0 cm ${huge} 0 0 ${huge} 0 0 cm BT /F1 10 Tf (A) Tj ET Q BT /F1 10 Tf 100 200 Td (A) Tj ET 1 g 90 190 30 30 re f`,
      );
      expect(shown.map(glyph => [glyph.quad.every(value => Number.isFinite(value)), glyph.covered, glyph.coreHidden])).toStrictEqual([
        [true, true, 'entirely'],
      ]);
    });

    it('marks glyphs a clip and a fill that span the page cover when another glyph on the page has a quad that is not finite', () => {
      // A point that is not finite lies outside every clip path, so the glyph whose quad is not finite, which is left out, must not stretch the grid the other glyph is tested on.
      const huge = `1${'0'.repeat(200)}.0`;
      const shown = glyphs(
        `0 0 600 800 re W n q ${huge} 0 0 ${huge} 0 0 cm ${huge} 0 0 ${huge} 0 0 cm BT /F1 10 Tf (A) Tj ET Q BT /F1 10 Tf 100 200 Td (A) Tj ET 1 g 0 0 600 800 re f`,
      );
      expect(shown.map(glyph => [glyph.quad.every(value => Number.isFinite(value)), glyph.covered, glyph.coreHidden])).toStrictEqual([
        [true, true, 'entirely'],
      ]);
    });

    it('classifies a glyph under a text clip as unknown, also where the clip text has no font or one that cannot split it', () => {
      const rksj = type0('/90ms-RKSJ-H', 'Japan1');
      const under = (clip: string): string | undefined =>
        glyphs(`${clip} BT /F1 10 Tf 0 Tr 100 200 Td (A) Tj ET`, rksj, `/Font<</F1 101 0 R/T 105 0 R>>`).at(-1)?.clip;
      expect([
        under('BT 7 Tr (A) Tj ET'),
        under('BT /T 10 Tf 7 Tr <8E52> Tj ET'),
        under('BT /F1 10 Tf 7 Tr (A) Tj ET'),
        under('BT 3 Tr (A) Tj ET'),
        under('BT 7 Tr () Tj ET'),
      ]).toStrictEqual(['unknown', 'unknown', 'unknown', 'inside', 'inside']);
    });

    it('marks glyphs that adjacent opaque rectangles cover together, or that one covers where the clip lets them show', () => {
      // The glyph's box spans 100–106 by 198–208.
      expect([
        coveredUnder('', '90 190 13 30 re f 103 190 13 30 re f'),
        coveredUnder('0 0 600 205 re W n', '90 190 30 15 re f'),
        coveredUnder('', '90 190 30 15 re f'),
        coveredUnder('', 'q 0 0 600 205 re W n 90 190 30 30 re f Q'),
        coveredUnder('', 'q 20 20 560 760 re W n 0 150 600 200 re f Q'),
      ]).toStrictEqual([[true], [true], [false], [false], [true]]);
    });

    // ISO 32000-1:2008, 8.6.7 and 11.7.4.5, Table 149, as Ghostscript 10.05.1, MuPDF 1.25.1 and Poppler 25.03 print each: whether the page is the same without the text.
    describe('under overprinting rectangles', () => {
      const resources = [
        '/ExtGState<</M0<</op true/OP true/OPM 0>>/M1<</op true/OP true/OPM 1>>/Off<</op false/OP false>>',
        ...['Normal', 'Multiply', 'Darken', 'Screen'].map(mode => `/${mode}<</BM/${mode}>>`),
        '>>',
        `/ColorSpace<</Varnish[/Separation/Varnish/DeviceCMYK${inkTint('0 1 0 0')}]/Black[/Separation/Black/DeviceCMYK${inkTint('0 0 0 1')}]/CyanBlack[/DeviceN[/Cyan/Black]/DeviceCMYK 121 0 R]/Icc[/ICCBased 122 0 R]>>`,
        '/Font<</F1 101 0 R/T 123 0 R/U 125 0 R>>',
      ].join('');
      const objects = [
        { number: 121, body: streamBody('/FunctionType 4/Domain[0 1 0 1]/Range[0 1 0 1 0 1 0 1]', '{0 0 3 -1 roll}') },
        { number: 122, body: streamBody('/N 4', '') },
        ...squareFont(123, '0 0 700 700 d1'),
        ...squareFont(125, 'd0'),
      ];
      // Whether the glyph shown between `below` and the fills of `fills` is covered, and how much of its core box is hidden.
      const under = (text: string, fills: ReadonlyArray<string>, below = '', font = 'F1'): ReadonlyArray<unknown> => {
        const rectangles = fills.map(fill => `/Normal gs /M1 gs ${fill} 90 190 30 30 re f`).join(' ');
        const content = `${below} /Off gs ${text} BT /${font} 10 Tf 100 200 Td (A) Tj ET ${rectangles}`;
        return glyphs(content, objects, resources).map(glyph => [glyph.covered, glyph.coreHidden]);
      };
      const group = (number: number, attributes: string, content: string): TestObject => ({
        number,
        body: streamBody(
          `/Type/XObject/Subtype/Form/BBox[0 0 600 800]/Resources<<${resources}/XObject<</H 131 0 R>>>>/Group<</S/Transparency${attributes}>>`,
          content,
        ),
      });
      // The same of the glyph on a page of `content`, which draws the groups G and H, and H in G, each given by its attributes and content.
      const grouped = (
        content: string,
        [attributes, inside]: readonly [string, string],
        [innerAttributes, innermost]: readonly [string, string] = ['', ''],
        entries = '',
      ): ReadonlyArray<unknown> => {
        const page = { content, resources: `${resources}/XObject<</G 130 0 R/H 131 0 R>>`, entries };
        const text = extract(page, [...objects, group(130, attributes, inside), group(131, innerAttributes, innermost)]);
        return text.glyphs.map(glyph => [glyph.covered, glyph.coreHidden]);
      };
      const [shown, covered] = [[[false, 'none']], [[true, 'entirely']]];

      it.each([
        ['black DeviceCMYK that overprints', '/M1 gs 0 0 0 1 k'],
        ['black DeviceCMYK that knocks out', '0 0 0 1 k'],
        ['black DeviceGray', '0 g'],
        ['a Separation space of Black', '/Black cs 1 sc'],
        ['black in a DeviceN space of Cyan and Black', '/CyanBlack cs 0 1 sc'],
      ])('hides text in %s where fills replace the black plate, with ink or none, and only there', (_, text) => {
        const fills = ['0 0 0 0.35 k', '/Black cs 0 sc', '/CyanBlack cs 1 0 sc', '/Icc cs 0 0 0 0.35 sc', '1 g', '/M0 gs 0 0 0 0 k'];
        expect(fills.map(fill => under(text, [fill]))).toStrictEqual(fills.map(() => covered));
        const others = ['1 0 0 0 k', '0 0 0 0 k', '1 1 1 0 k', '/Varnish cs 1 sc', '/Icc cs 1 0 0 0 sc'];
        expect(others.map(fill => under(text, [fill]))).toStrictEqual(others.map(() => shown));
      });

      it('hides text on two plates only where fills replace both, together or one after the other', () => {
        const text = '/M1 gs 0.5 0 0 1 k';
        expect(
          [['0 0 0 1 k'], ['1 0 0 0 k'], ['0.1 0 0 0.1 k'], ['0 0 0 1 k', '1 0 0 0 k'], ['0 0 0 1 k', '0 1 0 0 k']].map(fills => under(text, fills)),
        ).toStrictEqual([shown, shown, covered, covered, shown]);
      });

      it('hides text in a spot colour where a fill replaces its plate, and text whose stroke is in one where fills replace both', () => {
        const stroked = '2 Tr /M1 gs 0 0 0 1 k /Varnish CS 1 SC';
        expect([
          under('/Varnish cs 1 sc', ['/Varnish cs 0.35 sc']),
          under('/Varnish cs 1 sc', ['1 g']),
          under('/Varnish cs 1 sc', ['/Off gs 1 g']),
          under(stroked, ['/Varnish cs 1 sc']),
          under(stroked, ['1 g']),
          under(stroked, ['1 g', '/Varnish cs 1 sc']),
        ]).toStrictEqual([covered, shown, covered, shown, shown, covered]);
      });

      it.each([
        ['RGB', '0 0 0 rg'],
        ['an ICCBased space of four components', '/Icc cs 0 0 0 1 sc'],
        ['white, which is seen where it leaves a gap', '0 0 0 0 k'],
      ])('hides text in %s, whose plates are not known, only where a fill replaces every process plate', (_, text) => {
        expect(['0 0 0 1 k', '1 1 1 0 k', '0.1 0.1 0.1 0.1 k', '1 g'].map(fill => under(text, [fill]))).toStrictEqual([shown, shown, covered, covered]);
      });

      // Table 113: a d1 glyph is painted in the colour of the text, and a d0 glyph in those its procedure sets.
      it('hides a Type 3 glyph on the plates of the text where its procedure starts with d1, and with d0 only where a fill replaces every plate', () => {
        const fills = ['1 0 0 0 k', '0 0 0 0.35 k', '1 g', '/Off gs 1 g'];
        expect(['T', 'U'].map(font => fills.map(fill => under('0 0 0 1 k', [fill], '', font)))).toStrictEqual([
          [shown, covered, covered, covered],
          [shown, shown, shown, covered],
        ]);
      });

      // 8.6.7: a paint that does not overprint erases what the other plates show under it, which leaves the shape of the text in ink that no later fill replaces.
      it('counts text as shown where it leaves a gap in the ink of a rectangle below it that the fill leaves', () => {
        const [cyan, varnish] = ['1 0 0 0 k 0 0 600 800 re f', '/Varnish cs 1 sc 0 0 600 800 re f'];
        const black = '0 0 0 0.35 k';
        expect([
          under('0 0 0 1 k', [black], cyan),
          under('/M1 gs 0 0 0 1 k', [black], cyan),
          under('0 0 0 1 k', [black, '1 0 0 0 k'], cyan),
          under('0 0 0 1 k', ['1 g'], cyan),
          under('0 0 0 1 k', ['1 g'], varnish),
          // The ink is beside the text, or another rectangle painted it white before the text.
          under('0 0 0 1 k', [black], '1 0 0 0 k 0 0 90 800 re f'),
          under('0 0 0 1 k', [black], `${cyan} 1 1 1 rg 80 180 50 50 re f`),
        ]).toStrictEqual([shown, covered, covered, covered, shown, covered, covered]);
      });

      // 11.3.5.2: white leaves the backdrop in Multiply, and with it each plate that text puts no ink on; under overprint, such a plate has the backdrop's own colour instead (11.7.4.5), which Multiply darkens.
      it('counts text in a blend mode that keeps the ink below it as leaving no gap, and white in one as hidden under any fill', () => {
        const cyan = '0.6 0 0 0 k 0 0 600 800 re f';
        const black = '0 0 0 0.35 k';
        const inMode = (mode: string, text: string): ReadonlyArray<unknown> => under(`/${mode} gs ${text}`, [black], cyan);
        expect(
          ['Multiply', 'Darken', 'Screen'].map(mode => [inMode(mode, '0 0 0 1 k'), inMode(mode, '/M1 gs 0 0 0 1 k'), inMode(mode, '0 0 0 0 k')]),
        ).toStrictEqual([
          [covered, shown, covered],
          [covered, covered, covered],
          [shown, shown, shown],
        ]);
        expect([under('/Multiply gs 0 0 0 1 k', ['1 0 0 0 k'], cyan), under('/Multiply gs 0 0 0 0 k', [])]).toStrictEqual([shown, shown]);
      });

      describe('in transparency groups', () => {
        const text = 'BT /F1 10 Tf 100 200 Td (A) Tj ET';
        const [black, cyan, tint] = ['/M1 gs 0 0 0 1 k', '/M1 gs 1 0 0 0 k 90 190 30 30 re f', '/M1 gs 0 0 0 0.35 k 90 190 30 30 re f'];
        const panel = '/Off gs 0.6 0 0 0 k 0 0 600 800 re f';
        const [device, rgb] = ['/I true/CS/DeviceCMYK', '/I true/CS/DeviceRGB'];

        // 11.4.5: the group starts from a transparent backdrop, so what it paints is opaque on every plate.
        it('hides text under an overprinting fill of an isolated group, whichever plates it replaces, but not one of a group that is not isolated', () => {
          const page = `${black} ${text} /G Do`;
          expect([
            grouped(page, [device, cyan]),
            grouped(page, [rgb, cyan]),
            grouped(page, ['/CS/DeviceCMYK', cyan]),
            grouped(page, [device, '/H Do'], ['', cyan]),
            grouped(page, ['', '/H Do'], [device, cyan]),
            grouped(page, [device, `${tint} /H Do`], ['', '']),
            // A fill that puts ink on no plate and replaces none marks nothing in the group either.
            grouped(page, [device, '/M1 gs 0 0 0 0 k 90 190 30 30 re f']),
            grouped(`${panel} /Off gs /Varnish cs 1 sc ${text} /G Do`, [device, cyan]),
          ]).toStrictEqual([covered, covered, shown, covered, covered, covered, shown, covered]);
        });

        it('hides text under a fill of the same isolated group as if both were on the page', () => {
          expect([
            grouped('/G Do', [device, `${black} ${text} ${cyan}`]),
            grouped('/G Do', [device, `${black} ${text} ${tint}`]),
            grouped('/G Do', [device, `${panel} ${black} ${text} ${tint}`]),
            grouped('/G Do', [device, `${panel} /Off gs 0 0 0 1 k ${text} ${tint}`]),
            grouped('/G Do', [rgb, `${panel} ${black} ${text} ${tint}`]),
            // The tint makes the group opaque with or without the text, so neither shows the panel below the group.
            grouped(`${panel} /G Do`, [device, `${black} ${text} ${tint}`]),
            grouped(`${panel} /G Do`, [device, `/H Do ${tint}`], [device, `${black} ${text}`]),
          ]).toStrictEqual([shown, covered, covered, shown, covered, covered, covered]);
        });

        it('counts text in an isolated group as shown where the group leaves a gap in the ink below it', () => {
          const inside = [device, `${black} ${text}`] as const;
          expect([
            grouped(`${panel} /G Do ${tint}`, inside),
            grouped(`/G Do ${tint}`, inside),
            grouped(`${panel} /G Do ${tint}`, ['', `${black} ${text}`]),
            grouped(`${panel} /G Do ${tint}`, ['/I true', '/H Do'], ['', `${black} ${text}`]),
            grouped(`${panel} /G Do ${tint} ${cyan}`, inside),
            grouped(`${panel} /Multiply gs /G Do /Normal gs ${tint}`, inside),
          ]).toStrictEqual([shown, covered, covered, shown, covered, covered]);
        });

        // Table 147, CS: Ghostscript 10.05.1 converts the group's black to every process ink, and MuPDF 1.25.1 and Poppler 25.03 to black alone.
        it('counts text in an isolated group of another colour space as on every process plate outside it, unless what is around it blends in RGB', () => {
          const inside = [rgb, `${black} ${text}`] as const;
          const gray = '/M1 gs 0.5 g 90 190 30 30 re f';
          expect([
            grouped(`/G Do ${tint}`, inside),
            grouped(`/G Do ${gray}`, inside),
            grouped(`/G Do ${tint}`, inside, undefined, '/Group<</S/Transparency/CS/DeviceRGB>>'),
            grouped(`/G Do ${tint}`, ['/CS/DeviceRGB', `${black} ${text}`]),
          ]).toStrictEqual([shown, covered, covered, covered]);
        });
      });

      it('reads a page full of text under many overprinting fills, one inside another', () => {
        // 3,000 glyphs in 30 lines, the first half in one colour and the second in another.
        const lines = Array.from({ length: 30 }, (_, at) => `1 0 0 1 10 ${String(20 + at * 25)} Tm (${'A'.repeat(100)}) Tj`);
        const page = `0 0 0 1 k BT /F1 8 Tf ${lines.slice(0, 15).join(' ')} 1 0 0 0 k ${lines.slice(15).join(' ')} ET`;
        const [none, all] = [Array.from({ length: 1500 }, () => false), Array.from({ length: 1500 }, () => true)];
        const coveredUnder = (fills: string): ReadonlyArray<boolean> => glyphs(`${page} /M1 gs ${fills}`, objects, resources).map(glyph => glyph.covered);
        expect(coveredUnder(nestedFills(50, '0.4 0 0 0 k'))).toStrictEqual([...none, ...all]);
        expect(coveredUnder(nestedFills(256, '/Varnish cs 0.35 sc'))).toStrictEqual([...none, ...none]);
        expect(coveredUnder(`${nestedFills(50, '0 0.4 0 0 k')} ${nestedFills(1, '0 0 0 0.35 k')}`)).toStrictEqual([...all, ...none]);
      });
    });

    it('reads text in a Separation or DeviceN space that names process colorants alone as on the process plates', () => {
      // ISO 32000-1:2008, 8.6.6.4 and 8.6.6.5: a colorant is painted on the plate of its name, and None on no plate, so 1 g erases the text of Black as Ghostscript 10.05.1 separates it, and leaves what a varnish or All puts on other plates.
      const spaces = [
        '[/Separation/Black/DeviceCMYK 121 0 R]',
        '[/Separation/Varnish/DeviceCMYK 121 0 R]',
        '[/Separation/All/DeviceCMYK 121 0 R]',
        '[/DeviceN[/Cyan/Magenta/Yellow 120 0 R/None]/DeviceCMYK 122 0 R]',
        '[/DeviceN[/Black/Varnish]/DeviceCMYK 123 0 R]',
        '[/Indexed[/DeviceN[/Black]/DeviceCMYK 121 0 R]0<ff>]',
        '[/Indexed[/Separation/Varnish/DeviceCMYK 121 0 R]0<ff>]',
      ];
      const objects = [
        { number: 120, body: '/Black' },
        ...[1, 5, 2].map((inputs, index) => ({
          number: 121 + index,
          body: streamBody(`/FunctionType 4/Domain[${'0 1 '.repeat(inputs)}]/Range[0 1 0 1 0 1 0 1]`, `{${'pop '.repeat(inputs)}0 0 0 1}`),
        })),
      ];
      const covered = spaces.map(text =>
        glyphs(
          '/Text cs BT /F1 10 Tf 100 200 Td (A) Tj ET /Over gs 1 g 90 190 30 30 re f',
          objects,
          `${FONT_RESOURCES}/ColorSpace<</Text ${text}>>/ExtGState<</Over<</op true/OPM 1>>>>`,
        ).map(glyph => glyph.covered),
      );
      expect(covered).toStrictEqual([[true], [false], [false], [true], [false], [true], [false]]);
    });

    it('marks glyphs one rectangle of a fill of several covers, unless the rectangles overlap', () => {
      // Overlapping rectangles can cancel by the nonzero rule when drawn in opposite directions, and leave a hole by the even-odd rule.
      expect([
        coveredUnder('', '0 0 1 1 re 90 190 30 30 re f'),
        coveredUnder('', '0 0 1 1 re 90 190 30 30 re f*'),
        coveredUnder('', '90 190 30 30 re 95 195 5 5 re f'),
        coveredUnder('', '90 190 30 30 re 120 190 -30 30 re f'),
      ]).toStrictEqual([[true], [true], [false], [false]]);
    });

    it('marks glyphs whose core box a clip or a later rectangle hides in part or entirely, measured in ems', () => {
      // T's descriptor gives descent −300 and ascent 1100: at 10 points from (100, 200) the advance box spans 197–211 and the core box 198.8–208.8.
      const tall: ReadonlyArray<TestObject> = [
        { number: 105, body: '<</Type/Font/Subtype/Type1/BaseFont/Tall/FirstChar 65/LastChar 65/Widths[600]/FontDescriptor 112 0 R>>' },
        {
          number: 112,
          body: '<</Type/FontDescriptor/FontName/Tall/Flags 32/FontBBox[0 -300 1000 1100]/ItalicAngle 0/Ascent 1100/Descent -300/CapHeight 700/StemV 80>>',
        },
      ];
      const hidden = (clip: string, after = ''): Array<unknown> =>
        glyphs(`${clip} BT /T 10 Tf 100 200 Td (A) Tj ET 1 g ${after}`, tall, '/Font<</T 105 0 R>>').map(glyph => [glyph.clip, glyph.coreHidden]);
      expect([
        hidden(''),
        hidden('0 0 600 209.5 re W n'),
        hidden('0 198.5 600 600 re W n'),
        hidden('0 0 600 205 re W n'),
        hidden('0 0 600 198.5 re W n'),
        hidden('', '0 204 600 20 re f'),
      ]).toStrictEqual([
        [['inside', 'none']],
        [['partial', 'none']],
        [['partial', 'none']],
        [['partial', 'partly']],
        [['partial', 'entirely']],
        [['inside', 'partly']],
      ]);
    });

    it('counts a cut into the core box only past 0.1 em from its side', () => {
      // Chromium's page-margin clip cuts correct proofs 0.02 to 0.04 em deep, from the top of the em box or the side of a glyph in a column; clips and covers that show part of a character cut 0.5 em or more.
      expect([
        coreHiddenUnder('0 0 600 207.6 re W n'),
        coreHiddenUnder('100.2 0 500 800 re W n'),
        coreHiddenUnder('0 0 600 206.5 re W n'),
        coreHiddenUnder('103 0 500 800 re W n'),
        coreHiddenUnder('', '0 199.8 600 20 re f'),
      ]).toStrictEqual([['none'], ['none'], ['partly'], ['partly'], ['partly']]);
    });

    // The A at 10 points from (100, 200) has its core box at 100–106 by 198.8–208.
    it.each<[string, TestPage, PageGlyph['coreHidden']]>([
      ['0.1 em into it from the left', { entries: '/CropBox[101 0 600 800]' }, 'none'],
      ['0.11 em into it from the left', { entries: '/CropBox[101.1 0 600 800]' }, 'partly'],
      ['0.099 em into it from the 0.7 em its capitals rise', { entries: '/CropBox[0 0 600 206.01]' }, 'none'],
      ['0.101 em into it from the height its capitals rise to', { entries: '/CropBox[0 0 600 205.99]' }, 'partly'],
      ['0.1 em into it from the baseline', { entries: '/CropBox[0 201 600 800]' }, 'none'],
      ['0.11 em into it from the baseline', { entries: '/CropBox[0 201.1 600 800]' }, 'partly'],
      ['so that only the space below its baseline shows', { entries: '/CropBox[0 0 600 200]' }, 'entirely'],
      ['above its capital height, so that a tall one could still show', { entries: '/CropBox[0 206 600 800]' }, 'partly'],
      ['so that 0.11 em of it shows', { entries: '/CropBox[0 0 101.1 800]' }, 'partly'],
      ['so that 0.1 em of it shows', { entries: '/CropBox[0 0 101 800]' }, 'entirely'],
      ['off it', { entries: '/CropBox[0 0 100 800]' }, 'entirely'],
      ['through it by the MediaBox alone', { mediaBox: '0 0 103 800' }, 'partly'],
      ['through it by the MediaBox a CropBox is larger than', { mediaBox: '0 0 103 800', entries: '/CropBox[0 0 600 800]' }, 'partly'],
      ['where a clip hides the rest', { content: '104 0 600 800 re W n', entries: '/CropBox[0 0 103 800]' }, 'entirely'],
    ])('measures what the edge of the page hides of a glyph, cutting %s', (_, page, expected) => {
      const { glyphs: shown } = extract({ ...page, content: `${String(page.content ?? '')} BT /F1 10 Tf 100 200 Td (A) Tj ET`, resources: FONT_RESOURCES });
      expect(one(shown).coreHidden).toBe(expected);
    });

    // A page smaller than the quarter of a large glyph's box that lies between two points of the grid. The A's core box is 0.6 em wide and spans −0.12 to 0.8 em.
    it.each<[string, TestPage, PageGlyph['coreHidden']]>([
      ['a business card in it', { content: 'BT /F1 1000 Tf -271 10 Td (A) Tj ET', mediaBox: '0 0 255 155' }, 'partly'],
      ['a page within its box', { content: 'BT /F1 1000 Tf (A) Tj ET', entries: '/CropBox[200 300 240 340]' }, 'partly'],
      ['a page beside its box', { content: 'BT /F1 1000 Tf -600 0 Td (A) Tj ET', mediaBox: '0 0 40 40' }, 'entirely'],
      ['a page in its box, turned 45 degrees', { content: 'BT /F1 1 Tf 700 700 -700 700 300 -200 Tm (A) Tj ET', mediaBox: '180 100 220 140' }, 'partly'],
      [
        'a page beside its box and within the bounds of it, turned 45 degrees',
        { content: 'BT /F1 1 Tf 700 700 -700 700 300 -200 Tm (A) Tj ET', mediaBox: '600 -200 640 -160' },
        'entirely',
      ],
      ['a page a later fill hides', { content: 'BT /F1 1000 Tf (A) Tj ET 1 g 200 300 40 40 re f', entries: '/CropBox[200 300 240 340]' }, 'entirely'],
      ['a page outside its clip', { content: '0 0 190 800 re W n BT /F1 1000 Tf (A) Tj ET', entries: '/CropBox[200 300 240 340]' }, 'entirely'],
    ])('tells whether a glyph larger than the page shows on it: %s', (_, page, expected) => {
      expect(one(extract({ ...page, resources: FONT_RESOURCES }).glyphs).coreHidden).toBe(expected);
    });

    // Helvetica gives no ink box and no CapHeight; at 10 points its letters rise to 7.2 and its p goes down to −2.1.
    it.each<[string, string, string, ReadonlyArray<PageGlyph['coreHidden']>]>([
      ['capitals, cropped to their ink', 'AH', '0 0 600 7.2', ['none', 'none']],
      ['capitals under a clip as large as the page', 'AH', '0 0 600 7.2', ['none', 'none']],
      ['capitals cut across the middle', 'AH', '0 0 600 4', ['partly', 'partly']],
      ['small letters cropped to their ink', 'nox', '0 0 600 5.3', ['none', 'none', 'none']],
      ['letters that go below the baseline, cropped to their ink', 'Hp', '0 -2.1 600 7.2', ['none', 'none']],
      ['a letter that goes below the baseline, cut there', 'Hp', '0 0 600 7.2', ['none', 'partly']],
      ['a character not known to stand on the baseline', String.raw`H\265`, '0 0 600 7.2', ['none', 'partly']],
    ])('judges ink the font gives no box for by its character at the edge of the page: %s', (label, text, box, expected) => {
      const clip = label.includes('clip') ? '0 0 600 7.2 re W n ' : '';
      const shown = extract({
        content: `${clip}BT /T 10 Tf (${text}) Tj ET`,
        resources: '/Font<</T<</Type/Font/Subtype/Type1/BaseFont/Helvetica/Encoding/WinAnsiEncoding>>>>',
        mediaBox: box,
      }).glyphs;
      expect(shown.map(glyph => glyph.coreHidden)).toStrictEqual(expected);
    });

    // At 10 points an edge at 4.51 lies 0.099 em under the top of capitals 0.55 em high and 0.109 em under that of capitals 0.56 em high; without a CapHeight they are taken to be 0.65 em high.
    it.each([
      ['550', ['none', 'none', 'none']],
      ['560', ['partly', 'none', 'none']],
      ['0', ['partly', 'partly', 'none']],
    ])('takes the height of a capital at the edge of the page from its font, unless that is too low to be true: a CapHeight of %s', (height, expected) => {
      const objects: ReadonlyArray<TestObject> = [
        { number: 105, body: '<</Type/Font/Subtype/Type1/BaseFont/Low/FirstChar 65/LastChar 65/Widths[600]/FontDescriptor 112 0 R>>' },
        {
          number: 112,
          body: `<</Type/FontDescriptor/FontName/Low/Flags 32/FontBBox[0 -300 1000 900]/ItalicAngle 0/Ascent 900/Descent -300/CapHeight ${height}/StemV 80>>`,
        },
      ];
      const hidden = ['4.51', '5.49', '5.51'].map(
        edge => one(extract({ content: 'BT /T 10 Tf (A) Tj ET', resources: '/Font<</T 105 0 R>>', mediaBox: `0 0 600 ${edge}` }, objects).glyphs).coreHidden,
      );
      expect(hidden).toStrictEqual(expected);
    });

    it('does not test a glyph of a tiling pattern’s cell against the edge of the page, since its place is unknown', () => {
      const cell = streamBody(
        `/PatternType 1/PaintType 1/TilingType 1/BBox[0 0 2000 800]/XStep 600/YStep 800/Resources<<${FONT_RESOURCES}>>`,
        'BT /F1 10 Tf 700 200 Td (A) Tj ET',
      );
      const shown = glyphs('/Pattern cs /P scn 0 0 600 800 re f', [{ number: 120, body: cell }], '/Pattern<</P 120 0 R>>');
      expect(shown.map(glyph => [glyph.source.kind, glyph.coreHidden])).toStrictEqual([['pattern', 'none']]);
    });

    it('measures the core box of a Type 3 glyph in text space under a y-flipped font matrix', () => {
      // Chromium's FontMatrix [.001 0 0 -.001 0 0] under a y-flipped text matrix and CTM puts the baseline at 700 and the core box at 698.8–708.8.
      const font = { matrix: '.001 0 0 -.001 0 0', bbox: '100 120 900 -880', procedure: '1000 0 100 -880 900 120 d1 100 -880 800 1000 re f' };
      const hidden = ['0 0 600 710 re W n', '0 0 600 704 re W n'].map(
        clip => one(type3Glyphs(`${clip} 1 0 0 -1 0 800 cm BT /T 10 Tf 1 0 0 -1 50 100 Tm (a) Tj ET`, font)).coreHidden,
      );
      expect(hidden).toStrictEqual(['none', 'partly']);
    });

    it('takes a d1 box up to 16 em wide as the ink, and a wider one as damage', () => {
      // At 10 points from (100, 200) a clip from x 120 keeps the first 2 em: it cuts ink 16 em wide, but not the core box of the 1 em advance that stands in for a damaged one.
      const hidden = ['16000', '16001'].map(
        width =>
          one(
            type3Glyphs('0 0 120 800 re W n BT /T 10 Tf 100 200 Td (a) Tj ET', {
              matrix: '0.001 0 0 0.001 0 0',
              procedure: `1000 0 0 0 ${width} 700 d1 0 0 ${width} 700 re f`,
            }),
          ).coreHidden,
      );
      expect(hidden).toStrictEqual(['partly', 'none']);
    });

    it('measures a glyph whose extent lies wholly outside the em box by its whole extent', () => {
      // A d0 glyph under FontBBox −500 to −200 thousandths lies below the em box's bottom of −120: at 10 points from (100, 200) it spans 195–198, and a clip from 196.5 cuts 0.15 em of it.
      const glyph = one(
        type3Glyphs('0 196.5 600 600 re W n BT /T 10 Tf 100 200 Td (a) Tj ET', {
          matrix: '0.001 0 0 0.001 0 0',
          bbox: '0 -500 1000 -200',
          procedure: '1000 0 d0 0 -500 1000 300 re f',
        }),
      );
      expect([round(glyph.quad), glyph.coreHidden]).toStrictEqual([[100, 195, 110, 195, 110, 198, 100, 198], 'partly']);
    });

    it('limits the core box of a vertical glyph to the em width centred on it', () => {
      // CID 65 is 2000 thousandths wide: at 20 points from (80, 200) its box spans 60–100 across the column and its core box 70–90.
      const hidden = ['65 0 600 800 re W n', '75 0 600 800 re W n'].map(clip =>
        shownIn(`${clip} BT /V 20 Tf 80 200 Td <0041> Tj ET`, '/W[65[2000]]').map(glyph => glyph.coreHidden),
      );
      expect(hidden).toStrictEqual([['none'], ['partly']]);
    });

    it('measures a vertical glyph narrower than an em by its whole width', () => {
      // CID 65 is 500 thousandths wide: at 20 points from (80, 200) its box spans 75–85, and a clip 1.5 points into it cuts less than 0.1 em.
      const hidden = ['76.5 0 600 800 re W n', '78 0 600 800 re W n'].map(clip =>
        shownIn(`${clip} BT /V 20 Tf 80 200 Td <0041> Tj ET`, '/W[65[500]]').map(glyph => glyph.coreHidden),
      );
      expect(hidden).toStrictEqual([['none'], ['partly']]);
    });

    it('marks a TrueType glyph hidden in part by a later fill over ink that rises above every advance box on the page', () => {
      // At 10 points from (100, 700) the advance box spans 698.8–708.8, the ink 699–712 and the ink inset by 0.1 em 700–711; a fill from 709 lies above the advance box and cuts 0.2 em into the ink, and one from 711.5 misses the inset ink.
      const program = syntheticTrueType({
        name: 'Test',
        glyphs: [{ advance: 1000 }, { advance: 1000, box: [100, -100, 900, 1200] }],
        characters: [[0x5c_71, 1]],
      });
      const hidden = ['0 709 600 20 re f', '0 711.5 600 20 re f'].map(fill =>
        glyphs(`BT /T 10 Tf 100 700 Td <0001> Tj ET 1 g ${fill}`, embeddedFont('Identity-H', program), '/Font<</T 105 0 R>>').map(glyph => [
          glyph.covered,
          glyph.coreHidden,
        ]),
      );
      expect(hidden).toStrictEqual([[[false, 'partly']], [[false, 'none']]]);
    });

    it('still finds a later fill over an ordinary glyph when two Type 3 glyphs have ink 2e308 points apart', () => {
      // Each Type 3 FontMatrix moves its glyph's d1 box 1e308 units sideways, so the ink boxes lie near −1e308 and 1e308, outside the page, while their advance boxes stay at (100, 600); the span between them overflows to Infinity.
      const far = `${'1'.padEnd(309, '0')}.0`;
      // The A at 10 points from (100, 200) spans 100–106 by 198–208; one fill covers it and the other lies beside it.
      const states = ['90 190 40 30 re f', '120 190 40 30 re f'].map(fill =>
        glyphs(
          `BT /E 1 Tf 100 600 Td (a) Tj /G 1 Tf (a) Tj ET BT /F1 10 Tf 100 200 Td (A) Tj ET 1 g ${fill}`,
          [...shiftedType3(120, `-${far}`), ...shiftedType3(130, far)],
          '/Font<</F1 101 0 R/E 120 0 R/G 130 0 R>>',
        ).map(glyph => [glyph.covered, glyph.coreHidden]),
      );
      expect(states).toStrictEqual([
        [
          [false, 'entirely'],
          [false, 'entirely'],
          [true, 'entirely'],
        ],
        [
          [false, 'entirely'],
          [false, 'entirely'],
          [false, 'none'],
        ],
      ]);
    });

    it('measures a vertical TrueType glyph by its ink, placed by the position vector', () => {
      // 9.2.4 and 9.7.4.3: origin 0 lies at −v = (−0.5, −0.88) em from the text position, so ink 500–900 across lies 0–0.4 em right of it: at 20 points from (80, 200), 80–88 in a box 70–90.
      const program = syntheticTrueType({
        name: 'Test',
        glyphs: [{ advance: 1000 }, { advance: 1000, box: [500, -100, 900, 800] }],
        characters: [[0x5c_71, 1]],
      });
      const hidden = ['76 0 600 800 re W n', '84 0 600 800 re W n'].map(clip =>
        glyphs(`${clip} BT /V 20 Tf 80 200 Td <0001> Tj ET`, embeddedFont('Identity-V', program), '/Font<</V 105 0 R>>').map(glyph => glyph.coreHidden),
      );
      expect(hidden).toStrictEqual([['none'], ['partly']]);
    });

    it('collapses the inset box of a glyph narrower than 0.2 em to its centre line', () => {
      // CID 65 is 100 thousandths wide: at 10 points from (100, 200) it spans 100–101, and its inset box is the line x = 100.5.
      const narrow: ReadonlyArray<TestObject> = [
        { number: 105, body: '<</Type/Font/Subtype/Type0/BaseFont/Test/Encoding/Identity-H/DescendantFonts[106 0 R]>>' },
        {
          number: 106,
          body: '<</Type/Font/Subtype/CIDFontType2/BaseFont/Test/CIDSystemInfo<</Registry(Adobe)/Ordering(Identity)/Supplement 0>>/DW 1000/W[65[100]]/FontDescriptor 111 0 R>>',
        },
      ];
      const hidden = ['100.4 0 500 800 re W n', '100.6 0 500 800 re W n'].map(clip =>
        glyphs(`${clip} BT /T 10 Tf 100 200 Td <0041> Tj ET`, narrow, '/Font<</T 105 0 R>>').map(glyph => glyph.coreHidden),
      );
      expect(hidden).toStrictEqual([['none'], ['partly']]);
    });

    it('classifies glyphs against Bézier and polygon clips with both fill rules', () => {
      // A circle of radius 50 around (300, 300) drawn with Bézier curves, which the glyph at (100, 200) lies outside.
      const circle = '350 300 m 350 327.6 327.6 350 300 350 c 272.4 350 250 327.6 250 300 c 250 272.4 272.4 250 300 250 c 327.6 250 350 272.4 350 300 c h W n';
      // Two overlapping squares drawn in the same direction: their overlap winds twice, inside by the nonzero rule and outside by the even-odd rule.
      const squares = '50 150 m 150 150 l 150 250 l 50 250 l h 80 180 m 180 180 l 180 280 l 80 280 l h';
      expect([
        clipped(circle),
        clipped(`${squares} W n`),
        clipped(`${squares} W* n`),
        clipped('0 0 m 104 0 l 104 800 l 0 800 l h W n'),
        clipped(''),
      ]).toStrictEqual([['outside'], ['inside'], ['outside'], ['partial'], ['inside']]);
    });

    it('makes a Type 3 glyph whose procedure paints nothing invisible and empty', () => {
      const glyph = one(type3Glyphs('BT /T 10 Tf (a) Tj ET', { matrix: '0.001 0 0 0.001 0 0', procedure: '1000 0 0 0 800 700 d1' }));
      expect([glyph.visible, glyph.invisibleBecause, glyph.empty]).toStrictEqual([false, 'empty-glyph', true]);
    });
  });

  describe('notdef glyphs', () => {
    it('marks CID 0 and glyph index 0 as notdef', () => {
      // 9.7.6.3: "the glyph for CID 0 (which shall be present)" is the substitute; glyph index 0 is the TrueType .notdef glyph.
      expect(notdef('BT /T 10 Tf <00000001> Tj ET', cidNotdefFont('/Identity'))).toStrictEqual([
        [true, 'notdef', undefined],
        [false, undefined, undefined],
      ]);
      expect(notdef('BT /T 10 Tf <0001> Tj ET', cidNotdefFont('108 0 R'))).toStrictEqual([[true, 'notdef', undefined]]);
    });

    it('marks a Type 3 name without a procedure, and g0 of a Chromium-shaped font inside and outside ActualText', () => {
      // 9.6.5: "If the name is not present as a key in CharProcs, no glyph shall be painted"; Chromium draws the source font's .notdef, glyph 0, as g0.
      const chromium: ReadonlyArray<TestObject> = [
        {
          number: 105,
          body: '<</Type/Font/Subtype/Type3/FontBBox[0 0 1000 1000]/FontMatrix[0.001 0 0 0.001 0 0]/CharProcs<</g0 106 0 R/g1A 106 0 R>>/Encoding<</Differences[0/g0/g1A/g2B]>>/FirstChar 0/LastChar 2/Widths[1000 1000 1000]/FontDescriptor 111 0 R/ToUnicode 107 0 R>>',
        },
        { number: 106, body: streamBody('', '1000 0 100 -880 900 120 d1 100 -880 800 1000 re f') },
        { number: 107, body: streamBody('', 'begincmap 1 begincodespacerange <00> <FF> endcodespacerange 1 beginbfchar <01> <5C71> endbfchar endcmap') },
      ];
      expect(notdef('BT /T 10 Tf <00> Tj /Span <</ActualText <FEFFDB80DC01>>> BDC <00> Tj EMC <0102> Tj ET', chromium)).toStrictEqual([
        [true, 'notdef', undefined],
        [true, 'notdef', 0],
        [false, undefined, undefined],
        [true, 'notdef', undefined],
      ]);
    });
  });
});

// Whether each glyph is visible, why not, whether it is covered and how much of its core box is hidden.
const flags = (page: PageText): Array<unknown> => page.glyphs.map(glyph => [glyph.visible, glyph.invisibleBecause, glyph.covered, glyph.coreHidden]);

// Each warning as its code, then, for a note on an optional content group or membership dictionary, the object and whether printing could change its state or OCGs does not list it.
const groupNotes = (warnings: ReadonlyArray<InspectWarning>): Array<string> =>
  warnings.map(({ code, detail }) => {
    const note = /^the (?:optional content group|membership dictionary) (\d+ \d+ R) .*(printing could change|does not list)/u.exec(detail);
    return note === null ? `${code} ${detail}` : `${code} ${note[1] ?? ''} ${note[2] ?? ''}`;
  });

describe('optional content', () => {
  // Group On (object 120) is on and group Off (object 121) off in the default configuration.
  const CATALOG = '/OCProperties<</OCGs[120 0 R 121 0 R]/D<</OFF[121 0 R]>>>>';
  const GROUPS: ReadonlyArray<TestObject> = [
    { number: 120, body: '<</Type/OCG/Name(On)>>' },
    { number: 121, body: '<</Type/OCG/Name(Off)>>' },
  ];
  const RESOURCES = `${FONT_RESOURCES}/Properties<</On 120 0 R/Off 121 0 R>>`;

  const read = (content: string, objects: ReadonlyArray<TestObject> = [], options: ExtractTextOptions = {}, resources = RESOURCES): PageText =>
    extractText(loadDocument(textPdfBytes({ pages: [{ content, resources }], objects: [...FONTS, ...GROUPS, ...objects], catalog: CATALOG })), 0, options);

  it('reads text that optional content hides as invisible for that reason first, and as drawn when optional content is ignored', () => {
    // ISO 32000-1:2008, 8.11.3.1: hidden content "shall not be drawn"; the reason comes before the render mode, so hidden text in mode 3 says optional content.
    const content = 'BT /F1 10 Tf (A) Tj /OC /Off BDC (B) Tj 3 Tr (A) Tj 0 Tr EMC /OC /On BDC (B) Tj EMC ET';
    expect([flags(read(content)), flags(read(content, [], { optionalContent: 'ignore' }))]).toStrictEqual([
      [
        [true, undefined, false, 'none'],
        [false, 'optional-content', false, 'none'],
        [false, 'optional-content', false, 'none'],
        [true, undefined, false, 'none'],
      ],
      [
        [true, undefined, false, 'none'],
        [true, undefined, false, 'none'],
        [false, 'render-mode', false, 'none'],
        [true, undefined, false, 'none'],
      ],
    ]);
  });

  it('lets a fill that optional content hides cover nothing', () => {
    const content = 'BT /F1 10 Tf 100 100 Td (A) Tj (B) Tj ET /OC /Off BDC 0 0 600 800 re f EMC';
    expect([flags(read(content)), flags(read(content, [], { optionalContent: 'ignore' }))]).toStrictEqual([
      [
        [true, undefined, false, 'none'],
        [true, undefined, false, 'none'],
      ],
      [
        [true, undefined, true, 'entirely'],
        [true, undefined, true, 'entirely'],
      ],
    ]);
  });

  it.each([
    ['paints only where optional content hides it', '1000 0 d0 /OC /Off BDC 0 0 1000 1000 re f EMC', [false, 'optional-content']],
    ['paints where optional content shows it too', '1000 0 d0 /OC /Off BDC 0 0 1000 1000 re f EMC 0 0 500 500 re f', [true, undefined]],
    ['paints visibly only at alpha 0', '1000 0 d0 /OC /Off BDC 0 0 1000 1000 re f EMC /Clear gs 0 0 500 500 re f', [false, 'alpha']],
    // The paints of a soft mask's group make the mask, not the glyph.
    ['sets a soft mask and paints only where optional content hides it', '1000 0 d0 /Mask gs /OC /Off BDC 0 0 1000 1000 re f EMC', [false, 'optional-content']],
    ['sets a soft mask and paints only at alpha 0', '1000 0 d0 /Clear gs /Mask gs 0 0 1000 1000 re f', [false, 'alpha']],
    // Table 113: a d1 glyph's colour is the text's, but its shape is what its procedure paints.
    ['is d1 and paints only where optional content hides it', '1000 0 0 0 1000 1000 d1 /OC /Off BDC 0 0 1000 1000 re f EMC', [false, 'optional-content']],
    ['is d1 and paints where optional content shows it too', '1000 0 0 0 1000 1000 d1 /OC /Off BDC 0 0 1000 1000 re f EMC 0 0 500 500 re f', [true, undefined]],
    // 8.7.3.1: a tiling pattern paints by replicating its cell, so the cell's paints are what the glyph shows.
    [
      'fills with a tiling pattern whose cell paints only where optional content hides it',
      '1000 0 d0 /Pattern cs /Hidden scn 0 0 1000 1000 re f',
      [false, 'optional-content'],
    ],
    ['fills with a tiling pattern whose cell paints only at alpha 0', '1000 0 d0 /Pattern cs /Clear scn 0 0 1000 1000 re f', [false, 'alpha']],
    ['fills with a tiling pattern whose cell paints', '1000 0 d0 /Pattern cs /Shown scn 0 0 1000 1000 re f', [true, undefined]],
  ])('reads a Type 3 glyph whose procedure %s', (_name, procedure, expected) => {
    // Table 113: a d0 glyph's procedure "specifies both its shape and its colour", so what it paints decides whether the glyph is seen.
    const font: ReadonlyArray<TestObject> = [
      {
        number: 105,
        body: '<</Type/Font/Subtype/Type3/FontBBox[0 0 1000 1000]/FontMatrix[0.001 0 0 0.001 0 0]/CharProcs<</a 106 0 R>>/Encoding<</Differences[97/a]>>/FirstChar 97/LastChar 97/Widths[1000]/Resources<</Properties<</Off 121 0 R>>/ExtGState<</Clear<</ca 0/CA 0>>/Mask<</SMask<</S/Luminosity/G 107 0 R>>>>>>/Pattern<</Hidden 108 0 R/Clear 109 0 R/Shown 112 0 R>>>>>>',
      },
      { number: 106, body: streamBody('', procedure) },
      { number: 107, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 1000 1000]/Group<</S/Transparency/CS/DeviceGray>>', '1 g 0 0 1000 1000 re f') },
      {
        number: 108,
        body: streamBody(
          '/PatternType 1/PaintType 1/TilingType 1/BBox[0 0 1000 1000]/XStep 1000/YStep 1000/Resources<</Properties<</Off 121 0 R>>/ExtGState<</Clear<</ca 0/CA 0>>>>>>',
          '/OC /Off BDC 0 0 1000 1000 re f EMC',
        ),
      },
      {
        number: 109,
        body: streamBody(
          '/PatternType 1/PaintType 1/TilingType 1/BBox[0 0 1000 1000]/XStep 1000/YStep 1000/Resources<</Properties<</Off 121 0 R>>/ExtGState<</Clear<</ca 0/CA 0>>>>>>',
          '/Clear gs 0 0 1000 1000 re f',
        ),
      },
      {
        number: 112,
        body: streamBody(
          '/PatternType 1/PaintType 1/TilingType 1/BBox[0 0 1000 1000]/XStep 1000/YStep 1000/Resources<</Properties<</Off 121 0 R>>/ExtGState<</Clear<</ca 0/CA 0>>>>>>',
          '0 0 1000 1000 re f',
        ),
      },
    ];
    const page = read('BT /T 10 Tf (a) Tj ET', font, {}, `${RESOURCES}/Font<</T 105 0 R>>`);
    expect(page.glyphs.map(glyph => [glyph.visible, glyph.invisibleBecause])).toStrictEqual([expected]);
  });

  it('bounds the reading of a configuration of many groups by the entries it reads, 1,000,000 a page', () => {
    // A Print usage application naming 998 groups with 999 categories charges each group's categories: OCGs 998, ON k, AS 1, Category 999, the application's OCGs 998, and 998 × 999 for the groups' categories, 999,998 + k in all.
    const groups = Array.from({ length: 998 }, () => '120 0 R').join(' ');
    const categories = Array.from({ length: 999 }, (_, index) => `/C${String(index)}`).join('');
    const reading = (on: number): PageText =>
      extractText(
        loadDocument(
          textPdfBytes({
            pages: [{ content: '/OC /On BDC BT /F1 10 Tf (A) Tj ET EMC', resources: RESOURCES }],
            objects: [...FONTS, ...GROUPS],
            catalog: `/OCProperties<</OCGs[${groups}]/D<</ON[${Array.from({ length: on }, () => '120 0 R').join(' ')}]/AS[<</Event/Print/Category[${categories}]/OCGs[${groups}]>>]>>>>`,
          }),
        ),
        0,
      );
    expect(flags(reading(2))).toStrictEqual([[true, undefined, false, 'none']]);
    expect(() => reading(3)).toThrow(expect.objectContaining({ reason: 'optional-content-entries' }));
  });

  it('refuses an optionalContent mode outside its type', () => {
    for (const mode of ['on', 'Print']) {
      const options: ExtractTextOptions = {};
      Reflect.set(options, 'optionalContent', mode);
      expect(() => read('', [], options)).toThrow(InvalidArgumentError);
    }
  });

  it('applies the own PrintState of each listed group over the default configuration in print mode', () => {
    // ISO 32000-1:2008, Table 102: group 130 is on by D and prints OFF, 131 is off by D and prints ON, 132 has no usage; 133 prints OFF but OCGs does not list it, so it has no effect (Table 100).
    const objects: ReadonlyArray<TestObject> = [
      { number: 130, body: '<</Type/OCG/Name(PrintOff)/Usage<</Print<</PrintState/OFF>>>>>>' },
      { number: 131, body: '<</Type/OCG/Name(PrintOn)/Usage<</Print<</PrintState/ON>>>>>>' },
      { number: 132, body: '<</Type/OCG/Name(Plain)>>' },
      { number: 133, body: '<</Type/OCG/Name(Unlisted)/Usage<</Print<</PrintState/OFF>>>>>>' },
    ];
    const bytes = textPdfBytes({
      pages: [
        {
          content: 'BT /F1 10 Tf /OC /A BDC (A) Tj EMC /OC /B BDC (B) Tj EMC /OC /C BDC (A) Tj EMC /OC /D BDC (B) Tj EMC ET',
          resources: `${FONT_RESOURCES}/Properties<</A 130 0 R/B 131 0 R/C 132 0 R/D 133 0 R>>`,
        },
      ],
      objects: [...FONTS, ...objects],
      catalog: '/OCProperties<</OCGs[130 0 R 131 0 R 132 0 R]/D<</OFF[131 0 R]>>>>',
    });
    const page = (optionalContent: 'default' | 'print'): PageText => extractText(loadDocument(bytes), 0, { optionalContent });
    const [defaults, printed] = [page('default'), page('print')];
    expect([flags(defaults), flags(printed)]).toStrictEqual([
      [
        [true, undefined, false, 'none'],
        [false, 'optional-content', false, 'none'],
        [true, undefined, false, 'none'],
        [true, undefined, false, 'none'],
      ],
      [
        [false, 'optional-content', false, 'none'],
        [true, undefined, false, 'none'],
        [true, undefined, false, 'none'],
        [true, undefined, false, 'none'],
      ],
    ]);
    // The default mode notes the two groups whose state printing could change; the print mode applies that state, and notes the group it turns on, which renderers that apply only a PrintState of OFF leave off.
    expect([groupNotes(defaults.warnings), groupNotes(printed.warnings)]).toStrictEqual([
      ['optional-content 130 0 R printing could change', 'optional-content 131 0 R printing could change', 'optional-content 133 0 R does not list'],
      ['optional-content 131 0 R printing could change', 'optional-content 133 0 R does not list'],
    ]);
  });

  it('notes what print mode reads through a PrintState of ON over an OFF of the default configuration or a usage application dictionary', () => {
    // Group 130 is off by D and prints ON, which Ghostscript 10.05.1 with -dPrinted and pdf.js leave off; 131 is on by D and prints ON, 132 on by D and prints OFF, 133 on by D with a View usage OFF that a usage application dictionary with Event Print names (ISO 32000-1:2008, 8.11.4.5); the second such dictionary names 131 and 132 for Print, which agrees with their PrintState.
    const objects: ReadonlyArray<TestObject> = [
      { number: 130, body: '<</Type/OCG/Name(PrintOn)/Usage<</Print<</PrintState/ON>>>>>>' },
      { number: 131, body: '<</Type/OCG/Name(AlreadyOn)/Usage<</Print<</PrintState/ON>>>>>>' },
      { number: 132, body: '<</Type/OCG/Name(PrintOff)/Usage<</Print<</PrintState/OFF>>>>>>' },
      { number: 133, body: '<</Type/OCG/Name(ViewOff)/Usage<</View<</ViewState/OFF>>>>>>' },
      { number: 140, body: '<</Type/OCMD/OCGs[130 0 R]/P/AllOff>>' },
      { number: 141, body: '<</Type/OCMD/OCGs[131 0 R]/P/AllOff>>' },
      { number: 142, body: '<</Type/OCMD/OCGs[132 0 R]>>' },
    ];
    const bytes = textPdfBytes({
      pages: [
        {
          content: 'BT /F1 10 Tf /OC /A BDC (A) Tj EMC /OC /B BDC (B) Tj EMC /OC /C BDC (A) Tj EMC /OC /G BDC (B) Tj EMC /OC /V BDC (A) Tj EMC ET',
          resources: `${FONT_RESOURCES}/Properties<</A 140 0 R/B 141 0 R/C 142 0 R/G 130 0 R/V 133 0 R>>`,
        },
      ],
      objects: [...FONTS, ...objects],
      catalog:
        '/OCProperties<</OCGs[130 0 R 131 0 R 132 0 R 133 0 R]/D<</OFF[130 0 R]/AS[<</Event/Print/Category[/View]/OCGs[133 0 R]>><</Event/Print/Category[/Print]/OCGs[131 0 R 132 0 R]>>]>>>>',
    });
    const page = (optionalContent: 'default' | 'print'): PageText => extractText(loadDocument(bytes), 0, { optionalContent });
    const [defaults, printed] = [page('default'), page('print')];
    expect([flags(defaults), flags(printed)]).toStrictEqual([
      [
        [true, undefined, false, 'none'],
        [false, 'optional-content', false, 'none'],
        [true, undefined, false, 'none'],
        [false, 'optional-content', false, 'none'],
        [true, undefined, false, 'none'],
      ],
      [
        [false, 'optional-content', false, 'none'],
        [false, 'optional-content', false, 'none'],
        [false, 'optional-content', false, 'none'],
        [true, undefined, false, 'none'],
        [true, undefined, false, 'none'],
      ],
    ]);
    // Print mode notes the group a renderer printing could leave off and the group the usage application dictionary turns off, but not the groups whose state every reading that applies PrintState shares.
    expect([groupNotes(defaults.warnings), groupNotes(printed.warnings)]).toStrictEqual([
      [
        'optional-content 140 0 R printing could change',
        'optional-content 142 0 R printing could change',
        'optional-content 130 0 R printing could change',
        'optional-content 133 0 R printing could change',
      ],
      ['optional-content 140 0 R printing could change', 'optional-content 130 0 R printing could change', 'optional-content 133 0 R printing could change'],
    ]);
  });
});

// 10^`exponent` written in full, which Table 58 reads as a number.
const power = (exponent: number): string => `1${'0'.repeat(exponent)}.0`;
// A page that sets ca to 10^154 and draws form 130, a transparency group, which sets ca to 10^`fill` and CA to 10^`stroke` and shows A: each alpha the glyph is seen at is its constant times the group's ca (ISO 32000-1:2008, 11.6.4.4).
const alphaGroupText = (fill: number, stroke: number): PageText =>
  extract({ content: '/O gs /A Do', resources: '/ExtGState<</O 131 0 R>>/XObject<</A 130 0 R>>' }, [
    {
      number: 130,
      body: streamBody(
        `/Type/XObject/Subtype/Form/BBox[0 0 600 800]/Group<</S/Transparency>>/Resources<<${FONT_RESOURCES}/ExtGState<</I 132 0 R>>>>`,
        '/I gs BT /F1 10 Tf (A) Tj ET',
      ),
    },
    { number: 131, body: `<</Type/ExtGState/ca ${power(154)}>>` },
    { number: 132, body: `<</Type/ExtGState/ca ${power(fill)}/CA ${power(stroke)}>>` },
  ]);

describe('alpha constants whose product is not finite', () => {
  it('reports each alpha below the largest double, and reports the glyph without an alpha that passes it', () => {
    expect(
      [alphaGroupText(154, 154), alphaGroupText(155, 154), alphaGroupText(154, 155)].map(text => [
        text.glyphs.map(glyph => [glyph.fillAlpha, glyph.strokeAlpha, glyph.visible]),
        text.complete,
        text.warnings.map(warning => warning.code),
      ]),
    ).toStrictEqual([
      [[[1e308, 1e308, true]], true, []],
      [[[undefined, 1e308, true]], false, ['bad-operands']],
      [[[1e308, undefined, true]], false, ['bad-operands']],
    ]);
  });
});

// `cm` operands below 2^31 whose product passes the largest double: 2 × 10^9 to the 33rd power is about 8.6 × 10^306, to the 34th it is infinite, and later products make NaN from 0 × infinity.
const overflowing = (count: number): string => '2000000000 0 0 2000000000 0 0 cm '.repeat(count);
const overflowingText = (count: number): PageText => extract({ content: `${overflowing(count)}BT /F1 1 Tf (A) Tj ET`, resources: FONT_RESOURCES });
const geometryOf = ({
  origin,
  advance,
  quad,
  fontSize,
  visible,
  clip,
}: PageGlyph): Pick<PageGlyph, 'origin' | 'advance' | 'quad' | 'fontSize' | 'visible' | 'clip'> => ({
  origin,
  advance,
  quad,
  fontSize,
  visible,
  clip,
});

describe('transformation matrices that are not finite', () => {
  it('leaves out a glyph under a NaN matrix, with a warning', () => {
    const text = overflowingText(40);
    expect([text.glyphs, text.complete, text.warnings.map(warning => warning.code)]).toStrictEqual([[], false, ['bad-operands']]);
  });

  it('reports the glyph at the largest finite matrix the fixture reaches, and leaves it out at an infinite one', () => {
    const finite = overflowingText(33);
    const infinite = overflowingText(34);
    // A is 600 thousandths wide; the descriptor gives descent −200 and ascent 800.
    const scale = 8.589934592000001e306;
    expect([
      [finite.glyphs.map(geometryOf), finite.complete, finite.warnings],
      [infinite.glyphs, infinite.complete, infinite.warnings.map(warning => warning.code)],
    ]).toStrictEqual([
      [
        [
          {
            origin: [0, 0],
            advance: [5.153960755200001e306, 0],
            quad: [
              0, -1.7179869184000003e306, 5.153960755200001e306, -1.7179869184000003e306, 5.153960755200001e306, 6.871947673600001e306, 0,
              6.871947673600001e306,
            ],
            fontSize: scale,
            visible: true,
            clip: 'inside',
          },
        ],
        true,
        [],
      ],
      [[], false, ['bad-operands']],
    ]);
  });

  it('reports a glyph in a tiling cell painted under the largest finite matrix the fixture reaches, and leaves it out under an infinite one', () => {
    // ISO 32000-1:2008, 8.7.3.1: the glyph runs at the pattern matrix, which is finite here, but is replicated over an area the paint's matrix gives no position.
    const pattern: TestObject = {
      number: 127,
      body: streamBody(
        `/PatternType 1/PaintType 1/TilingType 1/BBox[0 0 10 10]/XStep 10/YStep 10/Resources<<${FONT_RESOURCES}>>`,
        'BT /F1 50 Tf 0 0 Td (A) Tj ET',
      ),
    };
    const inCell = (count: number): ReadonlyArray<unknown> => {
      const text = extract({ content: `q ${overflowing(count)}/Pattern cs /C scn 0 0 10 10 re f Q`, resources: `${FONT_RESOURCES}/Pattern<</C 127 0 R>>` }, [
        pattern,
      ]);
      return [text.glyphs.map(glyph => [glyph.source.kind, glyph.origin]), text.complete, text.warnings.map(warning => warning.code)];
    };
    expect([inCell(33), inCell(34)]).toStrictEqual([
      [[['pattern', [0, 0]]], true, []],
      [[], false, ['bad-operands']],
    ]);
  });

  it('keeps the visibility each Type 3 glyph procedure gives to the glyph it draws when an earlier glyph of the string is left out', () => {
    // Glyph a's procedure paints opaquely and glyph b's paints at alpha 0, which only the procedure's run can show. At font size 1 under the largest finite matrix, a at x = 30 lies past the largest double, and the character spacing of −19 brings b, in the same string, back to x = 12.
    const font: TestObject = {
      number: 120,
      body: '<</Type/Font/Subtype/Type3/FontBBox[0 0 1000 1000]/FontMatrix[0.001 0 0 0.001 0 0]/CharProcs<</a 121 0 R/b 122 0 R>>/Encoding<</Differences[97/a/b]>>/FirstChar 97/LastChar 98/Widths[1000 1000]/Resources<</ExtGState<</Z<</ca 0>>>>>>>>',
    };
    const objects = [
      font,
      { number: 121, body: streamBody('', '1000 0 d0 0 0 1000 1000 re f') },
      { number: 122, body: streamBody('', '1000 0 d0 /Z gs 0 0 1000 1000 re f') },
    ];
    const text = extract({ content: `${overflowing(33)}BT /T3 1 Tf -19 Tc 30 0 Td (ab) Tj ET`, resources: '/Font<</T3 120 0 R>>' }, objects);
    expect([
      text.glyphs.map(glyph => [glyph.code, glyph.origin, glyph.visible, glyph.invisibleBecause]),
      text.complete,
      text.warnings.map(warning => warning.code),
    ]).toStrictEqual([[[latin1Bytes('b'), [1.0307921510400001e308, 0], false, 'alpha']], false, ['bad-operands']]);
  });

  describe('properties', () => {
    // Operands up to the largest magnitude the interpreter accepts, and ones that keep a product small, in chains long enough to overflow.
    const operand = fc.oneof(fc.integer({ min: -2_147_483_647, max: 2_147_483_647 }), fc.constantFrom(0, 1, -1, 2_147_483_647, -2_147_483_647));
    const matrix = fc.tuple(operand, operand, operand, operand, operand, operand);
    const numbersIn = (value: unknown): Array<number> =>
      typeof value === 'number' ? [value] : typeof value === 'object' && value !== null ? Object.values(value).flatMap(numbersIn) : [];

    it('reports the glyph exactly when the call is complete, and no number that is not finite', async () => {
      await fc.assert(
        fc.property(fc.array(matrix, { maxLength: 48, size: 'max' }), chain => {
          const content = `${chain.map(operands => `${operands.join(' ')} cm`).join(' ')} BT /F1 12 Tf (A) Tj ET`;
          const text = extract({ content, resources: FONT_RESOURCES });
          const warned = text.warnings.some(warning => warning.code === 'bad-operands');
          expect([text.glyphs.length, text.complete, numbersIn(text.glyphs).every(value => Number.isFinite(value))]).toStrictEqual([
            warned ? 0 : 1,
            !warned,
            true,
          ]);
        }),
      );
    });
  });
});

describe('properties', () => {
  // F1's codes 32, 65 and 66 are 250, 600 and 500 thousandths wide; Tc and Tw in quarters and Tz in whole percentages, so that positions stay exact enough to compare.
  const line = fc.record({
    codes: fc.array(fc.constantFrom(' ', 'A', 'B'), { minLength: 2, maxLength: 12 }).map(characters => characters.join('')),
    size: fc.integer({ min: 1, max: 40 }),
    charSpacing: fc.integer({ min: -20, max: 20 }).map(value => value / 4),
    wordSpacing: fc.integer({ min: -20, max: 20 }).map(value => value / 4),
    scaling: fc.integer({ min: 1, max: 300 }),
  });

  it('places each glyph of an unrotated line at the previous origin plus its advance', async () => {
    // 9.4.4: after each glyph the text matrix moves by tx = ((w0 − Tj/1000) × Tfs + Tc + Tw) × Th, which `advance` reports.
    await fc.assert(
      fc.property(line, ({ codes, size, charSpacing, wordSpacing, scaling }) => {
        const shown = glyphs(`BT /F1 ${String(size)} Tf ${String(charSpacing)} Tc ${String(wordSpacing)} Tw ${String(scaling)} Tz 100 200 Td (${codes}) Tj ET`);
        const next = shown.slice(0, -1).map(glyph => round([glyph.origin[0] + glyph.advance[0], glyph.origin[1] + glyph.advance[1]]));
        expect(next).toStrictEqual(shown.slice(1).map(glyph => round(glyph.origin)));
      }),
    );
  });
});

// A Type 0 font with a CIDFontType2 descendant whose descriptor embeds stream `stream` as FontFile2, with ToUnicode 9.
const editedFont = (stream: number): string =>
  `<</Type/Font/Subtype/Type0/BaseFont/Test/Encoding/Identity-H/ToUnicode 9 0 R/DescendantFonts[<</Type/Font/Subtype/CIDFontType2/BaseFont/Test/DW 500/FontDescriptor<</Flags 4/Ascent 700/Descent -200/FontFile2 ${String(stream)} 0 R>>>>]>>`;
// A program whose cmap maps A to glyph `aGlyph` and B to glyph `bGlyph`.
const editedProgram = (bGlyph: number, aGlyph = 1): string =>
  streamBody(
    '',
    latin1Text(
      syntheticTrueType({
        name: 'Boxes',
        glyphs: [{ advance: 500 }, { advance: 500, box: [0, 0, 450, 700] }, { advance: 500, box: [0, 0, 480, 400] }],
        characters: [
          [0x41, aGlyph],
          [0x42, bGlyph],
        ],
      }),
    ),
  );
// Font 10, whose program, 13, maps B to glyph 1; fonts 11 and 15 ask the CMap provider for Custom-H and Other-H; fonts 20 to 22 drop every other font; object 30 is read by no font.
const EDITED_OBJECTS: ReadonlyArray<TestObject> = [
  { number: 9, body: streamBody('', '1 begincodespacerange <0000> <FFFF> endcodespacerange 2 beginbfchar <0001> <0041> <0002> <0042> endbfchar') },
  { number: 10, body: editedFont(13) },
  { number: 11, body: '<</Type/Font/Subtype/Type0/BaseFont/Change/Encoding/Custom-H>>' },
  { number: 12, body: editedFont(14) },
  { number: 13, body: editedProgram(1) },
  { number: 14, body: editedProgram(2) },
  { number: 15, body: '<</Type/Font/Subtype/Type0/BaseFont/Change/Encoding/Other-H>>' },
  ...[20, 21, 22].map(number => ({ number, body: `<</Type/Font/Subtype/Type1/BaseFont/Helvetica/Pad[${'0 '.repeat(90_000)}]>>` })),
  { number: 30, body: '1' },
];
// Sets font 10 to font 12, which embeds program 14.
const replaceFont = (document: LoadedDocument): void => {
  document.set(pdfReference(10, 0), document.get(pdfReference(12, 0)));
};

// The fonts, the glyphs as font, glyph index and text, and how matchText judges `intended`, for `content` on a page whose CMap provider edits the document as `edits` says for the CMap it is asked for.
const extracted = (content: string, edits: Readonly<Record<string, (document: LoadedDocument) => void>>, intended = 'AB', objects = EDITED_OBJECTS) => {
  const document = loadDocument(
    textPdfBytes({
      pages: [{ resources: '/Font<</A 10 0 R/M 11 0 R/N 15 0 R/P 20 0 R/U 21 0 R/V 22 0 R>>', content, mediaBox: '0 0 60 30' }],
      objects,
    }),
  );
  const text = extractText(document, 0, {
    cmapProvider: {
      cmap: name => {
        edits[name]?.(document);
        return undefined;
      },
    },
  });
  const { status, differences } = matchText(text, intended);
  return [text.fonts, text.glyphs.map(glyph => [glyph.font, glyph.gid, glyph.text]), status, differences];
};

describe('fonts whose objects an edit changed during the call', () => {
  const withheld = [{ key: '10.0', cmap: undefined, cmapMissing: false, simpleTrueType: false }];

  it('lists a font shown before and after an edit of its own object without its program, so that matchText judges its glyphs by text', () => {
    const content = 'BT /A 10 Tf 1 0 0 1 10 10 Tm <0001> Tj /M 10 Tf /P 10 Tf /U 10 Tf /V 10 Tf /A 10 Tf <0002> Tj ET';
    const unedited = extracted(content, {});
    expect([extracted(content, { 'Custom-H': replaceFont }), unedited.slice(2)]).toStrictEqual([
      [
        withheld,
        [
          ['10.0', 1, 'A'],
          ['10.0', 2, 'B'],
        ],
        'match',
        [],
      ],
      ['mismatch', [{ kind: 'glyph-disagrees', text: 'B', expectedGid: 1, drawnGid: 2, glyphs: [1] }]],
    ]);
  });

  it('lists a font without its program when its program is edited in place after the font was read again with the identity of its dropped model', () => {
    const content = 'BT /A 10 Tf 1 0 0 1 10 10 Tm <0001> Tj /M 10 Tf /P 10 Tf /U 10 Tf /V 10 Tf /A 10 Tf <0001> Tj /N 10 Tf /A 10 Tf <0002> Tj ET';
    expect(
      extracted(
        content,
        {
          'Custom-H': document => {
            document.set(pdfReference(30, 0), { kind: 'integer', value: 2 });
          },
          'Other-H': document => {
            document.set(pdfReference(13, 0), document.get(pdfReference(14, 0)));
          },
        },
        'AAB',
      ),
    ).toStrictEqual([
      withheld,
      [
        ['10.0', 1, 'A'],
        ['10.0', 1, 'A'],
        ['10.0', 2, 'B'],
      ],
      'match',
      [],
    ]);
  });
});

describe('fonts loaded and shown in different orders', () => {
  const withoutProgram = [{ key: '10.0', cmap: undefined, cmapMissing: false, simpleTrueType: false }];

  const remapped = EDITED_OBJECTS.map(object => (object.number === 14 ? { ...object, body: editedProgram(2, 2) } : object));

  it.each([
    [
      '<0001> Tj q /M 10 Tf /A 10 Tf <0002> Tj Q',
      [
        ['10.0', 1, 'A'],
        ['10.0', 2, 'B'],
      ],
      'AB',
    ],
    [
      'q /M 10 Tf /A 10 Tf <0002> Tj Q <0001> Tj',
      [
        ['10.0', 2, 'B'],
        ['10.0', 1, 'A'],
      ],
      'BA',
    ],
  ])('withholds program evidence whichever load shows first (%s)', (shows, glyphs, intended) => {
    expect(extracted(`BT /A 10 Tf 1 0 0 1 10 10 Tm ${shows} ET`, { 'Custom-H': replaceFont }, intended, remapped)).toStrictEqual([
      withoutProgram,
      glyphs,
      'match',
      [],
    ]);
  });

  it('sees an edit between loads even when another edit supersedes it before either show', () => {
    const content = 'BT /A 10 Tf 1 0 0 1 10 10 Tm q /M 10 Tf /A 10 Tf q /N 10 Tf Q <0002> Tj Q <0001> Tj ET';
    expect(
      extracted(
        content,
        {
          'Custom-H': replaceFont,
          'Other-H': document => {
            document.set(pdfReference(10, 0), document.get(pdfReference(12, 0)));
          },
        },
        'BA',
      ),
    ).toStrictEqual([
      withoutProgram,
      [
        ['10.0', 2, 'B'],
        ['10.0', 1, 'A'],
      ],
      'match',
      [],
    ]);
  });

  it('extends the revision check when a still earlier load is shown', () => {
    const content = 'BT /A 10 Tf 1 0 0 1 10 10 Tm q /M 10 Tf /A 10 Tf q /P 10 Tf /U 10 Tf /V 10 Tf /N 10 Tf /A 10 Tf <0002> Tj Q <0002> Tj Q <0002> Tj ET';
    expect(extracted(content, { 'Custom-H': setFontAgain, 'Other-H': setOther }, 'BBB')).toStrictEqual([
      withoutProgram,
      [
        ['10.0', 2, 'B'],
        ['10.0', 2, 'B'],
        ['10.0', 2, 'B'],
      ],
      'match',
      [],
    ]);
  });

  it('keeps program evidence when the font was edited after both loads', () => {
    const content = 'BT /A 10 Tf 1 0 0 1 10 10 Tm <0002> Tj q /P 10 Tf /U 10 Tf /V 10 Tf /M 10 Tf /A 10 Tf q /N 10 Tf Q <0002> Tj Q ET';
    const [, glyphs, status, differences] = extracted(
      content,
      {
        'Custom-H': document => {
          document.set(pdfReference(30, 0), { kind: 'integer', value: 2 });
        },
        'Other-H': replaceFont,
      },
      'BB',
    );
    expect([glyphs, status, differences]).toStrictEqual([
      [
        ['10.0', 2, 'B'],
        ['10.0', 2, 'B'],
      ],
      'mismatch',
      [
        { kind: 'glyph-disagrees', text: 'B', expectedGid: 1, drawnGid: 2, glyphs: [0] },
        { kind: 'glyph-disagrees', text: 'B', expectedGid: 1, drawnGid: 2, glyphs: [1] },
      ],
    ]);
  });
});

// A simple TrueType font with no program.
const TRUE_TYPE_FONT = '<</Type/Font/Subtype/TrueType/BaseFont/Boxes/Encoding/WinAnsiEncoding/FirstChar 65/LastChar 66/Widths[500 500]>>';

// The fonts listed for a page that shows A in simple TrueType font 10, selects font 11, for which the CMap provider is asked, and shows B in font 10 again; the provider sets font 10 to itself when `edits` is set.
const listedTrueType = (edits: boolean) => {
  const document = loadDocument(
    textPdfBytes({
      pages: [{ resources: '/Font<</A 10 0 R/M 11 0 R>>', content: 'BT /A 10 Tf 1 0 0 1 10 10 Tm (A) Tj /M 10 Tf /A 10 Tf (B) Tj ET', mediaBox: '0 0 60 30' }],
      objects: [
        { number: 10, body: '<</Type/Font/Subtype/TrueType/BaseFont/Boxes/Encoding/WinAnsiEncoding/FirstChar 65/LastChar 66/Widths[500 500]>>' },
        { number: 11, body: '<</Type/Font/Subtype/Type0/BaseFont/Change/Encoding/Custom-H>>' },
      ],
    }),
  );
  return extractText(document, 0, {
    cmapProvider: {
      cmap: () => {
        if (edits) {
          document.set(pdfReference(10, 0), document.get(pdfReference(10, 0)));
        }
        return undefined;
      },
    },
  }).fonts.filter(font => font.key === '10.0');
};

describe('simple TrueType fonts whose objects an edit changed during the call', () => {
  it('lists a simple TrueType font shown again after its font cache forgot its record, with no edit, as a simple TrueType font', () => {
    // Font 10 is shown, then 14,000 direct empty fonts are selected, which drop font 10 and make the cache forget its record, the oldest, and then font 10 is shown again.
    const names = Array.from({ length: 14_000 }, (_, index) => index.toString(36).padStart(4, '0'));
    const document = loadDocument(
      textPdfBytes({
        pages: [
          {
            resources: `/Font<</A 10 0 R${names.map(name => `/${name}<<>>`).join('')}>>`,
            content: `BT /A 10 Tf 1 0 0 1 10 10 Tm (A) Tj ${names.map(name => `/${name} 1 Tf`).join(' ')} /A 10 Tf (B) Tj ET`,
            mediaBox: '0 0 60 30',
          },
        ],
        objects: [{ number: 10, body: TRUE_TYPE_FONT }],
      }),
    );
    expect(extractText(document, 0).fonts.filter(font => font.key === '10.0')).toStrictEqual([
      { key: '10.0', cmap: undefined, cmapMissing: false, simpleTrueType: true },
    ]);
  });

  it('lists a simple TrueType font shown before and after an edit of its own object as not a simple TrueType font', () => {
    expect([listedTrueType(false), listedTrueType(true)]).toStrictEqual([
      [{ key: '10.0', cmap: undefined, cmapMissing: false, simpleTrueType: true }],
      [{ key: '10.0', cmap: undefined, cmapMissing: false, simpleTrueType: false }],
    ]);
  });
});

// `count` names of direct empty fonts.
const fontNames = (count: number): Array<string> => Array.from({ length: count }, (_, index) => index.toString(36).padStart(4, '0'));

// How matchText judges `intended` on a page that shows `firstShown` in font A, font 10 or the value `font`, whose program maps B to glyph 1 where the glyph <0002> draws is 2, then selects font 11, whose CMap provider edits the document as `edit` says, then `between` direct fonts, then selects font A again and shows `last`.
const judgedAfterEditFrom = (
  firstShown: string,
  edit: (document: LoadedDocument) => void,
  between: string,
  last: string,
  intended: string,
  font = '10 0 R',
): [string, number] => {
  const names = between === '' ? [] : fontNames(Number(between));
  const document = loadDocument(
    textPdfBytes({
      pages: [
        {
          resources: `/Font<</A ${font}/M 11 0 R${names.map(name => `/${name}<<>>`).join('')}>>`,
          content: `BT /A 10 Tf 1 0 0 1 10 10 Tm ${firstShown} Tj /M 10 Tf ${names.map(name => `/${name} 1 Tf`).join(' ')} /A 10 Tf ${last} Tj ET`,
          mediaBox: '0 0 60 30',
        },
      ],
      objects: EDITED_OBJECTS,
    }),
  );
  const text = extractText(document, 0, { cmapProvider: { cmap: name => (name === 'Custom-H' ? (edit(document), undefined) : undefined) } });
  const judged = matchText(text, intended);
  return [judged.status, judged.differences.filter(difference => difference.kind === 'glyph-disagrees').length];
};

// Sets font 10 to itself.
const setFontAgain = (document: LoadedDocument): void => {
  document.set(pdfReference(10, 0), document.get(pdfReference(10, 0)));
};

// Sets object 30, which no font reads.
const setOther = (document: LoadedDocument): void => {
  document.set(pdfReference(30, 0), { kind: 'integer', value: 2 });
};

// Sets program 13, font 10's, to program 14.
const setProgram = (document: LoadedDocument): void => {
  document.set(pdfReference(13, 0), document.get(pdfReference(14, 0)));
};

// Deletes program 13.
const deleteProgram = (document: LoadedDocument): void => {
  document.delete(pdfReference(13, 0));
};

// A form that shows <0002> in its font F, written directly in its resources, which embeds program `program` and with `pad` also holds an array of that many zeros.
const directForm = (program: number, pad?: number): string =>
  streamBody(
    `/Type/XObject/Subtype/Form/BBox[0 0 60 30]/Resources<</Font<</F${pad === undefined ? editedFont(program) : editedFont(program).replace(/>>$/u, `/Pad[${'0 '.repeat(pad)}]>>`)}>>>>`,
    'BT /F 10 Tf 1 0 0 1 10 10 Tm <0002> Tj ET',
  );

// How matchText judges BB on a page that draws form 50, `form`, selects font 11, whose CMap provider sets form 50 to form 51, `replacement`, then 4,000 direct fonts, which drop the form's font, and draws form 50 again.
const judgedFormAfterEdit = (form: string, replacement: string): [string, number] => {
  const names = fontNames(4000);
  const document = loadDocument(
    textPdfBytes({
      pages: [
        {
          resources: `/XObject<</Fm 50 0 R>>/Font<</M 11 0 R${names.map(name => `/${name}<<>>`).join('')}>>`,
          content: `/Fm Do BT /M 10 Tf ${names.map(name => `/${name} 1 Tf`).join(' ')} ET 1 0 0 1 20 0 cm /Fm Do`,
          mediaBox: '0 0 60 30',
        },
      ],
      objects: [...EDITED_OBJECTS, { number: 50, body: form }, { number: 51, body: replacement }],
    }),
  );
  const cmapProvider = {
    cmap: (name: string): undefined => {
      if (name === 'Custom-H') {
        document.set(pdfReference(50, 0), document.get(pdfReference(51, 0)));
      }
      return undefined;
    },
  };
  const judged = matchText(extractText(document, 0, { cmapProvider }), 'BB');
  return [judged.status, judged.differences.filter(difference => difference.kind === 'glyph-disagrees').length];
};

// A form that shows <0002> in its font F, written directly in its resources, whose descendant, written in it, embeds program 13 and gives CID 2 a width of `width`, and CIDs 3 on `more` widths of 500, in a W written in it, which a font model keeps a copy of without W.
const copiedForm = (width: number, more: number): string =>
  streamBody(
    `/Type/XObject/Subtype/Form/BBox[0 0 60 30]/Resources<</Font<</F${editedFont(13).replace('/DW 500', `/DW 500/W[1[500]2[${String(width)}]3[${'500 '.repeat(more)}]]`)}>>>>`,
    'BT /F 10 Tf 1 0 0 1 10 10 Tm <0002> Tj ET',
  );

// The fonts a page lists that draws form 50, a copiedForm with `more` widths, selects font 11, whose CMap provider makes `edit`, then 4,000 direct fonts, which drop the form's font, and draws form 50 again; each with whether it keeps its program's cmap. Form 51 is a copiedForm with as many widths whose W gives CID 2 a width of `replacementWidth`.
const listedCopiedAfterEdit = (edit: 'other' | 'replace', replacementWidth = 700, more = 0): ReadonlyArray<unknown> => {
  const names = fontNames(4000);
  const document = loadDocument(
    textPdfBytes({
      pages: [
        {
          resources: `/XObject<</Fm 50 0 R>>/Font<</M 11 0 R${names.map(name => `/${name}<<>>`).join('')}>>`,
          content: `/Fm Do BT /M 10 Tf ${names.map(name => `/${name} 1 Tf`).join(' ')} ET 1 0 0 1 20 0 cm /Fm Do`,
          mediaBox: '0 0 60 30',
        },
      ],
      objects: [...EDITED_OBJECTS, { number: 50, body: copiedForm(700, more) }, { number: 51, body: copiedForm(replacementWidth, more) }],
    }),
  );
  const cmapProvider = {
    cmap: (name: string): undefined => {
      if (name === 'Custom-H') {
        if (edit === 'other') {
          setOther(document);
        } else {
          document.set(pdfReference(50, 0), document.get(pdfReference(51, 0)));
        }
      }
      return undefined;
    },
  };
  const text = extractText(document, 0, { cmapProvider });
  return text.fonts.map(({ cmap, ...font }) => ({ ...font, cmap: cmap === undefined ? undefined : 'kept' }));
};

// How matchText judges `intended` on a page that runs `shows` in turn, each `drop` selecting 4,000 direct fonts, which drop font A, font 10, and keep its record, and `forget` selecting 11,000 others, which make the cache forget records, with font A selected again after each 1,000 so that the cache keeps it, and whether font 10 is listed with its program's cmap. Font M asks the CMap provider for Custom-H, which makes `edit` when it is made `during` the call; made `before`, `edit` is made before the call and the provider edits nothing.
const judgedAcrossDrops = (
  shows: ReadonlyArray<string>,
  intended: string,
  edit: (document: LoadedDocument) => void,
  when: 'during' | 'before',
): [string, number, boolean] => {
  const names = fontNames(4000);
  const forgotten = shows.includes('forget') ? fontNames(11_000).map(name => `f${name}`) : [];
  const drop = names.map(name => `/${name} 1 Tf`).join(' ');
  const forget = forgotten.map((name, index) => `/${name} 1 Tf${index % 1000 === 999 ? ' /A 10 Tf' : ''}`).join(' ');
  const document = loadDocument(
    textPdfBytes({
      pages: [
        {
          resources: `/Font<</A 10 0 R/M 11 0 R${[...names, ...forgotten].map(name => `/${name}<<>>`).join('')}>>`,
          content: `BT 1 0 0 1 10 10 Tm ${shows.map(show => (show === 'drop' ? drop : show === 'forget' ? forget : show)).join(' ')} ET`,
          mediaBox: '0 0 60 30',
        },
      ],
      objects: EDITED_OBJECTS,
    }),
  );
  if (when === 'before') {
    edit(document);
  }
  const text = extractText(document, 0, {
    cmapProvider: { cmap: name => (name === 'Custom-H' && when === 'during' ? (edit(document), undefined) : undefined) },
  });
  const judged = matchText(text, intended);
  return [
    judged.status,
    judged.differences.filter(difference => difference.kind === 'glyph-disagrees').length,
    text.fonts.some(({ key, cmap }) => key === '10.0' && cmap !== undefined),
  ];
};

// Font 10 is shown, the edit is made, and font 10 is selected with no glyph between two drops before it is shown again.
const SELECTED_BETWEEN_DROPS = ['/A 10 Tf <0002> Tj', '/M 10 Tf', 'drop', '/A 10 Tf', 'drop', '/A 10 Tf <0002> Tj'];

// How matchText judges BB on a page that draws form 50, a directForm of program 13 with a Pad of 5,000 zeros, which takes a comparison of its font dictionary past MAX_COMPARED_FONT_STEPS, selects font 11, whose CMap provider sets object 30, which no font reads, and with `nested` also extracts the page's text once, then 4,000 direct fonts, which drop the form's font, and draws form 50 again; and whether the form's font is listed with its program's cmap.
const judgedWithNestedCall = (nested: boolean): [string, number, boolean] => {
  const names = fontNames(4000);
  const document = loadDocument(
    textPdfBytes({
      pages: [
        {
          resources: `/XObject<</Fm 50 0 R>>/Font<</M 11 0 R${names.map(name => `/${name}<<>>`).join('')}>>`,
          content: `/Fm Do BT /M 10 Tf ${names.map(name => `/${name} 1 Tf`).join(' ')} ET 1 0 0 1 20 0 cm /Fm Do`,
          mediaBox: '0 0 60 30',
        },
      ],
      objects: [...EDITED_OBJECTS, { number: 50, body: directForm(13, 5000) }],
    }),
  );
  let calls = nested ? 1 : 0;
  const cmapProvider = {
    cmap: (name: string): undefined => {
      if (name === 'Custom-H') {
        setOther(document);
        if (calls > 0) {
          calls--;
          extractText(document, 0);
        }
      }
      return undefined;
    },
  };
  const text = extractText(document, 0, { cmapProvider });
  const judged = matchText(text, 'BB');
  return [
    judged.status,
    judged.differences.filter(difference => difference.kind === 'glyph-disagrees').length,
    text.fonts.some(({ key, cmap }) => key === 'direct:50.0:46' && cmap !== undefined),
  ];
};

// How matchText judges after a first show of <0002> (see judgedAfterEditFrom).
const judgedAfterEdit = (edit: (document: LoadedDocument) => void, between: string, last: string, intended: string): [string, number] =>
  judgedAfterEditFrom('<0002>', edit, between, last, intended);

describe('the program evidence of a font shown again', () => {
  it('keeps the evidence of a font whose glyphs came before an edit of its object when the font shows no glyph after it', () => {
    expect([judgedAfterEdit(setFontAgain, '', '<>', 'B'), judgedAfterEdit(setFontAgain, '', '<0002>', 'BB')]).toStrictEqual([
      ['mismatch', 1],
      ['match', 0],
    ]);
  });

  it('takes the evidence of a font first shown with no glyph from its first show that gives one', () => {
    expect(judgedAfterEditFrom('<>', setFontAgain, '', '<0002>', 'B')).toStrictEqual(['mismatch', 1]);
  });

  it('keeps the evidence of a font read again after the font cache dropped it or forgot its record when the edit made in the call changed no object the font was read from', () => {
    // 4,000 fonts between drop font 10 and keep its record; 16,000 make the cache forget it.
    expect([judgedAfterEdit(setOther, '4000', '<0002>', 'BB'), judgedAfterEdit(setOther, '16000', '<0002>', 'BB')]).toStrictEqual([
      ['mismatch', 2],
      ['mismatch', 2],
    ]);
  });

  it('keeps the evidence of a font selected by reference, read again after the font cache dropped it, without comparing its dictionary, even one whose comparison would pass MAX_COMPARED_FONT_STEPS', () => {
    // Font 10 also holds a Pad of 4,000 zeros, which takes a comparison of its dictionary past the bound; the document keeps no parsed object, so each load of the font parses its dictionary again, and 4,000 fonts between drop it.
    const names = fontNames(4000);
    const document = loadDocument(
      textPdfBytes({
        pages: [
          {
            resources: `/Font<</A 10 0 R/M 11 0 R${names.map(name => `/${name}<<>>`).join('')}>>`,
            content: `BT /A 10 Tf 1 0 0 1 10 10 Tm <0002> Tj /M 10 Tf ${names.map(name => `/${name} 1 Tf`).join(' ')} /A 10 Tf <0002> Tj ET`,
            mediaBox: '0 0 60 30',
          },
        ],
        objects: EDITED_OBJECTS.map(object =>
          object.number === 10 ? { ...object, body: editedFont(13).replace(/>>$/u, `/Pad[${'0 '.repeat(4000)}]>>`) } : object,
        ),
      }),
      { parsedObjectCacheBytes: 0 },
    );
    const text = extractText(document, 0, { cmapProvider: { cmap: name => (name === 'Custom-H' ? (setOther(document), undefined) : undefined) } });
    const { status, differences } = matchText(text, 'BB');
    expect([
      text.fonts.filter(({ key }) => key === '10.0').map(({ cmap }) => cmap !== undefined),
      status,
      differences.filter(({ kind }) => kind === 'glyph-disagrees').length,
    ]).toStrictEqual([[true], 'mismatch', 2]);
  });

  it('withholds the evidence of a font read again after the font cache dropped it or forgot its record when the edit made in the call changed its program', () => {
    expect([judgedAfterEdit(setProgram, '4000', '<0002>', 'BB'), judgedAfterEdit(setProgram, '16000', '<0002>', 'BB')]).toStrictEqual([
      ['match', 0],
      ['match', 0],
    ]);
  });

  it.each([
    ['selected with no glyph between two drops', SELECTED_BETWEEN_DROPS, 'BB', ['mismatch', 2, true]],
    ['shown between two drops', ['/A 10 Tf <0002> Tj', '/M 10 Tf', 'drop', '/A 10 Tf <0002> Tj', 'drop', '/A 10 Tf <0002> Tj'], 'BBB', ['mismatch', 3, true]],
    [
      'first shown once read again with the identity of its dropped model',
      ['/A 10 Tf', 'drop', '/A 10 Tf <0002> Tj', '/M 10 Tf', 'drop', '/A 10 Tf <0002> Tj'],
      'BB',
      ['mismatch', 2, true],
    ],
    [
      'first shown once read again with the identity of its dropped model, which the cache kept while it forgot records',
      ['/A 10 Tf', 'forget', 'drop', '/A 10 Tf <0002> Tj', '/M 10 Tf', 'drop', '/A 10 Tf <0002> Tj'],
      'BB',
      ['mismatch', 2, true],
    ],
  ])(
    'keeps the evidence of a font read again twice after the font cache dropped it, as when the edit is made before the call, when the edit made in the call changed no object the font was read from (%s)',
    (_, shows, intended, judged) => {
      expect([judgedAcrossDrops(shows, intended, setOther, 'during'), judgedAcrossDrops(shows, intended, setOther, 'before')]).toStrictEqual([judged, judged]);
    },
  );

  it('withholds the evidence of a font read again twice after the font cache dropped it when the edit made in the call changed its program', () => {
    // Made before the call, the edit gives every load program 14, which maps B to the glyph drawn.
    expect([
      judgedAcrossDrops(SELECTED_BETWEEN_DROPS, 'BB', setProgram, 'during'),
      judgedAcrossDrops(SELECTED_BETWEEN_DROPS, 'BB', setProgram, 'before'),
    ]).toStrictEqual([
      ['match', 0, false],
      ['match', 0, true],
    ]);
  });

  it('keeps the evidence of a direct font whose dictionary takes past MAX_COMPARED_FONT_STEPS to compare, shown again from the dictionary it was read from, when a call made from the CMap provider extracts the same page', () => {
    expect([judgedWithNestedCall(false), judgedWithNestedCall(true)]).toStrictEqual([
      ['mismatch', 2, true],
      ['mismatch', 2, true],
    ]);
  });

  it('withholds the evidence of a font written directly in a form whose edit gave the font another value', () => {
    // Form 50 shows <0002> in its direct font F, which embeds program 13; the CMap provider sets form 50 to form 51, whose F embeds program 14, before form 50 is drawn again.
    const document = loadDocument(
      textPdfBytes({
        pages: [{ resources: '/XObject<</Fm 50 0 R>>/Font<</M 11 0 R>>', content: '/Fm Do BT /M 10 Tf ET 1 0 0 1 20 0 cm /Fm Do', mediaBox: '0 0 60 30' }],
        objects: [...EDITED_OBJECTS, { number: 50, body: directForm(13) }, { number: 51, body: directForm(14) }],
      }),
    );
    const cmapProvider = {
      cmap: (name: string): undefined => {
        if (name === 'Custom-H') {
          document.set(pdfReference(50, 0), document.get(pdfReference(51, 0)));
        }
        return undefined;
      },
    };
    const judged = matchText(extractText(document, 0, { cmapProvider }), 'BB');
    expect([judged.status, judged.differences]).toStrictEqual(['match', []]);
  });

  it("keeps the evidence of a font written directly in a page's resources, read again after the font cache dropped it, when the edit made in the call changed no object the font was read from", () => {
    // Font A is font 10's dictionary written directly in the page's resources; 4,000 fonts between drop it.
    expect([
      judgedAfterEditFrom('<0002>', setOther, '4000', '<0002>', 'BB', editedFont(13)),
      judgedAfterEditFrom('<0002>', setProgram, '4000', '<0002>', 'BB', editedFont(13)),
    ]).toStrictEqual([
      ['mismatch', 2],
      ['match', 0],
    ]);
  });

  it("lists a simple TrueType font written directly in a page's resources, read again after the font cache dropped it, as a simple TrueType font when the edit made in the call changed no object the font was read from", () => {
    const names = fontNames(4000);
    const document = loadDocument(
      textPdfBytes({
        pages: [
          {
            resources: `/Font<</A ${TRUE_TYPE_FONT}/M 11 0 R${names.map(name => `/${name}<<>>`).join('')}>>`,
            content: `BT /A 10 Tf 1 0 0 1 10 10 Tm (A) Tj /M 10 Tf ${names.map(name => `/${name} 1 Tf`).join(' ')} /A 10 Tf (B) Tj ET`,
            mediaBox: '0 0 60 30',
          },
        ],
        objects: EDITED_OBJECTS,
      }),
    );
    const text = extractText(document, 0, { cmapProvider: { cmap: name => (name === 'Custom-H' ? (setOther(document), undefined) : undefined) } });
    expect(text.fonts.map(({ cmap, cmapMissing, simpleTrueType }) => ({ cmap, cmapMissing, simpleTrueType }))).toStrictEqual([
      { cmap: undefined, cmapMissing: false, simpleTrueType: true },
    ]);
  });

  it('keeps the evidence of a font written directly in a form whose edit gave the font an equal value, after the font cache dropped it, and withholds it when the value names another program', () => {
    expect([judgedFormAfterEdit(directForm(13), directForm(13)), judgedFormAfterEdit(directForm(13), directForm(14))]).toStrictEqual([
      ['mismatch', 2],
      ['match', 0],
    ]);
  });

  it('compares the font dictionaries of a direct font in at most MAX_COMPARED_FONT_STEPS steps, keeping the evidence for an equal dictionary at the bound and withholding it one step past it', () => {
    // A Pad of 3,919 zeros makes the comparison take 4,096 steps.
    expect(MAX_COMPARED_FONT_STEPS).toBe(4096);
    expect([judgedFormAfterEdit(directForm(13, 3919), directForm(13, 3919)), judgedFormAfterEdit(directForm(13, 3920), directForm(13, 3920))]).toStrictEqual([
      ['mismatch', 2],
      ['match', 0],
    ]);
  });

  it('keeps the program cmap of a direct font whose descendant holds a direct W, dropped and shown again after an edit, when its dictionary is the one it was read from or an equal one, and withholds it when the dictionary differs only in a W item', () => {
    expect([listedCopiedAfterEdit('other'), listedCopiedAfterEdit('replace'), listedCopiedAfterEdit('replace', 900)]).toStrictEqual([
      [{ key: 'direct:50.0:46', cmap: 'kept', cmapMissing: false, simpleTrueType: false }],
      [{ key: 'direct:50.0:46', cmap: 'kept', cmapMissing: false, simpleTrueType: false }],
      [{ key: 'direct:50.0:46', cmap: undefined, cmapMissing: false, simpleTrueType: false }],
    ]);
  });

  it('keeps the program cmap of a direct font whose dictionary takes past MAX_COMPARED_FONT_STEPS to compare when it is shown again with the dictionary it was read from, and withholds it for an equal one', () => {
    // 4,100 more widths take a comparison of the font dictionary past its bound.
    expect([listedCopiedAfterEdit('other', 700, 4100), listedCopiedAfterEdit('replace', 700, 4100)]).toStrictEqual([
      [{ key: 'direct:50.0:46', cmap: 'kept', cmapMissing: false, simpleTrueType: false }],
      [{ key: 'direct:50.0:46', cmap: undefined, cmapMissing: false, simpleTrueType: false }],
    ]);
  });
});

// Font 10, whose Encoding 40 maps only <0002>, to CID 2, under a parent CMap that is unavailable, so that <0003> shows a glyph with no CID and its show reads no program; its program, 13, maps B to glyph 2, and with `filtered` names object 60, null, as its Filter; program 14 maps B to glyph 1. The page shows <0003> in font 10, drops it with fonts 20 to 22, selects font 15, whose CMap provider sets object 30, which no font reads, shows <0002> in font 10 again, selects font 11, whose provider makes `edit`, and with `filtered` shows <0002> once more. What font 10 is listed with, and the glyphs matchText finds disagreeing with it.
const lazilyRead = (
  filtered: boolean,
  edit: ((document: LoadedDocument) => void) | undefined,
  shows?: string,
  otherEdit = setOther,
): [boolean, boolean, number] => {
  const document = lazilyReadDocument(
    shows ?? `<0003> Tj /P 10 Tf /U 10 Tf /V 10 Tf /N 10 Tf /A 10 Tf <0002> Tj /M 10 Tf ${filtered ? '/A 10 Tf <0002> Tj' : ''}`,
    {
      filtered,
    },
  );
  const text = extractText(document, 0, {
    cmapProvider: {
      cmap: name => {
        if (name === 'Other-H') {
          otherEdit(document);
        } else if (name === 'Custom-H') {
          edit?.(document);
        }
        return undefined;
      },
    },
  });
  const [font] = text.fonts.filter(({ key }) => key === '10.0');
  const disagreeing = matchText(text, filtered ? 'CBB' : 'CB').differences.filter(({ kind }) => kind === 'glyph-disagrees').length;
  return [font?.cmap !== undefined, font?.cmapMissing === true, disagreeing];
};

// The document of lazilyRead, whose page shows `shows` in font 10, with `program` as font 10's FontFile2 reference.
const lazilyReadDocument = (
  shows: string,
  { filtered = false, program = '13 0 R' }: { readonly filtered?: boolean; readonly program?: string },
): LoadedDocument => {
  const data = editedProgram(2);
  return loadDocument(
    textPdfBytes({
      pages: [
        {
          resources: '/Font<</A 10 0 R/M 11 0 R/N 15 0 R/P 20 0 R/U 21 0 R/V 22 0 R>>',
          content: `BT /A 10 Tf 1 0 0 1 10 10 Tm ${shows} ET`,
          mediaBox: '0 0 60 30',
        },
      ],
      objects: [
        ...EDITED_OBJECTS.filter(({ number }) => number !== 9 && number !== 10 && number !== 13 && number !== 14),
        { number: 14, body: editedProgram(1) },
        {
          number: 9,
          body: streamBody('', '1 begincodespacerange <0000> <FFFF> endcodespacerange 3 beginbfchar <0001> <0041> <0002> <0042> <0003> <0043> endbfchar'),
        },
        { number: 10, body: editedFont(13).replace('/Encoding/Identity-H', '/Encoding 40 0 R').replace('/FontFile2 13 0 R', `/FontFile2 ${program}`) },
        { number: 13, body: filtered ? data.replace('<<', '<</Filter 60 0 R') : data },
        {
          number: 40,
          body: streamBody(
            '/Type/CMap/CMapName/Test-H/UseCMap/Parent-H',
            '/Parent-H usecmap 1 begincodespacerange <0000> <FFFF> endcodespacerange 1 begincidchar <0002> 2 endcidchar',
          ),
        },
        { number: 60, body: 'null' },
        { number: 61, body: 'null' },
      ],
    }),
  );
};

// What the page of lazilyReadDocument gives for font 10 when the CMap provider makes `edits` for the CMaps it is asked for: the glyph the listed cmap maps B to, whether the font is listed as embedding a program without a usable cmap, the glyphs as font, glyph index and text, and whether the page is complete.
const programEvidence = (shows: string, edits: Readonly<Record<string, (document: LoadedDocument) => void>>, program = '13 0 R') => {
  const document = lazilyReadDocument(shows, { program });
  const text = extractText(document, 0, {
    cmapProvider: {
      cmap: name => {
        edits[name]?.(document);
        return undefined;
      },
    },
  });
  const [font] = text.fonts.filter(({ key }) => key === '10.0');
  return {
    b: font?.cmap?.glyph(0x42),
    cmapMissing: font?.cmapMissing,
    glyphs: text.glyphs.map(glyph => [glyph.font, glyph.gid, glyph.text]),
    complete: text.complete,
  };
};

// Sets object 60, the Filter of font 10's program in lazilyRead, to ASCIIHexDecode.
const setFilter = (document: LoadedDocument): void => {
  document.set(pdfReference(60, 0), pdfName('ASCIIHexDecode'));
};

const useFilterArray = (document: LoadedDocument): void => {
  document.set(pdfReference(60, 0), pdfArray([pdfReference(61, 0)]));
};
const setFilterName = (document: LoadedDocument): void => {
  document.set(pdfReference(61, 0), pdfName('ASCIIHexDecode'));
};

describe('the program evidence of a font whose first show read no program', () => {
  it.each([1024, 1025])('skips a superseded %i-byte program when the first show had ToUnicode text without a CID', programBytes => {
    const cap = 1024;
    const content = 'BT /A 10 Tf 1 0 0 1 10 10 Tm <0003> Tj /M 10 Tf /A 10 Tf <0002> Tj ET';
    const document = loadDocument(
      textPdfBytes({
        pages: [{ resources: '/Font<</A 10 0 R/M 11 0 R>>', content }],
        objects: [
          ...EDITED_OBJECTS.filter(({ number }) => number !== 9 && number !== 10 && number !== 13),
          { number: 9, body: streamBody('', '1 begincodespacerange <0000> <FFFF> endcodespacerange 2 beginbfchar <0002> <0042> <0003> <0043> endbfchar') },
          { number: 10, body: editedFont(13).replace('/Encoding/Identity-H', '/Encoding 40 0 R') },
          { number: 13, body: streamBody('/Filter/ASCIIHexDecode', `${'00'.repeat(programBytes)}>`) },
          {
            number: 40,
            body: streamBody(
              '/Type/CMap/CMapName/Test-H/UseCMap/Parent-H',
              '/Parent-H usecmap 1 begincodespacerange <0000> <FFFF> endcodespacerange 1 begincidchar <0002> 2 endcidchar',
            ),
          },
        ],
      }),
      { maxDecodedBytes: cap },
    );
    const text = extractText(document, 0, {
      cmapProvider: {
        cmap: name => {
          if (name === 'Custom-H') {
            replaceFont(document);
          }
          return undefined;
        },
      },
    });
    const { status, differences } = matchText(text, 'CB');
    expect([text.fonts, text.glyphs.map(glyph => [glyph.font, glyph.gid, glyph.text, glyph.toUnicode]), status, differences]).toStrictEqual([
      [{ key: '10.0', cmap: undefined, cmapMissing: false, simpleTrueType: false }],
      [
        ['10.0', undefined, null, 'C'],
        ['10.0', 2, 'B', 'B'],
      ],
      'mismatch',
      [{ kind: 'unmapped', reason: 'predefined-cmap-unavailable', glyphs: [0] }],
    ]);
  });

  it('reads the program of the font shown first when the font is first shown from another load, so that an edit of the program after that show does not change the evidence', () => {
    expect([lazilyRead(false, undefined), lazilyRead(false, setProgram)]).toStrictEqual([
      [true, false, 0],
      [true, false, 0],
    ]);
  });

  it('withholds evidence when only the first show has read an edited Filter', () => {
    const shows = '<0002> Tj /M 10 Tf /A 10 Tf <0003> Tj';
    expect(lazilyRead(true, setFilter, shows)).toStrictEqual([false, false, 0]);
  });

  it('withholds evidence when only the later show reads an object edited between loads', () => {
    const shows = '<0002> Tj /P 10 Tf /U 10 Tf /V 10 Tf /N 10 Tf /A 10 Tf <0003> Tj q /M 10 Tf Q <0002> Tj';
    expect(lazilyRead(true, useFilterArray, shows, setFilterName)).toStrictEqual([false, false, 0]);
  });

  it('withholds evidence when reading the cmap first discovers an edited Filter', () => {
    const shows = '<0003> Tj /P 10 Tf /U 10 Tf /V 10 Tf /M 10 Tf /A 10 Tf <0003> Tj';
    expect(lazilyRead(true, setFilter, shows)).toStrictEqual([false, false, 0]);
  });

  it('withholds the evidence once an edit changes an object reading that program read, such as its Filter', () => {
    expect([lazilyRead(true, undefined), lazilyRead(true, setFilter)]).toStrictEqual([
      [true, false, 0],
      [false, false, 0],
    ]);
  });

  it('lists the same program evidence for a font whose one model shows twice as for one show, when its program is edited after the last show', () => {
    // With no edit, the program maps B to glyph 2; the edit sets it to program 14, which maps B to glyph 1.
    const twice = programEvidence('<0003> Tj <0003> Tj /M 10 Tf', { 'Custom-H': setProgram });
    const once = programEvidence('<0003> Tj /M 10 Tf', { 'Custom-H': setProgram });
    const unedited = programEvidence('<0003> Tj <0003> Tj /M 10 Tf', {});
    expect([twice.b, once.b !== undefined, unedited.b]).toStrictEqual([once.b, true, 2]);
  });

  // Font 10 names its program as 13 1 R, whose object has generation 0, so reading the program at the font's second load, after the edit, fails.
  const wrongGeneration = '<0003> Tj /P 10 Tf /U 10 Tf /V 10 Tf /N 10 Tf /A 10 Tf <0003> Tj <0003> Tj';

  it('goes on with the content when the program a later load of a font reads cannot be read, and lists the font as embedding a program without a usable cmap', () => {
    expect(programEvidence(wrongGeneration, { 'Other-H': setOther }, '13 1 R')).toStrictEqual({
      b: undefined,
      cmapMissing: true,
      glyphs: [
        ['10.0', undefined, null],
        ['10.0', undefined, null],
        ['10.0', undefined, null],
      ],
      complete: true,
    });
  });

  it('keeps the reading of a program that cannot be read when its object is deleted after the last show', () => {
    expect(programEvidence(`${wrongGeneration} /M 10 Tf`, { 'Other-H': setOther, 'Custom-H': deleteProgram }, '13 1 R')).toStrictEqual({
      b: undefined,
      cmapMissing: true,
      glyphs: [
        ['10.0', undefined, null],
        ['10.0', undefined, null],
        ['10.0', undefined, null],
      ],
      complete: true,
    });
  });
});

describe('fonts that read more than 16 objects, with no edit in the call', () => {
  it('charges for the fonts the cache drops and reads again as it does for fonts that read fewer', () => {
    // Fonts 100 to 119, each a Helvetica font whose Widths names objects 200 to 219 and whose Pad array of 14,000 zeros makes it count about 1 MB, each show A in two passes, so that the font cache drops them and reads them again.
    const fonts = Array.from({ length: 20 }, (_, index) => 100 + index);
    const widths = Array.from({ length: 20 }, (_, index) => `${String(200 + index)} 0 R`).join(' ');
    const pass = fonts.map(number => `/F${String(number)} 10 Tf (A) Tj`).join(' ');
    const document = loadDocument(
      textPdfBytes({
        pages: [{ content: `BT ${pass} ${pass} ET`, resources: `/Font<<${fonts.map(number => `/F${String(number)} ${String(number)} 0 R`).join('')}>>` }],
        objects: [
          ...fonts.map(number => ({
            number,
            body: `<</Type/Font/Subtype/Type1/BaseFont/Helvetica/FirstChar 65/LastChar 84/Widths[${widths}]/Pad[${'0 '.repeat(14_000)}]>>`,
          })),
          ...Array.from({ length: 20 }, (_, index) => ({ number: 200 + index, body: '500' })),
        ],
      }),
    );
    const budget = createBudget([document]);
    const text = budget.run(() => extractText(document, 0));
    expect([text.glyphs.length, budget.processedBytes.spent]).toStrictEqual([40, 93_332_427]);
  });
});

describe('reasons of warnings', () => {
  it('returns the warnings of the content interpreter with the reason of the error behind each', () => {
    expect(extractText(unreadableContentDocument(), 0).warnings).toStrictEqual(UNREADABLE_CONTENT_WARNINGS);
  });

  it('returns the warnings of the page boxes and of the content interpreter with the reason of the error behind each', () => {
    const [resources = [], matrix = []] = UNREADABLE_RESOURCES_WARNINGS;
    expect([0, 1].map(index => extractText(unreadableResourcesDocument(), index).warnings)).toStrictEqual([
      resources,
      [
        ...matrix,
        { code: 'content-unreadable', detail: 'the page boxes cannot be read: object 5 is not at its cross-reference offset', reason: 'xref-entry-offset' },
      ],
    ]);
  });
});
