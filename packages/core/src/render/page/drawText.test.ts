import type { LoadedDocument } from '../../document/loadDocument.ts';
import type { MissingFont } from '../../font/glyph/fontProvider.ts';
import type { TestObject } from '../../testing/pdfBuilder.ts';
import type { SyntheticCffGlyph } from '../../testing/syntheticCff.ts';
import type { SyntheticGlyph } from '../../testing/syntheticTrueType.ts';
import type { RenderWarning, RenderWarningReason } from '../renderWarnings.ts';

import { describe, expect, it } from 'vitest';

import { createBudget } from '../../document/budget.ts';
import { loadDocument } from '../../document/loadDocument.ts';
import { ParseError } from '../../error/parseError.ts';
import { findTable } from '../../font/trueType/sfnt.ts';
import { latin1Bytes, streamBody } from '../../testing/pdfBuilder.ts';
import { dictNumber, syntheticCff, syntheticCffTable } from '../../testing/syntheticCff.ts';
import { syntheticFontTables, syntheticSfnt, syntheticTrueType, u16, u32 } from '../../testing/syntheticTrueType.ts';
import { textPdfBytes } from '../../testing/textPdf.ts';
import { loadMisplaced } from '../../testing/unreadableContent.ts';
import { renderPage } from '../renderPage.ts';

const PPI_72 = { kind: 'resolution', pixelsPerInch: 72 } as const;

// Helvetica with no program: every glyph it shows is drawn as a grey box when the mode fills or strokes.
const unembedded = (mode: number) =>
  loadDocument(
    textPdfBytes({
      pages: [{ content: `BT /F1 10 Tf ${String(mode)} Tr 2 4 Td (AB) Tj ET`, resources: '/Font<</F1 100 0 R>>', entries: '/CropBox[0 0 16 14]' }],
      objects: [{ number: 100, body: '<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>' }],
    }),
  );

const paper = (width: number, height: number): Array<number> => Array.from({ length: width * height * 4 }, () => 255);

const symbols = new Map([
  ['.', [255, 255, 255, 255]],
  ['R', [255, 0, 0, 255]],
  ['B', [0, 0, 255, 255]],
  ['G', [0, 255, 0, 255]],
  ['K', [204, 204, 204, 255]],
  ['k', [224, 224, 224, 255]],
  ['r', [255, 127, 127, 255]],
  ['p', [255, 102, 102, 255]],
  ['b', [178, 178, 255, 255]],
  ['m', [255, 102, 179, 255]],
]);

// One letter for each pixel, rows top to bottom: `.` is paper, `R` red, `B` blue, `G` green, `K` the box grey 204 opaque, `k` that grey at alpha 153 over paper, `r` red at coverage 128 over paper, `p` red at alpha 153, `b` blue at alpha 77 and `m` sRGB 255 0 128 at alpha 153 over paper.
// Over opaque paper a colour c at alpha a and coverage v composites to (c × a × v + 255 × (65025 − a × v)) / 65025 per channel, rounded half up: grey 204 at 153 gives (204 × 153 + 255 × 102) / 255 = 224.4, so 224, and red at coverage 128 gives green and blue 255 × 127 / 255 = 127.
const grid = (...rows: ReadonlyArray<string>): Array<number> =>
  rows.flatMap(row =>
    Array.from(row).flatMap(symbol => {
      const pixel = symbols.get(symbol);
      if (pixel === undefined) {
        throw new RangeError(`no pixel for ${symbol}`);
      }
      return pixel;
    }),
  );

const hex = (bytes: Uint8Array): string => `${[...bytes].map(byte => byte.toString(16).padStart(2, '0')).join('')}>`;

const programObject = (number: number, dictionary: string, bytes: Uint8Array): TestObject => ({
  number,
  body: streamBody(`${dictionary}/Filter/ASCIIHexDecode`, hex(bytes)),
});

interface Page {
  readonly content: string;
  readonly fonts: string;
  readonly box: string;
  readonly objects: ReadonlyArray<TestObject>;
  readonly resources?: string;
}

const pageDocument = ({ content, fonts, box, objects, resources = '' }: Page): LoadedDocument =>
  loadDocument(textPdfBytes({ pages: [{ content, resources: `/Font<<${fonts}>>${resources}`, entries: `/CropBox[${box}]` }], objects }));

// A Type 3 font, object 100, whose glyph `a` is the procedure in object 101, with the resources `resources`, under (x, y) → (0.02x + 1, 0.02y + 1) at 2 points from (1, 1).
const d1Glyph = (resources = ''): TestObject => ({
  number: 100,
  body: `<</Type/Font/Subtype/Type3/FontBBox[0 0 400 400]/FontMatrix[0.01 0 0 0.01 0 0]/CharProcs<</a 101 0 R>>/Encoding<</Type/Encoding/Differences[97/a]>>/FirstChar 97/LastChar 97/Widths[400]${resources}>>`,
});

// A rectangle glyph of the given box in font units, from the lower left corner clockwise.
const trueTypeBox = (advance: number, box: readonly [number, number, number, number]): SyntheticGlyph => ({ advance, box });

// A simple TrueType font, object `number`, whose descriptor `number + 1` embeds `program` as FontFile2 in object `number + 2` and whose WinAnsiEncoding names each code; Flags 32 makes it nonsymbolic, so codes select glyphs by name through the (3, 1) cmap subtable.
const trueTypeFont = (number: number, program: Uint8Array, widths: string, extent = '/Ascent 800/Descent -200'): ReadonlyArray<TestObject> => [
  { number, body: `<</Type/Font/Subtype/TrueType/BaseFont/TrueTest/Encoding/WinAnsiEncoding${widths}/FontDescriptor ${String(number + 1)} 0 R>>` },
  { number: number + 1, body: `<</Type/FontDescriptor/FontName/TrueTest/Flags 32${extent}/FontFile2 ${String(number + 2)} 0 R>>` },
  programObject(number + 2, '', program),
];

const trueTypeProgram = (glyphs: ReadonlyArray<SyntheticGlyph>, characters: ReadonlyArray<readonly [number, number]>, unitsPerEm = 1000): Uint8Array =>
  syntheticTrueType({ name: 'Test', glyphs, characters, unitsPerEm });

// A warning whose detail matches `pattern`, the detail being prose around the names it must carry.
const warningMatching = (kind: string, pattern: RegExp, reason?: string): { readonly kind: string; readonly detail: unknown; readonly reason?: string } => {
  const detail: unknown = expect.stringMatching(pattern);
  return reason === undefined ? { kind, detail } : { kind, detail, reason };
};

// A glyph of 500 by 300 units at 10 points, shown at (2, 2) on a page 8 high, covers x 2 to 7 and y 2 to 5, so columns 2 to 6 and rows 3 to 5.
// The stroke, 2 units wide in user space with mitred corners, covers everything within 1 unit of the outline: columns 1 to 7 and rows 2 to 6 except the inner columns 3 to 5 of row 4.
// The green fill after ET covers x 0 to 4, columns 0 to 3 of every row, which the clip of modes 4 to 6 narrows to the glyph's columns 2 and 3 in rows 3 to 5.
const modes = (mode: number): LoadedDocument =>
  pageDocument({
    content: `1 0 0 rg 0 0 1 RG 2 w BT /F1 10 Tf ${String(mode)} Tr 2 2 Td (A) Tj ET 0 1 0 rg 0 0 4 8 re f`,
    fonts: '/F1 100 0 R',
    box: '0 0 10 8',
    objects: trueTypeFont(100, trueTypeProgram([{ advance: 500 }, trueTypeBox(500, [0, 0, 500, 300])], [[0x41, 1]]), '/FirstChar 65/LastChar 65/Widths[500]'),
  });

// Mystery, a TrueType font with no program, and Other, whose FontFile holds a Type 1 program, which is not read; Mystery is shown in two strings.
const providerPage = (): LoadedDocument =>
  pageDocument({
    content: 'BT 1 0 0 rg /F1 10 Tf 1 1 Td (A) Tj (A) Tj /F2 10 Tf (A) Tj ET',
    fonts: '/F1 100 0 R/F2 102 0 R',
    box: '0 0 16 6',
    objects: [
      {
        number: 100,
        body: '<</Type/Font/Subtype/TrueType/BaseFont/Mystery/Encoding/WinAnsiEncoding/FirstChar 65/LastChar 65/Widths[500]/FontDescriptor 101 0 R>>',
      },
      { number: 101, body: '<</Type/FontDescriptor/FontName/Mystery/Flags 32/Ascent 300/Descent -100>>' },
      {
        number: 102,
        body: '<</Type/Font/Subtype/Type1/BaseFont/Other/Encoding/WinAnsiEncoding/FirstChar 65/LastChar 65/Widths[400]/FontDescriptor 103 0 R>>',
      },
      { number: 103, body: '<</Type/FontDescriptor/FontName/Other/Flags 34/Ascent 500/Descent 0/FontFile 104 0 R>>' },
      { number: 104, body: streamBody('', '%!PS-AdobeFont-1.0: Other') },
    ],
  });

// A Type 0 font named Mincho whose descendant, of the given Subtype, has no program; Identity-H takes each two-byte code as its CID.
const type0Page = (subtype: string, codes: string, box: string): LoadedDocument =>
  pageDocument({
    content: `BT 1 0 0 rg /F0 4 Tf 1 1 Td <${codes}> Tj ET`,
    fonts: '/F0 100 0 R',
    box,
    objects: [
      { number: 100, body: '<</Type/Font/Subtype/Type0/BaseFont/Mincho/Encoding/Identity-H/DescendantFonts[101 0 R]>>' },
      {
        number: 101,
        body: `<</Type/Font/Subtype/${subtype}/BaseFont/Mincho/CIDSystemInfo<</Registry(Adobe)/Ordering(Japan1)/Supplement 6>>/FontDescriptor 102 0 R/DW 1000/CIDToGIDMap/Identity>>`,
      },
      { number: 102, body: '<</Type/FontDescriptor/FontName/Mincho/Flags 4/Ascent 500/Descent 0>>' },
    ],
  });

// Damaged, a TrueType font whose FontFile2 names an object that does not parse.
const damagedPage = (content: string): LoadedDocument =>
  pageDocument({
    content,
    fonts: '/F1 100 0 R',
    box: '0 0 12 6',
    objects: [
      {
        number: 100,
        body: '<</Type/Font/Subtype/TrueType/BaseFont/Damaged/Encoding/WinAnsiEncoding/FirstChar 65/LastChar 65/Widths[500]/FontDescriptor 101 0 R>>',
      },
      { number: 101, body: '<</Type/FontDescriptor/FontName/Damaged/Flags 32/Ascent 300/Descent -100/FontFile2 102 0 R>>' },
      { number: 102, body: '<</Length 3>> ]]] ' },
    ],
  });

// Damaged's two boxes at 10 points, each of an A, 5 wide from the baseline at y 1 to Ascent 300, y 4, rows 2 to 4, at x 1 and 6, each pixel the symbol `box`.
const damagedRows = (box: string): Array<number> =>
  grid('............', '............', `.${box.repeat(10)}.`, `.${box.repeat(10)}.`, `.${box.repeat(10)}.`, '............');

const mincho = (): MissingFont => ({ name: 'Mincho', subtype: 'Type0', reason: 'not-embedded', flags: 4, ordering: 'Japan1' });

