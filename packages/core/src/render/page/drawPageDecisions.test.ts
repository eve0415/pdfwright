import type { TestObject } from '../../testing/pdfBuilder.ts';
import type { RenderMemory } from '../renderMemory.ts';
import type { RenderedPage } from '../renderPage.ts';

import { describe, expect, it } from 'vitest';

import { loadDocument } from '../../document/loadDocument.ts';
import { streamBody } from '../../testing/pdfBuilder.ts';
import { syntheticTrueType } from '../../testing/syntheticTrueType.ts';
import { textPdfBytes } from '../../testing/textPdf.ts';
import { renderPage, renderPageObserved } from '../renderPage.ts';

const PPI_72 = { kind: 'resolution', pixelsPerInch: 72 } as const;

// A page 10 by 6 points drawn at one pixel a point, so device row r covers the page's y from 5 - r to 6 - r.
const render = (content: string, resources: string, objects: ReadonlyArray<TestObject>): RenderedPage =>
  renderPage(loadDocument(textPdfBytes({ pages: [{ content, resources, entries: '/CropBox[0 0 10 6]' }], objects })), 0, { size: PPI_72 });

const SYMBOLS = new Map<string, readonly [number, number, number]>([
  ['.', [255, 255, 255]],
  ['R', [255, 0, 0]],
  ['G', [0, 255, 0]],
  ['r', [255, 127, 127]],
  // Black at coverage c over paper is 255 - c in each channel: a quarter is 255 - 64 = 191, a half is 255 - 128 = 127 and three quarters is 255 - 191 = 64.
  ['a', [191, 191, 191]],
  ['h', [127, 127, 127]],
  ['d', [64, 64, 64]],
  ['q', [159, 159, 159]],
  ['D', [32, 32, 32]],
]);

// The whole page as rows of symbols, each pixel written as the symbol of its opaque colour, else as its four bytes.
const rowsOf = (page: RenderedPage): Array<string> =>
  Array.from({ length: page.height }, (_, y) =>
    Array.from({ length: page.width }, (_, x) => {
      const pixel = [...page.rgba.subarray((y * page.width + x) * 4, (y * page.width + x) * 4 + 4)];
      const found = [...SYMBOLS].find(([, colour]) => pixel[3] === 255 && colour.every((value, index) => value === pixel[index]));
      return found === undefined ? `[${pixel.join(',')}]` : found[0];
    }).join(''),
  );

const hex = (bytes: Uint8Array): string => `${[...bytes].map(byte => byte.toString(16).padStart(2, '0')).join('')}>`;

// A square glyph of 1,000 units at 1,000 units per em, the one glyph of an embedded TrueType font that WinAnsiEncoding names `A`.
const squareFont = (): Array<TestObject> => {
  const program = syntheticTrueType({
    name: 'Test',
    glyphs: [{ advance: 500 }, { advance: 1000, box: [0, 0, 1000, 1000] }],
    characters: [[0x41, 1]],
    unitsPerEm: 1000,
  });
  return [
    {
      number: 100,
      body: '<</Type/Font/Subtype/TrueType/BaseFont/TrueTest/Encoding/WinAnsiEncoding/FirstChar 65/LastChar 65/Widths[1000]/FontDescriptor 101 0 R>>',
    },
    { number: 101, body: '<</Type/FontDescriptor/FontName/TrueTest/Flags 32/Ascent 800/Descent -200/FontFile2 102 0 R>>' },
    { number: 102, body: streamBody('/Filter/ASCIIHexDecode', hex(program)) },
  ];
};

describe('a RangeError that is not a GeometryError', () => {
  it('ends the call when a paint meets it, rather than skipping the paint', () => {
    // The clip the fill is drawn under holds the bytes of the glyph in F1 when fontProvider is asked for the program of F2, and releases them here, so the clip gives back more bytes than are reserved while the fill is drawn. Nothing else of the page reserves any, so only the fill meets the error.
    const memories: Array<RenderMemory> = [];
    const fontProvider = (): undefined => {
      const memory = memories.at(-1);
      memory?.release(memory.usedBytes);
      return undefined;
    };
    const content = 'BT 7 Tr 1 1 Td /F1 2 Tf (A) Tj /F2 2 Tf (A) Tj ET 1 0 0 rg 0 0 10 6 re f';
    const resources = '/Font<</F1 100 0 R/F2<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>>>';
    const document = loadDocument(textPdfBytes({ pages: [{ content, resources, entries: '/CropBox[0 0 10 6]' }], objects: squareFont() }));
    expect(() =>
      renderPageObserved(document, 0, { size: PPI_72, fontProvider }, memory => {
        memories.push(memory);
      }),
    ).toThrow(RangeError);
  });
});