// The processed bytes a renderPage call charges.
const charged = (document: LoadedDocument): number => {
  const budget = createBudget([document]);
  budget.run(() => renderPage(document, 0, { size: PPI_72 }));
  return budget.processedBytes.spent;
};

describe('render modes', () => {
  it.each([3, 7])('draws nothing and warns of nothing for text in render mode %i, whose glyphs paint nothing', mode => {
    const page = renderPage(unembedded(mode), 0, { size: PPI_72 });
    expect([page.width, page.height, page.warnings]).toStrictEqual([16, 14, []]);
    expect([...page.rgba]).toStrictEqual(paper(16, 14));
  });

  it.each([0, 1, 2, 4, 5, 6])('draws boxes with a font-not-drawn warning for the same text in render mode %i', mode => {
    const page = renderPage(unembedded(mode), 0, { size: PPI_72 });
    expect(page.warnings).toStrictEqual([warningMatching('font-not-drawn', /Helvetica/u)]);
    expect([...page.rgba]).not.toStrictEqual(paper(16, 14));
  });

  // ISO 32000-1:2008, 9.3.6, Table 106: modes 0, 2, 4 and 6 fill, 1, 2, 5 and 6 stroke, filling before stroking, and 4 to 7 add the glyph outlines to the clip at ET.
  it.each([
    [0, ['GGGG......', 'GGGG......', 'GGGG......', 'GGGGRRR...', 'GGGGRRR...', 'GGGGRRR...', 'GGGG......', 'GGGG......']],
    [1, ['GGGG......', 'GGGG......', 'GGGGBBBB..', 'GGGGBBBB..', 'GGGG..BB..', 'GGGGBBBB..', 'GGGGBBBB..', 'GGGG......']],
    [2, ['GGGG......', 'GGGG......', 'GGGGBBBB..', 'GGGGBBBB..', 'GGGGRRBB..', 'GGGGBBBB..', 'GGGGBBBB..', 'GGGG......']],
    [4, ['..........', '..........', '..........', '..GGRRR...', '..GGRRR...', '..GGRRR...', '..........', '..........']],
    [5, ['..........', '..........', '.BBBBBBB..', '.BGGBBBB..', '.BGG..BB..', '.BGGBBBB..', '.BBBBBBB..', '..........']],
    [6, ['..........', '..........', '.BBBBBBB..', '.BGGBBBB..', '.BGGRRBB..', '.BGGBBBB..', '.BBBBBBB..', '..........']],
  ] as const)('paints the fill colour inside and the stroke colour along the outline of a glyph as render mode %i says', (mode, rows) => {
    const page = renderPage(modes(mode), 0, { size: PPI_72 });
    expect(page.warnings).toStrictEqual([]);
    expect([...page.rgba]).toStrictEqual(grid(...rows));
  });
});

const big = (value: number, zeros: number): string => `${String(value)}${'0'.repeat(zeros)}.`;
const tiny = (value: number, zeros: number): string => `0.${'0'.repeat(zeros - 1)}${String(value)}`;
// The glyph and stroke of render mode 1 above, drawn under a CTM scaling by k and with a text matrix and line width in units of 1 / k, so that the glyph space to device matrix and the device line width are those at scale 1; the CTM's inverse, through which a glyph is stroked in user space, has a determinant that, computed directly, underflows to 0 at 1e-170.
const scaled = (k: string, inverse: (value: number) => string): LoadedDocument =>
  pageDocument({
    content: `q ${k} 0 0 ${k} 0 0 cm 1 0 0 rg 0 0 1 RG ${inverse(2)} w BT /F1 10 Tf 1 Tr ${inverse(1)} 0 0 ${inverse(1)} ${inverse(2)} ${inverse(2)} Tm (A) Tj ET Q 0 1 0 rg 0 0 4 8 re f`,
    fonts: '/F1 100 0 R',
    box: '0 0 10 8',
    objects: trueTypeFont(100, trueTypeProgram([{ advance: 500 }, trueTypeBox(500, [0, 0, 500, 300])], [[0x41, 1]]), '/FirstChar 65/LastChar 65/Widths[500]'),
  });

describe('glyph strokes under scales near the ends of the double range', () => {
  it.each([
    { name: '1e80', document: () => scaled(big(1, 80), value => tiny(value, 80)) },
    { name: '1e-170', document: () => scaled(tiny(1, 170), value => big(value, 170)) },
    { name: '1', document: () => scaled('1', String) },
  ])('strokes a glyph in render mode 1 under a CTM scaling by $name as at scale 1', ({ document }) => {
    const page = renderPage(document(), 0, { size: PPI_72 });
    expect(page.warnings).toStrictEqual([]);
    expect([...page.rgba]).toStrictEqual(grid('GGGG......', 'GGGG......', 'GGGGBBBB..', 'GGGGBBBB..', 'GGGG..BB..', 'GGGGBBBB..', 'GGGGBBBB..', 'GGGG......'));
  });
});

describe('glyph placement', () => {
  it('places a CFF glyph by its FontMatrix, then the font size, horizontal scaling and rise, then the text matrix, and moves the next by its width and the character spacing', () => {
    // ISO 32000-1:2008, 9.4.4: Trm = [Tfs × Th, 0, 0, Tfs, 0, Trise] × Tm × CTM, applied to glyph space, a thousandth of text space.
    // The FontMatrix [0.002 0 0 0.001 0.2 0.1] maps the charstring box 0 to 200 square to glyph space x 200 to 600 and y 100 to 300 (Adobe Technical Note #5176, Table 9).
    // Text space x 0.2 to 0.6 times Tfs × Th = 10 × 0.5 is 1 to 3, and y 0.1 to 0.3 times 10 plus the rise 1 is 2 to 4; Tm adds 1 to each: x 2 to 4, y 3 to 5, rows 7 − 5 = 2 to 3.
    // 9.4.4: the second glyph moves by (w0 × Tfs + Tc) × Th = (0.6 × 10 + 2) × 0.5 = 4, to x 6 to 8.
    const glyphs = [{ advance: 0 }, { advance: 600, box: [0, 0, 200, 200], sid: 34 }] as const satisfies Array<SyntheticCffGlyph>;
    const program = syntheticCffTable({
      name: 'Test',
      characters: [],
      glyphs,
      extraDict: { top: [...[0.002, 0, 0, 0.001, 0.2, 0.1].flatMap(dictNumber), 12, 7] },
    }).bytes;
    const document = pageDocument({
      content: 'BT 1 0 0 rg /F1 10 Tf 50 Tz 2 Tc 1 Ts 1 0 0 1 1 1 Tm (AA) Tj ET',
      fonts: '/F1 100 0 R',
      box: '0 0 10 7',
      objects: [
        {
          number: 100,
          body: '<</Type/Font/Subtype/Type1/BaseFont/CffTest/Encoding/WinAnsiEncoding/FirstChar 65/LastChar 65/Widths[600]/FontDescriptor 101 0 R>>',
        },
        { number: 101, body: '<</Type/FontDescriptor/FontName/CffTest/Flags 32/Ascent 800/Descent -200/FontFile3 102 0 R>>' },
        programObject(102, '/Subtype/Type1C', program),
      ],
    });
    const page = renderPage(document, 0, { size: PPI_72 });
    expect(page.warnings).toStrictEqual([]);
    expect([...page.rgba]).toStrictEqual(grid('..........', '..........', '..RR..RR..', '..RR..RR..', '..........', '..........', '..........'));
  });

  it('places a TrueType glyph scaled by 1000 / unitsPerEm, then by the text matrix, then by the CTM', () => {
    // The box 400 by 600 units at 2,000 units per em is 200 by 300 in glyph space, 2 by 3 at 10 points; Tm moves it to x 1 to 3 and y 1 to 4.
    // The CTM [2 0 0 1 1 0] maps x to 2x + 1, so x 3 to 7, columns 3 to 6; y 1 to 4 is rows 6 − 4 = 2 to 4.
    const document = pageDocument({
      content: '2 0 0 1 1 0 cm BT 1 0 0 rg /F1 10 Tf 1 0 0 1 1 1 Tm (A) Tj ET',
      fonts: '/F1 100 0 R',
      box: '0 0 9 6',
      objects: trueTypeFont(
        100,
        trueTypeProgram([{ advance: 1000 }, trueTypeBox(1200, [0, 0, 400, 600])], [[0x41, 1]], 2000),
        '/FirstChar 65/LastChar 65/Widths[600]',
      ),
    });
    const page = renderPage(document, 0, { size: PPI_72 });
    expect(page.warnings).toStrictEqual([]);
    expect([...page.rgba]).toStrictEqual(grid('.........', '.........', '...RRRR..', '...RRRR..', '...RRRR..', '.........'));
  });

  it('runs a Type 3 glyph procedure under its FontMatrix, a d0 glyph in its own colour and a d1 glyph in the colour of the text', () => {
    // ISO 32000-1:2008, 9.6.5: a glyph procedure runs under FontMatrix × [Tfs, 0, 0, Tfs, 0, 0] × Tm, here (x, y) → (0.02x + 1, 0.04y + 1).
    // The d0 glyph's 100 by 50 rectangle covers x 1 to 3 and y 1 to 3, rows 4 − 3 = 1 to 2, in the blue it sets.
    // Its width 200 × 0.01 × 2 = 4 moves the d1 glyph to x 5, whose 150 by 50 rectangle covers x 5 to 8.
    // Table 113: a d1 glyph is painted in the text's fill colour, red, and 8.6.8 ignores its 0 1 0 rg.
    const document = pageDocument({
      content: 'BT 1 0 0 rg /T3 2 Tf 1 1 Td (ab) Tj ET',
      fonts: '/T3 100 0 R',
      box: '0 0 9 4',
      objects: [
        {
          number: 100,
          body: '<</Type/Font/Subtype/Type3/FontBBox[0 0 150 50]/FontMatrix[0.01 0 0 0.02 0 0]/CharProcs<</a 101 0 R/b 102 0 R>>/Encoding<</Type/Encoding/Differences[97/a/b]>>/FirstChar 97/LastChar 98/Widths[200 150]>>',
        },
        { number: 101, body: streamBody('', '200 0 d0 0 0 1 rg 0 0 100 50 re f') },
        { number: 102, body: streamBody('', '150 0 0 0 150 50 d1 0 1 0 rg 0 0 150 50 re f') },
      ],
    });
    const page = renderPage(document, 0, { size: PPI_72 });
    expect(page.warnings).toStrictEqual([]);
    expect([...page.rgba]).toStrictEqual(grid('.........', '.BB..RRR.', '.BB..RRR.', '.........'));
  });

  it('draws no image other than an image mask in a d1 glyph procedure, with a warning, and an image mask in the colour of the text', () => {
    // ISO 32000-1:2008, 9.6.5, Table 113: a d1 glyph description "shall not include an image; however, an image mask is acceptable".
    // Each glyph procedure runs under (x, y) → (0.004x, 0.004y), so its unit square scaled by 1000 covers 4 by 4 pixels, glyph a at x 0 and glyph b at x 4.
    // Glyph a's green RGB image is not drawn; glyph b's one-sample image mask, whose sample 0 paints (8.9.6.2), is drawn in the red fill.
    const document = pageDocument({
      content: '1 0 0 rg BT /T 4 Tf (ab) Tj ET',
      fonts: '/T 100 0 R',
      box: '0 0 8 4',
      objects: [
        {
          number: 100,
          body: '<</Type/Font/Subtype/Type3/FontBBox[0 0 1000 1000]/FontMatrix[0.001 0 0 0.001 0 0]/CharProcs<</a 101 0 R/b 102 0 R>>/Encoding<</Type/Encoding/Differences[97/a/b]>>/FirstChar 97/LastChar 98/Widths[1000 1000]>>',
        },
        { number: 101, body: streamBody('', '1000 0 0 0 1000 1000 d1 q 1000 0 0 1000 0 0 cm BI /W 1 /H 1 /CS /RGB /BPC 8 /F /AHx ID 00FF00> EI Q') },
        { number: 102, body: streamBody('', '1000 0 0 0 1000 1000 d1 q 1000 0 0 1000 0 0 cm BI /W 1 /H 1 /IM true /F /AHx ID 00> EI Q') },
      ],
    });
    const page = renderPage(document, 0, { size: PPI_72 });
    expect([...page.rgba]).toStrictEqual(grid('....RRRR', '....RRRR', '....RRRR', '....RRRR'));
    expect(page.warnings).toStrictEqual([
      {
        kind: 'image-damaged',
        detail:
          'an inline image in the glyph procedures of font /T (100 0 R) is damaged: a d1 glyph procedure may paint an image mask but no other image (9.6.5, Table 113)',
      },
    ]);
  });

  it('strokes in a d1 glyph procedure in the fill colour at the fill alpha, and in a d0 glyph procedure in the stroke colour at the stroke alpha', () => {
    // ISO 32000-1:2008, 9.6.5, Table 113: a d1 glyph is painted in the text's fill, red at ca 0.6, 153 of 255, which Ghostscript 10.05.1, MuPDF 1.25.1 and Poppler 25.03 also use for its strokes; a d0 glyph's stroke is in the blue stroke colour at CA 0.3, 77 of 255.
    // A glyph procedure runs under (x, y) → (0.02x + 1, 0.02y + 1): each 200 unit line at y 75 with width 50 covers x 1 to 5 and y 2 to 3, row 1; the d1 glyph's width 300 moves the d0 glyph to x 7.
    const document = pageDocument({
      content: '/GS0 gs 1 0 0 rg 0 0 1 RG BT /T3 2 Tf 1 1 Td (ab) Tj ET',
      fonts: '/T3 100 0 R',
      box: '0 0 13 4',
      resources: '/ExtGState<</GS0<</ca 0.6/CA 0.3>>>>',
      objects: [
        {
          number: 100,
          body: '<</Type/Font/Subtype/Type3/FontBBox[0 0 200 100]/FontMatrix[0.01 0 0 0.01 0 0]/CharProcs<</a 101 0 R/b 102 0 R>>/Encoding<</Type/Encoding/Differences[97/a/b]>>/FirstChar 97/LastChar 98/Widths[300 300]>>',
        },
        { number: 101, body: streamBody('', '300 0 0 50 200 100 d1 50 w 0 75 m 200 75 l S') },
        { number: 102, body: streamBody('', '300 0 d0 50 w 0 75 m 200 75 l S') },
      ],
    });
    const page = renderPage(document, 0, { size: PPI_72 });
    expect(page.warnings).toStrictEqual([]);
    expect([...page.rgba]).toStrictEqual(grid('.............', '.pppp..bbbb..', '.............', '.............'));
  });

  it('fills and strokes B in a d1 glyph procedure in the fill colour at the fill alpha', () => {
    // ISO 32000-1:2008, 9.6.5, Table 113: the rectangle x 100 to 300 and y 50 to 250 stroked 100 wide covers x 50 to 350 and y 0 to 300, so x 2 to 8 and y 1 to 7, columns 2 to 7 and rows 1 to 6; its stroke band and its inside x 4 to 6 and y 3 to 5 are both red at ca 0.6, where the stroke colour would draw the band blue at CA 0.3.
    const document = pageDocument({
      content: '/GS0 gs 1 0 0 rg 0 0 1 RG BT /T3 2 Tf 1 1 Td (a) Tj ET',
      fonts: '/T3 100 0 R',
      box: '0 0 10 8',
      resources: '/ExtGState<</GS0<</ca 0.6/CA 0.3>>>>',
      objects: [d1Glyph(), { number: 101, body: streamBody('', '400 0 0 0 400 400 d1 100 w 100 50 200 200 re B') }],
    });
    const page = renderPage(document, 0, { size: PPI_72 });
    expect(page.warnings).toStrictEqual([]);
    expect([...page.rgba]).toStrictEqual(grid('..........', '..pppppp..', '..pppppp..', '..pppppp..', '..pppppp..', '..pppppp..', '..pppppp..', '..........'));
  });

  it('strokes text shown in render mode 1 in a d1 glyph procedure in the fill colour at the fill alpha', () => {
    // ISO 32000-1:2008, 9.6.5, Table 113: the TrueType glyph's 1,000 unit square at 100 points from (100, 100) covers x 100 to 200 of the procedure, and its stroke 100 wide x 50 to 250, so x 2 to 6 and y 2 to 6, columns 2 to 5 and rows 2 to 5, in red at ca 0.6 rather than the blue stroke colour at CA 0.3.
    const document = pageDocument({
      content: '/GS0 gs 1 0 0 rg 0 0 1 RG BT /T3 2 Tf 1 1 Td (a) Tj ET',
      fonts: '/T3 100 0 R',
      box: '0 0 8 8',
      resources: '/ExtGState<</GS0<</ca 0.6/CA 0.3>>>>',
      objects: [
        d1Glyph('/Resources<</Font<</F1 200 0 R>>>>'),
        { number: 101, body: streamBody('', '400 0 0 0 400 400 d1 100 w BT /F1 100 Tf 100 100 Td 1 Tr (A) Tj ET') },
        ...trueTypeFont(
          200,
          trueTypeProgram([{ advance: 1000 }, trueTypeBox(1000, [0, 0, 1000, 1000])], [[0x41, 1]]),
          '/FirstChar 65/LastChar 65/Widths[1000]',
        ),
      ],
    });
    const page = renderPage(document, 0, { size: PPI_72 });
    expect(page.warnings).toStrictEqual([]);
    expect([...page.rgba]).toStrictEqual(grid('........', '........', '..pppp..', '..pppp..', '..pppp..', '..pppp..', '........', '........'));
  });

  it('strokes in a d1 glyph procedure in the shading pattern the text fills with', () => {
    // ISO 32000-1:2008, 9.6.5, Table 113: the line at y 75 from x 0 to 200, 50 wide, covers x 1 to 5 and y 2 to 3, row 1, in the colour of the axial shading, extended along the page, at ca 0.6.
    const document = pageDocument({
      content: '/GS0 gs /Pattern cs /P0 scn 0 0 1 RG BT /T3 2 Tf 1 1 Td (a) Tj ET',
      fonts: '/T3 100 0 R',
      box: '0 0 7 4',
      resources: '/ExtGState<</GS0<</ca 0.6/CA 0.3>>>>/Pattern<</P0 300 0 R>>',
      objects: [
        d1Glyph(),
        { number: 101, body: streamBody('', '400 0 0 0 400 400 d1 50 w 0 75 m 200 75 l S') },
        {
          number: 300,
          body: '<</PatternType 2/Shading<</ShadingType 2/ColorSpace/DeviceRGB/Coords[0 0 1 0]/Extend[true true]/Function<</FunctionType 2/Domain[0 1]/C0[1 0 0.5]/C1[1 0 0.5]/N 1>>>>>>',
        },
      ],
    });
    const page = renderPage(document, 0, { size: PPI_72 });
    expect(page.warnings).toStrictEqual([]);
    expect([...page.rgba]).toStrictEqual(grid('.......', '.mmmm..', '.......', '.......'));
  });

  it('strokes in a d1 glyph procedure in the colour an uncoloured tiling pattern the text fills with is set in', () => {
    // ISO 32000-1:2008, 9.6.5, Table 113 and 8.7.3.3: the line covers row 1 from x 1 to 5 in red, the colour scn set with the pattern in its underlying space, at ca 0.6.
    const document = pageDocument({
      content: '/GS0 gs /Cs0 cs 1 0 0 /P0 scn 0 0 1 RG BT /T3 2 Tf 1 1 Td (a) Tj ET',
      fonts: '/T3 100 0 R',
      box: '0 0 7 4',
      resources: '/ExtGState<</GS0<</ca 0.6/CA 0.3>>>>/ColorSpace<</Cs0[/Pattern/DeviceRGB]>>/Pattern<</P0 300 0 R>>',
      objects: [
        d1Glyph(),
        { number: 101, body: streamBody('', '400 0 0 0 400 400 d1 50 w 0 75 m 200 75 l S') },
        { number: 300, body: streamBody('/PatternType 1/PaintType 2/TilingType 1/BBox[0 0 1 1]/XStep 1/YStep 1/Resources<<>>', '0 0 1 1 re f') },
      ],
    });
    const page = renderPage(document, 0, { size: PPI_72 });
    // The cell drawn after the stroke is that of its stroke space, so the text's fill pattern is drawn flat.
    expect(page.warnings).toStrictEqual([
      { kind: 'pattern-approximated', detail: "the tiling pattern /P0 (300 0 R) is drawn in one flat colour where it strokes a Type 3 glyph's paths" },
    ]);
    expect([...page.rgba]).toStrictEqual(grid('.......', '.pppp..', '.......', '.......'));
  });
});

// The rows of a page 14 high, from the top, that the box of the glyph for `text` at 10 points covers, about the baseline at y 3, row 11: a box from Descent −300, y 0, to Ascent 1000, y 13, covers rows 1 to 13.
const boxRows = (text: string, capHeight: string): ReadonlyArray<number> => {
  const document = pageDocument({
    content: `BT /F1 10 Tf 1 3 Td (${text}) Tj ET`,
    fonts: '/F1 100 0 R',
    box: '0 0 7 14',
    objects: [
      {
        number: 100,
        body: `<</Type/Font/Subtype/Type1/BaseFont/Mystery/Encoding/WinAnsiEncoding/FirstChar 32/LastChar 255/Widths[${'500 '.repeat(224)}]/FontDescriptor 101 0 R>>`,
      },
      { number: 101, body: `<</Type/FontDescriptor/FontName/Mystery/Flags 32/Ascent 1000/Descent -300${capHeight}>>` },
    ],
  });
  const page = renderPage(document, 0, { size: PPI_72 });
  expect(page.warnings).toStrictEqual([warningMatching('font-not-drawn', /^Mystery: not-embedded: /u)]);
  return Array.from({ length: 14 }, (_, row) => row).filter(row => page.rgba[(row * page.width + 3) * 4] !== 255);
};
const rowsFrom = (first: number, last: number): ReadonlyArray<number> => Array.from({ length: last - first + 1 }, (_, index) => first + index);