describe('a tiling pattern inside a soft mask group', () => {
  it('leaves the rest of the mask group off the page, so that only the masked paint draws, through the mask', () => {
    // The mask group fills a 4 by 4 square with a tiling pattern and then the whole page green; the pattern cell's end must not let the green reach the page.
    // The red rectangle 1 4 2 2 is columns 1 and 2 of rows 0 and 1.
    const cell: TestObject = {
      number: 102,
      body: streamBody('/PatternType 1/PaintType 1/TilingType 1/BBox[0 0 2 2]/XStep 2/YStep 2/Resources<<>>', '0 0 1 1 re f'),
    };
    const mask: TestObject = {
      number: 101,
      body: streamBody(
        '/Type/XObject/Subtype/Form/BBox[0 0 10 6]/Group<</S/Transparency/CS/DeviceGray>>/Resources<</Pattern<</P 102 0 R>>>>',
        '/Pattern cs /P scn 0 0 4 4 re f 0 1 0 rg 0 0 10 6 re f',
      ),
    };
    const page = render('/Sm gs 1 0 0 rg 1 4 2 2 re f', '/ExtGState<</Sm<</SMask<</S/Luminosity/G 101 0 R>>>>>>', [mask, cell]);
    // The green drawn last covers the mask group, so the mask is its luminosity everywhere, ⌊(59 × 255 + 50) / 100⌋ = 150 (ISO 32000-1:2008, 11.5.3), and the red is drawn at 150 of 255 over white: green and blue 255 - 150 = 105.
    const masked = '[255,105,105,255]';
    expect(rowsOf(page)).toStrictEqual([`.${masked}${masked}.......`, `.${masked}${masked}.......`, '..........', '..........', '..........', '..........']);
  });
});

describe('the inverse of the current matrix', () => {
  it('strokes a glyph under a rotation with a translation as the rotated outline', () => {
    // A 1,000 unit square glyph at 4 points is the user square 0 to 4; 0 1 -1 0 8 1 cm maps user (x, y) to page (8 - y, x + 1), so it is x 4 to 8 and y 1 to 5, and its one unit wide stroke covers 0.5 either side of the outline.
    // That is x 3.5 to 4.5 and 7.5 to 8.5 and y 0.5 to 1.5 and 4.5 to 5.5, which from the top of the page, row r covering y from 5 - r to 6 - r, is rows 0.5 to 1.5 and 4.5 to 5.5.
    // A pixel the ring covers by a half is 255 - 128 = 127, by a quarter 255 - 64 = 191, and by three quarters 255 - 191 = 64: (4, 1) has the half of column 4 and a quarter of what is left of row 1.
    // The inner pixels, columns 5 and 6 of rows 2 and 3, are paper.
    const page = render('0 1 -1 0 8 1 cm BT /F1 4 Tf 1 Tr 0 0 Td (A) Tj ET', '/Font<</F1 100 0 R>>', squareFont());
    expect(page.warnings).toStrictEqual([]);
    expect(rowsOf(page)).toStrictEqual(['...ahhhha.', '...hdhhdh.', '...hh..hh.', '...hh..hh.', '...hdhhdh.', '...ahhhha.']);
  });

  it('strokes a glyph under a scale with a translation as the scaled outline', () => {
    // 2 0 0 3 1 1 cm maps the 1 by 1 user square to x 1 to 3 and y 1 to 4, and the 0.5 wide stroke, a quarter of a unit either side, to 0.5 in x and 0.75 in y: the outer edge is x 0.5 to 3.5 and y 0.25 to 4.75, the inner edge x 1.5 to 2.5 and y 1.75 to 3.25.
    // Row r covers y from 5 - r to 6 - r: rows 1 and 5 are covered over three quarters of their height, rows 2 and 4 wholly less the hole's quarter, and row 3 wholly less the hole.
    // Columns 0 and 3 are half covered across, columns 1 and 2 wholly less the hole's half width.
    // Row 1: 0.5 × 0.75 = 0.375 of 255 is 95.625, 96 and 255 - 96 = 159 at the sides, and 0.75 is 191 and 64 in the middle.
    // Row 2: 0.5 is 128 and 127 at the sides, and 1 - 0.5 × 0.25 = 0.875 is 223 and 32 in the middle; row 3 is 0.5 across.
    const page = render('2 0 0 3 1 1 cm 0.5 w BT /F1 1 Tf 1 Tr 0 0 Td (A) Tj ET', '/Font<</F1 100 0 R>>', squareFont());
    expect(page.warnings).toStrictEqual([]);
    expect(rowsOf(page)).toStrictEqual(['..........', 'qddq......', 'hDDh......', 'hhhh......', 'hDDh......', 'qddq......']);
  });
});

describe('sh', () => {
  it('paints the shading at the constant alpha, within the clip', () => {
    // ca 0.5 is round(0.5 × 255) = round(127.5) = 128 of 255, so red over paper is (255, 255 - 128, 255 - 128) = (255, 127, 127).
    const page = render(
      '/Half gs 1 4 2 2 re W n /S1 sh',
      '/ExtGState<</Half<</ca 0.5>>>>/Shading<</S1<</ShadingType 2/ColorSpace/DeviceRGB/Coords[0 0 10 0]/Function<</FunctionType 2/Domain[0 1]/C0[1 0 0]/C1[1 0 0]/N 1>>>>>>',
      [],
    );
    expect(page.warnings).toStrictEqual([]);
    expect(rowsOf(page)).toStrictEqual(['.rr.......', '.rr.......', '..........', '..........', '..........', '..........']);
  });
});