describe('fonts without a program', () => {
  it('draws each glyph whose name says nothing of its shape as a grey box at the alpha of the part that paints, its width wide and from Descent to Ascent, else 500 wide from −200 to 800, with one warning per font', () => {
    // At 10 points, Mystery's box is its width 400 → 4 wide and its Descent −100 to Ascent 600 → y 2 to 9 about the baseline at 3, rows 12 − 9 = 3 to 9, at x 1 and 6.
    // Anonymous, with neither Widths nor a descriptor, is 5 wide from y −2 + 3 = 1 to 8 + 3 = 11, rows 1 to 10, at x 11 and 17.
    // Mode 2 fills and strokes; the box is drawn once at the larger of the fill alpha 0.6, 153 of 255, and the stroke alpha 0.3, and not in the red fill colour.
    const document = pageDocument({
      content: '/GS0 gs 1 0 0 rg 0 0 1 RG BT 2 Tr /F1 10 Tf 1 3 Td (A) Tj 5 0 Td (A) Tj /F2 10 Tf 5 0 Td (A) Tj 6 0 Td (A) Tj ET',
      fonts: '/F1 100 0 R/F2 102 0 R',
      box: '0 0 23 12',
      resources: '/ExtGState<</GS0<</ca 0.6/CA 0.3>>>>',
      objects: [
        {
          number: 100,
          body: '<</Type/Font/Subtype/Type1/BaseFont/Mystery/Encoding<</Differences[65/box1]>>/FirstChar 65/LastChar 65/Widths[400]/FontDescriptor 101 0 R>>',
        },
        { number: 101, body: '<</Type/FontDescriptor/FontName/Mystery/Flags 32/Ascent 600/Descent -100>>' },
        { number: 102, body: '<</Type/Font/Subtype/Type1/BaseFont/Anonymous/Encoding<</Differences[65/box1]>>>>' },
      ],
    });
    const page = renderPage(document, 0, { size: PPI_72 });
    expect(page.warnings).toStrictEqual([
      warningMatching('font-not-drawn', /^Mystery: not-embedded: /u),
      warningMatching('font-not-drawn', /^Anonymous: not-embedded: /u),
    ]);
    expect([...page.rgba]).toStrictEqual(
      grid(
        '.......................',
        '...........kkkkk.kkkkk.',
        '...........kkkkk.kkkkk.',
        '.kkkk.kkkk.kkkkk.kkkkk.',
        '.kkkk.kkkk.kkkkk.kkkkk.',
        '.kkkk.kkkk.kkkkk.kkkkk.',
        '.kkkk.kkkk.kkkkk.kkkkk.',
        '.kkkk.kkkk.kkkkk.kkkkk.',
        '.kkkk.kkkk.kkkkk.kkkkk.',
        '.kkkk.kkkk.kkkkk.kkkkk.',
        '...........kkkkk.kkkkk.',
        '.......................',
      ),
    );
  });

  // ISO 32000-1:2008, Table 122, CapHeight: the top of flat capital letters. The rows below the baseline are 11 to 13.
  it.each([
    ['A, a capital, to the CapHeight', 'A', '/CapHeight 800', 3, 10],
    ['x, a small letter, to seven tenths of it', 'x', '/CapHeight 1000', 4, 10],
    ['Q, which descends, from the Descent', 'Q', '/CapHeight 800', 3, 13],
    ['p, which descends and is small, from the Descent', 'p', '/CapHeight 1000', 4, 13],
    ['A without a CapHeight, to 650, half of a row', 'A', '', 4, 10],
    ['A with a CapHeight above the Ascent, to the Ascent', 'A', '/CapHeight 1200', 1, 10],
    ['an asterisk, whose height is not known, from the Descent to the Ascent', '*', '/CapHeight 800', 1, 13],
    ['a space, which has no ink, nowhere', ' ', '/CapHeight 800', 0, -1],
    ['a no-break space, nowhere', String.raw`\240`, '/CapHeight 800', 0, -1],
  ])('draws the box of %s', (_, text, capHeight, first, last) => {
    expect(boxRows(text, capHeight)).toStrictEqual(rowsFrom(first, last));
  });

  // A Descent and an Ascent that both lie above the capitals leave none of the capitals' heights within them.
  it('draws the box over the whole extent of a font that holds none of the heights of the character', () => {
    const document = pageDocument({
      content: 'BT /F1 10 Tf 1 3 Td (A) Tj ET',
      fonts: '/F1 100 0 R',
      box: '0 0 7 14',
      objects: [
        {
          number: 100,
          body: '<</Type/Font/Subtype/Type1/BaseFont/Mystery/Encoding/WinAnsiEncoding/FirstChar 65/LastChar 65/Widths[500]/FontDescriptor 101 0 R>>',
        },
        { number: 101, body: '<</Type/FontDescriptor/FontName/Mystery/Flags 32/FontBBox[0 700 1000 900]>>' },
      ],
    });
    const { rgba } = renderPage(document, 0, { size: PPI_72 });
    expect(Array.from({ length: 14 }, (_, row) => row).filter(row => rgba[(row * 7 + 3) * 4] !== 255)).toStrictEqual([2, 3]);
  });
});

// The pixel at column 4, row 7 lies inside A's box.
const boxPixel = (mode: number, state: string): ReadonlyArray<number> => {
  const document = loadDocument(
    textPdfBytes({
      pages: [
        {
          content: `/A gs BT /F1 10 Tf ${String(mode)} Tr 2 4 Td (A) Tj ET`,
          resources: `/ExtGState<</A<<${state}>>>>/Font<</F1 100 0 R>>`,
          entries: '/CropBox[0 0 16 14]',
        },
      ],
      objects: [{ number: 100, body: '<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>' }],
    }),
  );
  const { rgba, width } = renderPage(document, 0, { size: PPI_72 });
  return [...rgba.subarray((7 * width + 4) * 4, (7 * width + 4) * 4 + 4)];
};

describe('the alpha of a box', () => {
  // A box is filled grey 204 once, at the larger alpha of the parts the render mode paints: the fill's for the fill and the stroke's for the stroke.
  // Over paper, grey 204 at alpha a composites to (204 × a + 255 × (255 − a)) / 255: at 0.3, 77, that is 240 (239.6), and at 0.7, 179, 219 (219.2).
  it.each([
    { name: 'the fill alpha in mode 0', mode: 0, state: '/ca 0.3/CA 0.7', pixel: [240, 240, 240, 255] },
    { name: 'the stroke alpha in mode 1', mode: 1, state: '/ca 0.3/CA 0.7', pixel: [219, 219, 219, 255] },
    { name: 'the stroke alpha in mode 1 when the fill alpha is 0', mode: 1, state: '/ca 0/CA 1', pixel: [204, 204, 204, 255] },
    { name: 'nothing in mode 1 when the stroke alpha is 0', mode: 1, state: '/ca 1/CA 0', pixel: [255, 255, 255, 255] },
    { name: 'the larger alpha in mode 2, the stroke one', mode: 2, state: '/ca 0.3/CA 0.7', pixel: [219, 219, 219, 255] },
    { name: 'the larger alpha in mode 2, the fill one', mode: 2, state: '/ca 0.7/CA 0.3', pixel: [219, 219, 219, 255] },
  ])('draws $name', ({ mode, state, pixel }) => {
    expect(boxPixel(mode, state)).toStrictEqual(pixel);
  });
});

describe('boxes in colours that draw nothing', () => {
  // A /None Separation paints nothing (ISO 32000-1:2008, 8.6.6.4), and neither does a colour whose space cannot be read, so the box of a part painted in one is not drawn; a box is drawn where another part the mode paints has a colour.
  const NONE = '/ColorSpace<</None[/Separation/None/DeviceGray<</FunctionType 2/Domain[0 1]/C0[1]/C1[0]/N 1>>]/Broken[/ICCBased 999 0 R]>>';
  const boxPage = (paints: string, mode: number): LoadedDocument =>
    loadDocument(
      textPdfBytes({
        pages: [
          { content: `${paints} BT /F1 10 Tf ${String(mode)} Tr 2 4 Td (AB) Tj ET`, resources: `/Font<</F1 100 0 R>>${NONE}`, entries: '/CropBox[0 0 16 14]' },
        ],
        objects: [{ number: 100, body: '<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>' }],
      }),
    );

  const FONT = warningMatching('font-not-drawn', /^Helvetica: not-embedded: /u);
  const UNREADABLE = warningMatching('color-space-unreadable', /ICCBased/u);

  it.each([
    { name: 'a /None fill in mode 0', paints: '/None cs 1 scn 0 G', mode: 0, warnings: [FONT] },
    { name: 'a /None stroke in mode 1', paints: '0 g /None CS 1 SCN', mode: 1, warnings: [FONT] },
    { name: 'a /None fill and stroke in mode 2', paints: '/None cs 1 scn /None CS 1 SCN', mode: 2, warnings: [FONT] },
    { name: 'a fill in a space that cannot be read in mode 0', paints: '/Broken cs 1 scn', mode: 0, warnings: [UNREADABLE, FONT] },
  ])('draws no box for $name', ({ paints, mode, warnings }) => {
    const page = renderPage(boxPage(paints, mode), 0, { size: PPI_72 });
    expect(page.warnings).toStrictEqual(warnings);
    expect([...page.rgba]).toStrictEqual(paper(16, 14));
  });

  it.each([
    ['a /None fill and a black stroke in mode 2', '/None cs 1 scn 0 G', 2],
    ['a black fill and a /None stroke in mode 2', '0 g /None CS 1 SCN', 2],
  ])('draws the boxes for %s', (_, paints, mode) => {
    const page = renderPage(boxPage(paints, mode), 0, { size: PPI_72 });
    expect([...page.rgba]).toStrictEqual([...renderPage(unembedded(0), 0, { size: PPI_72 }).rgba]);
  });
});

// Glyph A is a 100 unit square and B a 500 unit square, at 10 points 1 and 5 pixels wide; ABA shown at (1, 1) on a page 7 high puts A at column 1, B at columns 3 to 7 and A at column 9, the bottom row 6 and up.
const objectsPage = (text: string, spacing = 0): LoadedDocument =>
  pageDocument({
    content: `1 0 0 rg BT /F1 10 Tf ${String(spacing)} Tc 1 1 Td (${text}) Tj ET`,
    fonts: '/F1 100 0 R',
    box: '0 0 12 7',
    objects: trueTypeFont(
      100,
      trueTypeProgram(
        [{ advance: 500 }, trueTypeBox(200, [0, 0, 100, 100]), trueTypeBox(600, [0, 0, 500, 500])],
        [
          [0x41, 1],
          [0x42, 2],
        ],
      ),
      '/FirstChar 65/LastChar 66/Widths[200 600]',
    ),
  });

describe('glyphs as objects', () => {
  // Each glyph holds its device path, 608 bytes, and its flat path, 608, while it is drawn: A's band is 1 pixel, a 1-byte coverage buffer and 8 bytes of accumulate scratch, 1,216 + 9 = 1,225 bytes; B's is 25 pixels, 1,216 + 25 + 200 = 1,441.
  it('skips only the glyph whose buffers pass maxRenderBytes, draws the glyphs before and after it, and names it in the warning', () => {
    const skipped = renderPage(objectsPage('ABA'), 0, { size: PPI_72, maxRenderBytes: 1440 });
    expect(skipped.warnings).toStrictEqual([warningMatching('paint-not-drawn', /^glyph 1 of paint 0 is not drawn: /u, 'max-render-bytes')]);
    expect([...skipped.rgba]).toStrictEqual(
      grid('............', '............', '............', '............', '............', '.R.......R..', '............'),
    );
    const whole = renderPage(objectsPage('ABA'), 0, { size: PPI_72, maxRenderBytes: 1441 });
    expect(whole.warnings).toStrictEqual([]);
    expect([...whole.rgba]).toStrictEqual(grid('............', '...RRRRR....', '...RRRRR....', '...RRRRR....', '...RRRRR....', '.R.RRRRR.R..', '............'));
  });

  // A string of 300 glyphs none of which fits is one warning for the paint, naming the first glyph and the count, so it cannot fill the 256 kept warnings; a character spacing of −2 cancels A's width, so every A lies on the page at column 1.
  it('warns once for a paint whose glyphs all fail the same way', () => {
    const page = renderPage(objectsPage('A'.repeat(300), -2), 0, { size: PPI_72, maxRenderBytes: 0 });
    expect(page.warnings).toStrictEqual([
      warningMatching('paint-not-drawn', /^300 glyphs of paint 0 are not drawn, the first is glyph 0: /u, 'max-render-bytes'),
    ]);
  });

  it('names the first glyph that fails and the count of those that do in the detail, and draws the others', () => {
    // B needs 1,441 bytes and A 1,225, so only the Bs fail at 1,440, the first and third glyphs of BAB; a character spacing of −2 puts the A at column 5, after the first B's advance of 4.
    const page = renderPage(objectsPage('BAB', -2), 0, { size: PPI_72, maxRenderBytes: 1440 });
    expect(page.warnings).toStrictEqual([
      warningMatching('paint-not-drawn', /^2 glyphs of paint 0 are not drawn, the first is glyph 0: /u, 'max-render-bytes'),
    ]);
    expect([...page.rgba]).toStrictEqual(grid('............', '............', '............', '............', '............', '.....R......', '............'));
  });

  // ISO 32000-1:2008, 11.7.4.4: in render mode 2 each glyph's fill and stroke are one object, so the blue stroke at CA 0.3 replaces the red fill at ca 0.6 where it covers it: `b`, blue at 77 over paper, not blue over the fill.
  it('draws the stroke of a glyph in render mode 2 over the backdrop where it covers the fill', () => {
    const document = pageDocument({
      content: `/A gs 1 0 0 rg 0 0 1 RG 2 w BT /F1 10 Tf 2 Tr 2 2 Td (A) Tj ET`,
      fonts: '/F1 100 0 R',
      box: '0 0 10 8',
      resources: '/ExtGState<</A<</ca 0.6/CA 0.3>>>>',
      objects: trueTypeFont(100, trueTypeProgram([{ advance: 500 }, trueTypeBox(500, [0, 0, 500, 300])], [[0x41, 1]]), '/FirstChar 65/LastChar 65/Widths[500]'),
    });
    const page = renderPage(document, 0, { size: PPI_72 });
    expect(page.warnings).toStrictEqual([]);
    expect([...page.rgba]).toStrictEqual(grid('..........', '..........', '.bbbbbbb..', '.bbbbbbb..', '.bbpppbb..', '.bbbbbbb..', '.bbbbbbb..', '..........'));
  });
});

const type0 = (number: number, name: string, systemInfo: string, descriptor: string): TestObject => ({
  number,
  body: `<</Type/Font/Subtype/Type0/BaseFont/${name}/Encoding/Identity-H/DescendantFonts[<</Type/Font/Subtype/CIDFontType0/BaseFont/${name}/CIDSystemInfo ${systemInfo}/FontDescriptor ${descriptor}/DW 500>>]>>`,
});
const directDescriptor = (flags: string): string => `<</Type/FontDescriptor/FontName/F/Flags ${flags}/Ascent 800/Descent -200>>`;
const request = (name: string, subtype: string, flags: number, ordering?: string): MissingFont => ({ name, subtype, reason: 'not-embedded', flags, ordering });

describe('fontProvider', () => {
  const MYSTERY: MissingFont = { name: 'Mystery', subtype: 'TrueType', reason: 'not-embedded', flags: 32, ordering: undefined };
  const OTHER: MissingFont = { name: 'Other', subtype: 'Type1', reason: 'type1', flags: 34, ordering: undefined };

  // A TrueType program whose A is a 300 by 200 box, and a bare CFF program whose A (SID 34) is a 200 by 400 box.
  const trueType = trueTypeProgram([{ advance: 500 }, trueTypeBox(500, [0, 0, 300, 200])], [[0x41, 1]]);
  const cff = syntheticCffTable({ name: 'Other', characters: [], glyphs: [{ advance: 0 }, { advance: 400, box: [0, 0, 200, 400], sid: 34 }] }).bytes;

  // Fonts without a program whose entries the request reads are written directly or as references: F1's Subtype is a reference and its descriptor direct, F2's direct descriptor holds a reference to its Flags, F3's descendant holds a reference to its CIDSystemInfo and to its descriptor, F4's descendant a direct CIDSystemInfo and descriptor, and F5's direct CIDSystemInfo a reference to its Ordering.
  it('asks with the entries each font holds, direct or behind a reference', () => {
    const document = pageDocument({
      content: 'BT 0 0 0 rg /F1 10 Tf 1 1 Td (A) Tj /F2 10 Tf (A) Tj /F3 10 Tf <0041> Tj /F4 10 Tf <0041> Tj /F5 10 Tf <0041> Tj ET',
      fonts: '/F1 110 0 R/F2 111 0 R/F3 112 0 R/F4 113 0 R/F5 114 0 R',
      box: '0 0 40 6',
      objects: [
        { number: 110, body: `<</Type/Font/Subtype 120 0 R/BaseFont/One/FirstChar 65/LastChar 65/Widths[500]/FontDescriptor ${directDescriptor('34')}>>` },
        { number: 111, body: `<</Type/Font/Subtype/Type1/BaseFont/Two/FirstChar 65/LastChar 65/Widths[500]/FontDescriptor ${directDescriptor('121 0 R')}>>` },
        type0(112, 'Three', '122 0 R', '123 0 R'),
        type0(113, 'Four', '<</Registry(Adobe)/Ordering(GB1)/Supplement 0>>', directDescriptor('6')),
        type0(114, 'Five', '<</Registry(Adobe)/Ordering 124 0 R/Supplement 0>>', directDescriptor('4')),
        { number: 120, body: '/TrueType' },
        { number: 121, body: '6' },
        { number: 122, body: '<</Registry(Adobe)/Ordering(Japan1)/Supplement 6>>' },
        { number: 123, body: directDescriptor('32') },
        { number: 124, body: '(Korea1)' },
      ],
    });
    const asked: Array<MissingFont> = [];
    renderPage(document, 0, {
      size: PPI_72,
      fontProvider: font => {
        asked.push(font);
        return undefined;
      },
    });
    expect(asked).toStrictEqual([
      request('One', 'TrueType', 34),
      request('Two', 'Type1', 6),
      request('Three', 'Type0', 32, 'Japan1'),
      request('Four', 'Type0', 6, 'GB1'),
      request('Five', 'Type0', 4, 'Korea1'),
    ]);
  });

  it('draws a font without a program from the program the provider gives, asking once per font in each call', () => {
    const asked: Array<MissingFont> = [];
    const fontProvider = (font: MissingFont): Uint8Array => {
      asked.push(font);
      return font.name === 'Mystery' ? trueType : cff;
    };
    const document = providerPage();
    // At 10 points Mystery's A is 3 by 2, at x 1 and, moved by its width 500, at x 6, y 1 to 3, rows 6 − 3 = 3 to 4.
    // Other's A, 2 by 4, follows at x 11, y 1 to 5, rows 1 to 4.
    const drawn = grid('................', '...........RR...', '...........RR...', '.RRR..RRR..RR...', '.RRR..RRR..RR...', '................');
    const first = renderPage(document, 0, { size: PPI_72, fontProvider });
    expect(first.warnings).toStrictEqual([]);
    expect([...first.rgba]).toStrictEqual(drawn);
    expect(asked).toStrictEqual([MYSTERY, OTHER]);
    const second = renderPage(document, 0, { size: PPI_72, fontProvider });
    expect([...second.rgba]).toStrictEqual(drawn);
    expect(asked).toStrictEqual([MYSTERY, OTHER, MYSTERY, OTHER]);
  });

  // ISO 32000-1:2008, 9.6.2.2, 9.6.6.2 and Annex D: Symbol and ZapfDingbats without a program take their built-in encodings from Annex D.5 and D.6, which a program the provider gives selects glyphs by name through. Each program's own built-in encoding gives the codes shown other glyphs, each a box of its own size.
  describe.each([
    {
      font: 'Symbol',
      shown: 'abgdp',
      names: '97/alpha/beta 100/delta 103/gamma 112/pi',
      // alpha, beta, gamma, delta and pi, which the program's own encoding gives codes 0x70, 0x67, 0x64, 0x62 and 0x61.
      glyphs: [
        { advance: 500, box: [0, 0, 500, 300], name: 'alpha' },
        { advance: 500, box: [0, 0, 200, 700], name: 'beta' },
        { advance: 500, box: [100, 0, 300, 500], name: 'gamma' },
        { advance: 500, box: [0, 200, 400, 600], name: 'delta' },
        { advance: 500, box: [0, 0, 300, 300], name: 'pi' },
      ],
      encoding: [0x70, 0x67, 0x64, 0x62, 0x61],
    },
    {
      font: 'ZapfDingbats',
      shown: '4',
      names: '52/a20',
      // a20, and a21, which the program's own encoding gives code 0x34.
      glyphs: [
        { advance: 800, box: [0, 0, 700, 300], name: 'a20' },
        { advance: 800, box: [0, 0, 200, 700], name: 'a21' },
      ],
      encoding: [0x35, 0x34],
    },
  ] satisfies Array<{
    font: string;
    shown: string;
    names: string;
    glyphs: Array<SyntheticCffGlyph>;
    encoding: Array<number>;
  }>)('for $font without a program', ({ font, shown, names, glyphs, encoding }) => {
    const program = syntheticCffTable({ name: font, characters: [], glyphs: [{ advance: 0 }, ...glyphs], keying: { kind: 'name', encoding } }).bytes;
    const page = (entries: string, objects: ReadonlyArray<TestObject> = []) => {
      const rendered = renderPage(
        pageDocument({
          content: `BT 0 0 0 rg /F1 10 Tf 1 2 Td (${shown}) Tj ET`,
          fonts: '/F1 100 0 R',
          box: '0 0 40 12',
          objects: [{ number: 100, body: `<</Type/Font/Subtype/Type1/BaseFont/${font}${entries}>>` }, ...objects],
        }),
        0,
        { size: PPI_72, fontProvider: () => program },
      );
      return { warnings: rendered.warnings, rgba: [...rendered.rgba] };
    };

    it('draws the glyphs of the Annex D encoding from the program the provider gives, as a Differences array naming them draws them', () => {
      const drawn = page('');
      expect(drawn).toStrictEqual(page(`/Encoding<</Differences[${names}]>>`));
      // The same program embedded selects through its own built-in encoding (9.6.6.1, Table 114).
      const embedded = page('/FontDescriptor 101 0 R', [
        { number: 101, body: `<</Type/FontDescriptor/FontName/${font}/Flags 4/Ascent 800/Descent -200/FontFile3 102 0 R>>` },
        programObject(102, '/Subtype/Type1C', program),
      ]);
      expect(embedded.warnings).toStrictEqual([]);
      expect(drawn.warnings).toStrictEqual([]);
      expect(drawn.rgba).not.toStrictEqual(embedded.rgba);
    });
  });

  // Each box is of an A, which stands on the baseline at y 1 and rises to its font's Ascent, lower than capitals: Mystery's are 5 wide up to y 4, rows 2 to 4, at x 1 and 6, and Other's is 4 wide up to y 6, rows 0 to 4, at x 11.
  const boxes = grid('...........KKKK.', '...........KKKK.', '.KKKKKKKKKKKKKK.', '.KKKKKKKKKKKKKK.', '.KKKKKKKKKKKKKK.', '................');

  it.each([
    ['gives nothing', (): undefined => undefined, 'fontProvider gave no program'],
    ['gives bytes that are no font program', (): Uint8Array => latin1Bytes('not a font program'), 'the program fontProvider gave cannot be drawn: damaged'],
  ] as const)('draws boxes with a warning that says so when the provider %s', (_, given, note) => {
    const asked: Array<MissingFont> = [];
    const page = renderPage(providerPage(), 0, {
      size: PPI_72,
      fontProvider: font => {
        asked.push(font);
        return given();
      },
    });
    expect(asked).toStrictEqual([MYSTERY, OTHER]);
    expect(page.warnings).toStrictEqual([
      warningMatching('font-not-drawn', new RegExp(`^Mystery: not-embedded: .*; ${note}$`, 'u')),
      warningMatching('font-not-drawn', new RegExp(`^Other: type1: .*; ${note}$`, 'u')),
    ]);
    expect([...page.rgba]).toStrictEqual(boxes);
  });

  it('does not draw a CIDFontType2 from a TrueType program the provider gives, whose glyphs its CIDToGIDMap cannot name', () => {
    // ISO 32000-1:2008, 9.7.4.2: a CIDToGIDMap names glyphs of the program the font was made for.
    // Each CID is a box DW 1000 × 4 / 1000 = 4 wide from y 1 + 0 to 1 + 2, rows 2 to 3, at x 1 and 5.
    const asked: Array<MissingFont> = [];
    const page = renderPage(type0Page('CIDFontType2', '00010001', '0 0 10 5'), 0, {
      size: PPI_72,
      fontProvider: font => {
        asked.push(font);
        return trueType;
      },
    });
    expect(asked).toStrictEqual([mincho()]);
    expect(page.warnings).toStrictEqual([
      warningMatching('font-not-drawn', /^Mincho: not-embedded: .*; the program fontProvider gave cannot be drawn: unsupported-program$/u),
    ]);
    expect([...page.rgba]).toStrictEqual(grid('..........', '..........', '.KKKKKKKK.', '.KKKKKKKK.', '..........'));
  });

  // A CID-keyed program whose glyph 1 has CID 5 and is a 500 units square, and whose glyph 2 has CID 9 and is 250 by 750 in a Font DICT whose FontMatrix [0.002 0 0 0.001 0 0] doubles its x.
  const cidKeyed = {
    name: 'Mincho',
    characters: [],
    glyphs: [{ advance: 0 }, { advance: 1000, box: [0, 0, 500, 500], cid: 5 }, { advance: 1000, box: [0, 0, 250, 750], cid: 9, fd: 1 }],
    keying: { kind: 'cid', fontDicts: [{}, { fontMatrix: [0.002, 0, 0, 0.001, 0, 0] }] },
  } as const;

  it.each([
    ['a bare CID-keyed CFF program', syntheticCffTable(cidKeyed).bytes],
    ['a CID-keyed CFF program in an OpenType font', syntheticCff(cidKeyed)],
  ] as const)('draws a CIDFontType0 from %s the provider gives, mapping each CID to a glyph through its charset', (_, program) => {
    // Adobe Technical Note #5176, 13: CID 5 is glyph 1, 2 by 2 at 4 points, at x 1 to 3, y 1 to 3, rows 2 to 3.
    // CID 9 is glyph 2, 500 by 750 in glyph space, so 2 by 3, at x 1 + 4 = 5 to 7, y 1 to 4, rows 1 to 3; a CID taken as the glyph index would name no glyph and draw nothing.
    const asked: Array<MissingFont> = [];
    const page = renderPage(type0Page('CIDFontType0', '00050009', '0 0 8 5'), 0, {
      size: PPI_72,
      fontProvider: font => {
        asked.push(font);
        return program;
      },
    });
    expect(asked).toStrictEqual([mincho()]);
    expect(page.warnings).toStrictEqual([]);
    expect([...page.rgba]).toStrictEqual(grid('........', '.....RR.', '.RR..RR.', '.RR..RR.', '........'));
  });

  const DAMAGED: MissingFont = { name: 'Damaged', subtype: 'TrueType', reason: 'damaged', flags: 32, ordering: undefined };
  const TWO_STRINGS = 'BT 1 0 0 rg /F1 10 Tf 1 1 Td (A) Tj (A) Tj ET';

  it('draws a font whose program object does not parse as boxes, with one font-not-drawn warning, in a paint and in a text clip', () => {
    // In mode 7 the boxes are the clip, so the blue fill after ET shows inside them and nowhere else.
    const paint = renderPage(damagedPage(TWO_STRINGS), 0, { size: PPI_72 });
    const clip = renderPage(damagedPage('BT /F1 10 Tf 7 Tr 1 1 Td (A) Tj (A) Tj ET 0 0 1 rg 0 0 12 6 re f'), 0, { size: PPI_72 });
    expect([paint.warnings, clip.warnings]).toStrictEqual([
      [warningMatching('font-not-drawn', /^Damaged: damaged: /u)],
      [warningMatching('font-not-drawn', /^Damaged: damaged: /u)],
    ]);
    expect([[...paint.rgba], [...clip.rgba]]).toStrictEqual([damagedRows('K'), damagedRows('B')]);
  });

  it('asks the provider once for a font whose program object does not parse, as damaged, and draws the program it gives', () => {
    // The provider's A, 3 by 2 at 10 points, at x 1 and, moved by the width 500, at x 6, y 1 to 3, rows 3 to 4.
    const asked: Array<MissingFont> = [];
    const page = renderPage(damagedPage(TWO_STRINGS), 0, {
      size: PPI_72,
      fontProvider: font => {
        asked.push(font);
        return trueType;
      },
    });
    expect(asked).toStrictEqual([DAMAGED]);
    expect(page.warnings).toStrictEqual([]);
    expect([...page.rgba]).toStrictEqual(grid('............', '............', '............', '.RRR..RRR...', '.RRR..RRR...', '............'));
  });

  const PAINT = 'BT /F1 10 Tf 1 1 Td (A) Tj ET';
  const CLIP = 'BT /F1 10 Tf 7 Tr 1 1 Td (A) Tj ET 0 0 1 rg 0 0 4 4 re f';
  const failure = new Error('no font program');
  const notAnError = { code: 'no-font-program' };
  // A ParseError is what a paint that cannot be read throws, which would otherwise skip the paint with a warning.
  const parseError = new ParseError('the font program is damaged', 0, 'font-invalid');

  it.each([
    ['an Error, from a text paint', failure, PAINT],
    ['a value that is not an Error, from a text paint', notAnError, PAINT],
    ['a ParseError, from a text paint', parseError, PAINT],
    ['an Error, from a text clip', failure, CLIP],
    ['a value that is not an Error, from a text clip', notAnError, CLIP],
    ['a ParseError, from a text clip', parseError, CLIP],
  ] as const)('lets what the provider throws, %s, out of renderPage unchanged', (_, value: unknown, content) => {
    const document = pageDocument({
      content,
      fonts: '/F1 100 0 R',
      box: '0 0 8 6',
      objects: [{ number: 100, body: '<</Type/Font/Subtype/Type1/BaseFont/Mystery/FirstChar 65/LastChar 65/Widths[500]>>' }],
    });
    const fontProvider = (): never => {
      throw value;
    };
    let thrown: unknown;
    try {
      renderPage(document, 0, { size: PPI_72, fontProvider });
    } catch (error: unknown) {
      thrown = error;
    }
    expect(thrown).toBe(value);
  });
});

// ISO 32000-1:2008, 9.9: the font descriptor's FontFile2 or FontFile3 entry, object 102, holds the program; a reference whose cross-reference entry is misplaced fails as 7.5.4 describes.
// Damaged, object 100, shows A from (1, 1); its descriptor is object 101, and `misplaced` lists the objects whose cross-reference entries point one byte past them.
const programPage = (
  subtype: string,
  entry: string,
  program: string,
  objects: ReadonlyArray<TestObject> = [],
  misplaced: ReadonlyArray<number> = [],
): LoadedDocument =>
  loadMisplaced(
    [
      {
        xref: 'classic',
        objects: [
          { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
          { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
          { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 12 6]/Resources<</Font<</F1 100 0 R>>>>/Contents 4 0 R>>' },
          { number: 4, body: streamBody('', 'BT /F1 10 Tf 1 1 Td (A) Tj ET') },
          {
            number: 100,
            body: `<</Type/Font/Subtype/${subtype}/BaseFont/Damaged/Encoding/WinAnsiEncoding/FirstChar 65/LastChar 65/Widths[500]/FontDescriptor 101 0 R>>`,
          },
          { number: 101, body: `<</Type/FontDescriptor/FontName/Damaged/Flags 32/Ascent 300/Descent -100${entry}>>` },
          { number: 102, body: program },
          ...objects,
        ],
        trailer: '/Root 1 0 R',
      },
    ],
    misplaced,
  );

const hexProgram = (dictionary: string, bytes: Uint8Array | ReadonlyArray<number>): string =>
  streamBody(`${dictionary}/Filter/ASCIIHexDecode`, hex(Uint8Array.from(bytes)));
describe('the reason on font-not-drawn for a program that cannot be drawn', () => {
  const NOT_DEFLATE = 'not deflate data';
  const NAMED: ReadonlyArray<SyntheticCffGlyph> = [{ advance: 0 }, { advance: 500, box: [0, 0, 300, 200], sid: 34 }];
  // An OpenType program whose only outlines are a CFF2 table, which sfnt reading refuses without an error.
  const cff2OpenType = syntheticSfnt(
    [
      ...syntheticFontTables({ name: 'Test', glyphs: NAMED, characters: [] }, 'cff', false),
      ['CFF2', [2, 0, 5, 0, 0]],
      ['maxp', [...u32(0x00_00_50_00), ...u16(NAMED.length)]],
    ],
    'cff',
  );
  // A TrueType program with a glyf table and no maxp table, which its outlines need.
  const noMaxp = syntheticSfnt(
    [...syntheticFontTables({ name: 'Test', glyphs: NAMED, characters: [] }, 'truetype', false), ['glyf', [0, 0, 0, 0]]],
    'truetype',
  );
  // A TrueType program that is whole but for its loca table, which holds the offset of glyph 0 alone.
  const wholeTrueType = syntheticTrueType({ name: 'Test', glyphs: [{ advance: 0 }, { advance: 500, box: [0, 0, 300, 200] }], characters: [[0x41, 1]] });
  const shortLoca = syntheticSfnt(
    ['head', 'hhea', 'hmtx', 'maxp', 'loca', 'glyf', 'cmap'].map((tag): readonly [string, Array<number>] => [
      tag,
      tag === 'loca' ? [0, 0, 0, 0] : [...(findTable(wholeTrueType, tag) ?? [])],
    ]),
    'truetype',
  );

  interface Case {
    readonly name: string;
    readonly subtype: 'TrueType' | 'Type1';
    readonly entry: string;
    readonly program: string;
    readonly objects?: ReadonlyArray<TestObject>;
    readonly misplaced?: ReadonlyArray<number>;
    readonly why: MissingFont['reason'];
    readonly detail: string;
    readonly reason?: RenderWarningReason;
  }

  it.each([
    {
      name: 'a FontFile2 whose object is misplaced',
      subtype: 'TrueType',
      entry: '/FontFile2 102 0 R',
      program: streamBody('', 'junk'),
      misplaced: [102],
      why: 'damaged',
      detail: 'Damaged: damaged: the font program cannot be read: object 102 is not at its cross-reference offset',
      reason: 'xref-entry-offset',
    },
    {
      name: 'a FontFile2 whose data does not inflate',
      subtype: 'TrueType',
      entry: '/FontFile2 102 0 R',
      program: streamBody('/Filter/FlateDecode', NOT_DEFLATE),
      why: 'damaged',
      detail: 'Damaged: damaged: the font program stream cannot be decoded: invalid zlib header',
      reason: 'stream-data',
    },
    {
      name: 'a FontFile2 whose DecodeParms object is misplaced',
      subtype: 'TrueType',
      entry: '/FontFile2 102 0 R',
      program: streamBody('/Filter/FlateDecode/DecodeParms 103 0 R', NOT_DEFLATE),
      objects: [{ number: 103, body: '<</Predictor 1>>' }],
      misplaced: [103],
      why: 'damaged',
      detail: 'Damaged: damaged: the font program stream cannot be decoded: object 103 is not at its cross-reference offset',
      reason: 'xref-entry-offset',
    },
    {
      name: 'a FontFile2 under JBIG2Decode, which is not decoded',
      subtype: 'TrueType',
      entry: '/FontFile2 102 0 R',
      program: streamBody('/Filter/JBIG2Decode', 'xyzxyz'),
      why: 'damaged',
      detail: 'Damaged: damaged: the font program stream cannot be decoded: the JBIG2Decode filter is not supported for decoding',
      reason: 'stream-filter',
    },
    {
      name: 'a FontFile2 of six bytes',
      subtype: 'TrueType',
      entry: '/FontFile2 102 0 R',
      program: hexProgram('', [0, 1, 0, 0, 0, 9]),
      why: 'damaged',
      detail: 'Damaged: damaged: the program ends before byte 12',
      reason: 'font-truncated',
    },
    {
      name: 'a FontFile2 with no maxp table',
      subtype: 'TrueType',
      entry: '/FontFile2 102 0 R',
      program: hexProgram('', noMaxp),
      why: 'damaged',
      detail: 'Damaged: damaged: the program has no maxp table',
      reason: 'font-missing-maxp',
    },
    {
      name: 'a FontFile2 whose loca table holds the offset of glyph 0 alone',
      subtype: 'TrueType',
      entry: '/FontFile2 102 0 R',
      program: hexProgram('', shortLoca),
      why: 'damaged',
      detail: 'Damaged: damaged: the loca table holds no offset past that of glyph 0',
      reason: 'font-truncated',
    },
    {
      name: 'a FontFile3 Type1C whose Name INDEX offSize is 114',
      subtype: 'Type1',
      entry: '/FontFile3 102 0 R',
      program: hexProgram('/Subtype/Type1C', latin1Bytes('\u0001\u0000\u0004\u0004garbage')),
      why: 'damaged',
      detail: 'Damaged: damaged: the Name INDEX offSize 114 is not from 1 to 4',
      reason: 'font-invalid',
    },
    {
      name: 'a FontFile3 Type1C holding a synthetic font',
      subtype: 'Type1',
      entry: '/FontFile3 102 0 R',
      program: hexProgram('/Subtype/Type1C', syntheticCffTable({ name: 'Test', characters: [], glyphs: NAMED, extraDict: { top: [139, 12, 20] } }).bytes),
      why: 'unsupported-program',
      detail: 'Damaged: unsupported-program: the CFF font is a synthetic font',
      reason: 'font-cff-synthetic',
    },
    {
      name: 'a FontFile3 Type1C holding CFF2 data',
      subtype: 'Type1',
      entry: '/FontFile3 102 0 R',
      program: hexProgram('/Subtype/Type1C', [2, 0, 5, 0, 0]),
      why: 'cff2',
      detail: 'Damaged: cff2: the CFF table holds CFF2 data, which is not read',
      reason: 'font-cff2',
    },
    {
      name: 'a FontFile3 OpenType program with a CFF2 table, refused without an error',
      subtype: 'Type1',
      entry: '/FontFile3 102 0 R',
      program: hexProgram('/Subtype/OpenType', cff2OpenType),
      why: 'cff2',
      detail: 'Damaged: cff2: the OpenType program has CFF2 outlines',
    },
    {
      name: 'a font with no program',
      subtype: 'TrueType',
      entry: '',
      program: streamBody('', 'unused'),
      why: 'not-embedded',
      detail: 'Damaged: not-embedded: the font embeds no program',
    },
  ] satisfies Array<Case>)('gives $name the reason of the error behind it, and asks fontProvider for a program by why it cannot be drawn', (row: Case) => {
    const document = programPage(row.subtype, row.entry, row.program, row.objects, row.misplaced);
    const warning = (detail: string): RenderWarning =>
      row.reason === undefined ? { kind: 'font-not-drawn', detail } : { kind: 'font-not-drawn', detail, reason: row.reason };
    const asked: Array<MissingFont> = [];
    const provided = renderPage(document, 0, {
      size: PPI_72,
      fontProvider: font => {
        asked.push(font);
        return undefined;
      },
    });
    expect([renderPage(document, 0, { size: PPI_72 }).warnings, provided.warnings, asked]).toStrictEqual([
      [warning(row.detail)],
      [warning(`${row.detail}; fontProvider gave no program`)],
      [{ name: 'Damaged', subtype: row.subtype, reason: row.why, flags: 32, ordering: undefined }],
    ]);
  });
});

describe('coverage mode of glyphs', () => {
  // A is one 400 by 200 rectangle; B is two rectangles of the same orientation, x 0 to 250 and x 100 to 250, both y 0 to 200, which overlap from x 100 to 250.
  const overlapping: SyntheticGlyph = {
    advance: 0,
    box: [0, 0, 250, 200],
    contours: [
      [
        [0, 0, true],
        [0, 200, true],
        [250, 200, true],
        [250, 0, true],
      ],
      [
        [100, 0, true],
        [100, 200, true],
        [250, 200, true],
        [250, 0, true],
      ],
    ],
  };
  const font = trueTypeFont(
    100,
    trueTypeProgram(
      [{ advance: 500 }, trueTypeBox(0, [0, 0, 400, 200]), overlapping],
      [
        [0x41, 1],
        [0x42, 2],
      ],
    ),
    '/FirstChar 65/LastChar 66/Widths[0 0]',
  );
  const glyphPage = (content: string): LoadedDocument => pageDocument({ content, fonts: '/F1 100 0 R', box: '0 0 8 6', objects: font });

  it('fills a glyph whose contours overlap by sampling the winding, not by adding their areas', () => {
    // At 10 points shown at (2, 2), B's contours cover x 2 to 4.5 and x 3 to 4.5, y 2 to 4, rows 2 to 3.
    // Column 4 is half covered by both contours: sampling the nonzero winding gives coverage 0.5, 128 of 255, where adding the two areas would give 1.
    const page = renderPage(glyphPage('BT 1 0 0 rg /F1 10 Tf 2 2 Td (B) Tj ET'), 0, { size: PPI_72 });
    expect(page.warnings).toStrictEqual([]);
    expect([...page.rgba]).toStrictEqual(grid('........', '........', '..RRr...', '..RRr...', '........', '........'));
  });

  it.each([
    // A: its outline's 4 points × 16 = 64, 4 flattened segments × 16 = 64, and its 4 by 2 band of 8 pixels charged twice as cells, before the scan and in it, 16 / 4 = 4: 132.
    ['A, one rectangle, in the accumulate mode', 'A', 132],
    // B: its outline's 8 points × 16 = 128, 8 segments × 16 = 128, its 3 by 2 band charged twice as cells, 12 / 4 = 3, and 4 vertical edges × 2 rows × 64 samples = 512 sample-edge visits, 512 / 2 = 256: 515.
    ['B, two overlapping rectangles, in the overlapping mode', 'B', 515],
  ] as const)(
    'charges a second fill of glyph %s its outline points, segments, cells and, in the overlapping mode only, sample-edge visits',
    (_, code, expected) => {
      // The two pages differ only in the render mode of the second string, which repeats the first at the same place: 0 fills it, 3 paints nothing.
      // The outline is read once for the first string, so the difference is what the second fill charges.
      const fill = (mode: number): LoadedDocument => glyphPage(`BT 1 0 0 rg /F1 10 Tf 2 2 Td (${code}) Tj ${String(mode)} Tr (${code}) Tj ET`);
      expect(charged(fill(0)) - charged(fill(3))).toBe(expected);
    },
  );
});

// Glyph A is the rectangle 0 to 400 by 0 to 200 units, 4 by 2 pixels at 10 points; `copies` As are shown in render mode 7 at (1, 2) and `step` points apart, by a character spacing of step − 4, and the blue fill after ET, which builds the text clip, lies outside it at the top left corner, or the text object is ended with no paint after it and the clip is never built.
const clipPage = (copies: number, step: number, paint: boolean): LoadedDocument =>
  pageDocument({
    content: `BT /F1 10 Tf 7 Tr ${String(step - 4)} Tc 1 2 Td (${'A'.repeat(copies)}) Tj ET${paint ? ' 0 0 1 rg 0 7 1 1 re f' : ''}`,
    fonts: '/F1 100 0 R',
    box: '0 0 120 8',
    objects: trueTypeFont(100, trueTypeProgram([{ advance: 500 }, trueTypeBox(400, [0, 0, 400, 200])], [[0x41, 1]]), '/FirstChar 65/LastChar 65/Widths[400]'),
  });

// What building the text clip of a page charges: the page with the paint that builds it, less the same page without one.
const clipCharge = (copies: number, step: number): number => charged(clipPage(copies, step, true)) - charged(clipPage(copies, step, false));

describe('text clip charges', () => {
  // From two As on one place, decided in the overlapping mode as a contour traced twice, each further A adds, while the clip is built: its outline's 4 points × 16 bytes, charged as the union of the boxes is measured and again as it is flattened, 128; its 4 flattened segments × 16 = 64; its 4 pieces placed in the sweep of the coverage mode test of the whole path, which decides it at the same step, 4; and its 2 vertical edges × 2 rows × 64 samples = 256 sample-edge visits, 256 / 2 = 128. The union of the boxes, and so the mask and the cells the scan sweeps, is the same: 324.
  it('charges each glyph of a text clip its outline points as the boxes are measured and as it is flattened, whether its outline was read or cached', () => {
    expect(clipCharge(3, 0) - clipCharge(2, 0)).toBe(324);
    expect(clipCharge(4, 0) - clipCharge(3, 0)).toBe(324);
  });

  // Two As 100 points apart instead of 50, apart in both and so decided in the accumulate mode by the same steps, span a union box 100 + 4 pixels wide instead of 54, 2 rows high: 50 × 2 = 100 more mask pixels, charged as cells once for the mask and once as the scan sweeps them, 200 / 4 = 50; the glyphs themselves cost the same.
  it('charges the pixels of the mask over the union of the glyph boxes', () => {
    expect(clipCharge(2, 100) - clipCharge(2, 50)).toBe(50);
  });
});

// The charge of drawing B a second time, in mode 0 rather than mode 3, on a page whose font F1 the objects give.
const secondDraw = (objects: ReadonlyArray<TestObject>): number => {
  const page = (mode: number): LoadedDocument =>
    pageDocument({ content: `BT 1 0 0 rg /F1 10 Tf 1 1 Td (B) Tj ${String(mode)} Tr (B) Tj ET`, fonts: '/F1 100 0 R', box: '0 0 13 7', objects });
  return charged(page(0)) - charged(page(3));
};

describe('glyph outline limits', () => {
  // Glyph 1 is a 200 by 300 box and glyph k + 1 places glyph k, so glyph 18 has 16 levels of composites below it and glyph 19 has 17.
  const chain = Array.from({ length: 18 }, (_, index): SyntheticGlyph => ({ advance: 300, components: [{ glyph: index + 1 }] }));
  const chainGlyphs = [{ advance: 500 }, trueTypeBox(300, [0, 0, 200, 300]), ...chain];

  it('draws a glyph whose outline nests 17 levels of composites as a box at every occurrence, with one warning naming the limit, and one of 16 levels as its outline', () => {
    // A selects glyph 18 and B glyph 19.
    const program = trueTypeProgram(chainGlyphs, [
      [0x41, 18],
      [0x42, 19],
    ]);
    // At 10 points A covers x 1 to 3 and y 1 to 4, rows 7 − 4 = 3 to 5.
    // Each B is a box its width 400 → 4 wide from the baseline to Ascent 500, y 1 to 6, rows 1 to 5, at x 4 and 8.
    const document = pageDocument({
      content: 'BT 1 0 0 rg /F1 10 Tf 1 1 Td (AB) Tj (B) Tj ET',
      fonts: '/F1 100 0 R',
      box: '0 0 13 7',
      objects: trueTypeFont(100, program, '/FirstChar 65/LastChar 66/Widths[300 400]', '/Ascent 500/Descent -100'),
    });
    const page = renderPage(document, 0, { size: PPI_72 });
    expect(page.warnings).toStrictEqual([warningMatching('paint-not-drawn', /drawn as a box/u, 'glyph-outline-depth')]);
    expect([...page.rgba]).toStrictEqual(
      grid('.............', '....KKKKKKKK.', '....KKKKKKKK.', '.RR.KKKKKKKK.', '.RR.KKKKKKKK.', '.RR.KKKKKKKK.', '.............'),
    );
  });

  // A second B, past the depth limit, is drawn as a box from the remembered refusal: it reads nothing and charges no outline points, so its draw costs what drawing the same box of a font with no program costs.
  it('charges a later draw of a glyph past a limit only for its box', () => {
    const program = trueTypeProgram(chainGlyphs, [[0x42, 19]]);
    const plain: ReadonlyArray<TestObject> = [
      {
        number: 100,
        body: '<</Type/Font/Subtype/TrueType/BaseFont/Plain/Encoding/WinAnsiEncoding/FirstChar 65/LastChar 66/Widths[300 400]/FontDescriptor 101 0 R>>',
      },
      { number: 101, body: '<</Type/FontDescriptor/FontName/Plain/Flags 32/Ascent 500/Descent -100>>' },
    ];
    expect(secondDraw(trueTypeFont(100, program, '/FirstChar 65/LastChar 66/Widths[300 400]', '/Ascent 500/Descent -100'))).toBe(secondDraw(plain));
  });

  it('warns once for two glyphs past a limit whose subjects agree in their first 256 characters, as under a direct font of a resource name of 119 bytes, and twice under one of 118', () => {
    // B selects glyph 19 and C glyph 20, which places it, both past the depth limit. The font written directly in the page's resources has the key direct:3.0: and its name in hexadecimal, so a glyph's subject glyph:direct:3.0:<name>#19 has 253 characters before the number sign under a name of 118 bytes, and its first 256 are those of no other glyph's, while under 119 they end at the number sign.
    const program = trueTypeProgram(
      [...chainGlyphs, { advance: 300, components: [{ glyph: 19 }] }],
      [
        [0x42, 19],
        [0x43, 20],
      ],
    );
    const [font, ...objects] = trueTypeFont(100, program, '/FirstChar 66/LastChar 67/Widths[400 400]', '/Ascent 500/Descent -100');
    const warned = (length: number): ReadonlyArray<unknown> => {
      const name = 'N'.repeat(length);
      const document = pageDocument({ content: `BT /${name} 10 Tf 1 1 Td (BC) Tj ET`, fonts: `/${name} ${font?.body ?? ''}`, box: '0 0 13 7', objects });
      return renderPage(document, 0, { size: PPI_72 }).warnings.map(warning => warning.kind);
    };
    expect([warned(118), warned(119)]).toStrictEqual([['paint-not-drawn', 'paint-not-drawn'], ['paint-not-drawn']]);
  });

  it('warns once for a glyph past a limit that three codes select through Differences, drawing each as a box', () => {
    // Differences names codes 1 to 3 B, which the (3, 1) subtable maps to glyph 19 (ISO 32000-1:2008, 9.6.6.4).
    // Each box is its width 400 → 4 wide from the baseline to Ascent 500, y 1 to 6, rows 1 to 5, at x 1, 5 and 9.
    const program = trueTypeProgram(chainGlyphs, [[0x42, 19]]);
    const document = pageDocument({
      content: 'BT 1 0 0 rg /F1 10 Tf 1 1 Td <010203> Tj ET',
      fonts: '/F1 100 0 R',
      box: '0 0 14 7',
      objects: [
        {
          number: 100,
          body: '<</Type/Font/Subtype/TrueType/BaseFont/TrueTest/Encoding<</BaseEncoding/WinAnsiEncoding/Differences[1/B/B/B]>>/FirstChar 1/LastChar 3/Widths[400 400 400]/FontDescriptor 101 0 R>>',
        },
        { number: 101, body: '<</Type/FontDescriptor/FontName/TrueTest/Flags 32/Ascent 500/Descent -100/FontFile2 102 0 R>>' },
        programObject(102, '', program),
      ],
    });
    const page = renderPage(document, 0, { size: PPI_72 });
    expect(page.warnings).toStrictEqual([warningMatching('paint-not-drawn', /drawn as a box/u, 'glyph-outline-depth')]);
    expect([...page.rgba]).toStrictEqual(grid('..............', ...Array.from({ length: 5 }, () => '.KKKKKKKKKKKK.'), '..............'));
  });

  it('draws a glyph past a limit as a box and another glyph whose code has the same value in a codespace of another length as its outline', () => {
    // The one-byte code <41> selects CID 19 and the two-byte code <0041>, also 65, CID 18; CIDToGIDMap Identity makes each CID its glyph index.
    // <41> is a box DW 400 → 4 wide from y 0 to 6, rows 1 to 6, at x 1; <0041> is glyph 1's box, 2 by 3 at x 5, y 1 to 4, rows 3 to 5.
    const program = trueTypeProgram(chainGlyphs, []);
    const document = pageDocument({
      content: 'BT 1 0 0 rg /F0 10 Tf 1 1 Td <410041> Tj ET',
      fonts: '/F0 100 0 R',
      box: '0 0 8 7',
      objects: [
        { number: 100, body: '<</Type/Font/Subtype/Type0/BaseFont/TrueTest/Encoding 104 0 R/DescendantFonts[101 0 R]>>' },
        {
          number: 101,
          body: '<</Type/Font/Subtype/CIDFontType2/BaseFont/TrueTest/CIDSystemInfo<</Registry(Adobe)/Ordering(Identity)/Supplement 0>>/FontDescriptor 102 0 R/DW 400/CIDToGIDMap/Identity>>',
        },
        { number: 102, body: '<</Type/FontDescriptor/FontName/TrueTest/Flags 4/Ascent 500/Descent -100/FontFile2 103 0 R>>' },
        programObject(103, '', program),
        {
          number: 104,
          body: streamBody('/Type/CMap', '2 begincodespacerange <41> <41> <0000> <00FF> endcodespacerange 2 begincidchar <41> 19 <0041> 18 endcidchar'),
        },
      ],
    });
    const page = renderPage(document, 0, { size: PPI_72 });
    expect(page.warnings).toStrictEqual([warningMatching('paint-not-drawn', /drawn as a box/u, 'glyph-outline-depth')]);
    expect([...page.rgba]).toStrictEqual(grid('........', '.KKKK...', '.KKKK...', '.KKKKRR.', '.KKKKRR.', '.KKKKRR.', '.KKKK...'));
  });
});

const range = (from: number, to: number): Array<number> => Array.from({ length: to - from }, (_, index) => from + index);
// How often rendering a page of 1,025 simple fonts, object 100 + i with descriptor 10,000 + i, each with no program, reads the descriptor of each font of `counted`, the fonts shown in the order `order` names, each by one glyph, in a document that keeps no parsed object, so that each entry made for a font reads its descriptor again.
const descriptorReads = (order: ReadonlyArray<number>, counted: ReadonlyArray<number>): Array<number> => {
  const reads = new Map<number, number>();
  const bytes = textPdfBytes({
    pages: [
      {
        content: `BT ${order.map(index => `/F${String(index)} 1 Tf (A) Tj`).join(' ')} ET`,
        resources: `/Font<<${Array.from({ length: 1025 }, (_, index) => `/F${String(index)} ${String(100 + index)} 0 R`).join('')}>>`,
        entries: '/CropBox[0 0 20 12]',
      },
    ],
    objects: Array.from({ length: 1025 }, (_, index) => [
      {
        number: 100 + index,
        body: `<</Type/Font/Subtype/Type1/BaseFont/Helvetica/FirstChar 65/LastChar 65/Widths[600]/FontDescriptor ${String(10_000 + index)} 0 R>>`,
      },
      { number: 10_000 + index, body: '<</Type/FontDescriptor/FontName/Helvetica/Flags 32/Ascent 800/Descent -200>>' },
    ]).flat(),
  });
  const document = loadDocument(bytes, {
    parsedObjectCacheBytes: 0,
    beforeRead: read => {
      if (read.kind === 'object') {
        reads.set(read.objectNumber, (reads.get(read.objectNumber) ?? 0) + 1);
      }
    },
  });
  renderPage(document, 0, { size: PPI_72 });
  return counted.map(index => reads.get(10_000 + index) ?? 0);
};

describe('the fonts a page keeps while it uses more than 1,024', () => {
  it('reads again the font used least recently, the first of two fonts used alternately and not the last, once 1,025 fonts have been used', () => {
    // F0, F1, F0 and F1 make F0 the least recently used; F2 to F1024 fill the 1,024 kept, and F1024 drops F0, so that F1 stays kept and F0 is read again at the end. F0's descriptor is read for the entry made again, and F1's, whose entry stays kept, only as its model is loaded and first drawn.
    const used = [0, 1, 0, 1, ...range(2, 1025), 1, 0];
    expect(descriptorReads(used, [0, 1])).toStrictEqual([3, 1]);
  });
});
