import type { TestObject } from '../../testing/pdfBuilder.ts';
import type { RenderMemory } from '../renderMemory.ts';
import type { RenderedPage, RenderPageOptions } from '../renderPage.ts';

import { describe, expect, it } from 'vitest';

import { loadDocument } from '../../document/loadDocument.ts';
import { ResourceLimitError } from '../../error/resourceLimitError.ts';
import { streamBody } from '../../testing/pdfBuilder.ts';
import { textPdfBytes } from '../../testing/textPdf.ts';
import { renderPage, renderPageObserved } from '../renderPage.ts';

const PPI_72 = { kind: 'resolution', pixelsPerInch: 72 } as const;
type Rgba = readonly [number, number, number, number];
const WHITE: Rgba = [255, 255, 255, 255];
const RED: Rgba = [255, 0, 0, 255];
const BLUE: Rgba = [0, 0, 255, 255];
const GREEN: Rgba = [0, 255, 0, 255];

// A page of `width` by `height` points drawn at 72 pixels per inch, so that each point is a pixel and page y runs up from the last row.
const drawn = (
  width: number,
  height: number,
  resources: string,
  content: string,
  objects: ReadonlyArray<TestObject>,
  options: RenderPageOptions = {},
): RenderedPage =>
  renderPage(loadDocument(textPdfBytes({ pages: [{ mediaBox: `0 0 ${String(width)} ${String(height)}`, resources, content }], objects })), 0, {
    size: PPI_72,
    ...options,
  });

// Each pixel of a page as its RGBA, rows top to bottom.
const pixels = (page: RenderedPage): Array<Rgba> =>
  Array.from({ length: page.width * page.height }, (_, pixel) => {
    const [red = 0, green = 0, blue = 0, alpha = 0] = page.rgba.subarray(pixel * 4, pixel * 4 + 4);
    return [red, green, blue, alpha] as const;
  });

// The expected pixels of a page of `width` by `height` pixels, each from its centre in page space.
const expectedPixels = (width: number, height: number, at: (x: number, y: number) => Rgba): Array<Rgba> =>
  Array.from({ length: width * height }, (_, pixel) => at((pixel % width) + 0.5, height - Math.floor(pixel / width) - 0.5));

// `value` modulo `period`, from 0 up to `period`.
const wrapped = (value: number, period: number): number => value - period * Math.floor(value / period);

// A tiling pattern stream of PaintType `paintType` with the entries `entries` and the cell content `cell`.
const tiling = (number: number, paintType: 1 | 2, entries: string, cell: string): TestObject => ({
  number,
  body: streamBody(`/PatternType 1/PaintType ${String(paintType)}/TilingType 1/Resources<<>>${entries}`, cell),
});

describe('coloured tiling patterns', () => {
  it('replicates the cell at XStep and YStep through the pattern matrix, leaving the gaps between cells unpainted, wherever the CTM of the fill places it', () => {
    // ISO 32000-1:2008, 8.7.3.1: the cell, BBox [0 0 3 2], red over u 0 to 2 and blue over u 2 to 3, repeats every 4 along u and every 3 along v; under Matrix [1 0 0 1 1 0] page x is u + 1. The fill is made under a CTM that scales by 2, which does not move the pattern (8.7.2).
    const page = drawn(12, 6, '/Pattern<</P 10 0 R>>', '/Pattern cs /P scn 2 0 0 2 0 0 cm 0 0 6 3 re f', [
      tiling(10, 1, '/BBox[0 0 3 2]/XStep 4/YStep 3/Matrix[1 0 0 1 1 0]', '1 0 0 rg 0 0 2 2 re f 0 0 1 rg 2 0 1 2 re f'),
    ]);
    expect(pixels(page)).toStrictEqual(
      expectedPixels(12, 6, (x, y) => {
        const u = wrapped(x - 1, 4);
        const v = wrapped(y, 3);
        if (v > 2) {
          return WHITE;
        }
        return u < 2 ? RED : u < 3 ? BLUE : WHITE;
      }),
    );
    expect(page.warnings).toStrictEqual([]);
  });
});

describe('placing and repeating the cell', () => {
  it.each([
    ['along XStep', 8, 1, '/BBox[0 0 3 1]/XStep 2/YStep 1', '1 0 0 rg 0 0 1 1 re f 0 0 1 rg 2 0 1 1 re f', (x: number) => (wrapped(x, 2) < 1 ? RED : WHITE)],
    [
      'along YStep',
      1,
      8,
      '/BBox[0 0 1 3]/YStep 2/XStep 1',
      '1 0 0 rg 0 0 1 1 re f 0 0 1 rg 0 2 1 1 re f',
      (_x: number, y: number) => (wrapped(y, 2) < 1 ? RED : WHITE),
    ],
  ] as const)('paints overlapping cells %s in order, a later cell over an earlier one', (_axis, width, height, entries, cell, at) => {
    // The BBox is wider than the step, so the blue square of each cell lies under the red square of the next: cells are painted from left to right and from bottom to top, as the documentation states, so the red one is drawn over it, and the step between them stays empty.
    const page = drawn(width, height, '/Pattern<</P 10 0 R>>', `/Pattern cs /P scn 0 0 ${String(width)} ${String(height)} re f`, [
      tiling(10, 1, entries, cell),
    ]);
    expect(pixels(page)).toStrictEqual(expectedPixels(width, height, at));
    expect(page.warnings).toStrictEqual([]);
  });

  it('repeats the cell along the axes of a rotated pattern matrix', () => {
    // Matrix [0 1 −1 0 0 0] maps pattern (u, v) to page (−v, u): the cell, red over u 0 to 1 and blue over u 1 to 2 of v 0 to 1, repeats every 3 along page y and every 2 along page x.
    const page = drawn(6, 6, '/Pattern<</P 10 0 R>>', '/Pattern cs /P scn 0 0 6 6 re f', [
      tiling(10, 1, '/BBox[0 0 2 1]/XStep 3/YStep 2/Matrix[0 1 -1 0 0 0]', '1 0 0 rg 0 0 1 1 re f 0 0 1 rg 1 0 1 1 re f'),
    ]);
    expect(pixels(page)).toStrictEqual(
      expectedPixels(6, 6, (x, y) => {
        const u = wrapped(y, 3);
        const v = wrapped(-x, 2);
        if (v > 1) {
          return WHITE;
        }
        return u < 1 ? RED : u < 2 ? BLUE : WHITE;
      }),
    );
  });

  it('spaces cells by a whole number of device pixels, stretching the cell to the nearest', () => {
    // ISO 32000-1:2008, Table 75, TilingType 1: XStep 2.5 is drawn 3 pixels apart, the cell stretched by 3 / 2.5, so its red square, 2.5 / 3 wide, fills exactly the first pixel of every 3.
    const page = drawn(9, 1, '/Pattern<</P 10 0 R>>', '/Pattern cs /P scn 0 0 9 1 re f', [
      tiling(10, 1, '/BBox[0 0 2.5 1]/XStep 2.5/YStep 1', `1 0 0 rg 0 0 ${String(2.5 / 3)} 1 re f`),
    ]);
    expect(pixels(page)).toStrictEqual(expectedPixels(9, 1, x => (wrapped(x, 3) < 1 ? RED : WHITE)));
  });

  it.each([
    ['XStep and YStep 2.4 at 72 pixels per inch, 2.4 pixels', 2, '2.4', 72, true],
    ['XStep and YStep 2 at 72 pixels per inch, 2 pixels', 2, '2', 72, false],
    ['XStep and YStep 7.2 at 150 pixels per inch, 15 pixels', 2, '7.2', 150, false],
    ['XStep and YStep 2.4 at 72 pixels per inch under TilingType 1', 1, '2.4', 72, false],
  ] as const)(
    'warns that a TilingType 2 cell is stretched to whole pixel steps only where its step is not whole pixels: %s',
    (_case, type, step, pixelsPerInch, warns) => {
      // ISO 32000-1:2008, Table 75: TilingType 2 "shall not be distorted", while TilingType 1 is distorted to space its cells by whole device pixels.
      const page = drawn(
        12,
        1,
        '/Pattern<</P 10 0 R>>',
        '/Pattern cs /P scn 0 0 12 1 re f',
        [
          {
            number: 10,
            body: streamBody(
              `/PatternType 1/PaintType 1/TilingType ${String(type)}/BBox[0 0 1 1]/XStep ${step}/YStep ${step}/Resources<<>>`,
              '1 0 0 rg 0 0 1 1 re f',
            ),
          },
        ],
        { size: { kind: 'resolution', pixelsPerInch } },
      );
      expect(page.warnings).toStrictEqual(
        warns
          ? [
              {
                kind: 'pattern-approximated',
                detail:
                  'the tiling pattern /P (10 0 R) has TilingType 2 and is drawn with its cell stretched so that its XStep and YStep take whole device pixels, as TilingType 1 is',
              },
            ]
          : [],
      );
    },
  );

  it('draws a cell whose TilingType cannot be read as one whose TilingType is not 2', () => {
    // TilingType decides only whether a stretched cell is warned of, so a reference to an object that cannot be parsed leaves the cell drawn: red over the first pixel of every 2.
    const page = drawn(4, 1, '/Pattern<</P 10 0 R>>', '/Pattern cs /P scn 0 0 4 1 re f', [
      { number: 10, body: streamBody('/PatternType 1/PaintType 1/TilingType 20 0 R/BBox[0 0 1 1]/XStep 2/YStep 1/Resources<<>>', '1 0 0 rg 0 0 1 1 re f') },
      { number: 20, body: '<</Unclosed' },
    ]);
    expect(pixels(page)).toStrictEqual(expectedPixels(4, 1, x => (wrapped(x, 2) < 1 ? RED : WHITE)));
    expect(page.warnings).toStrictEqual([]);
  });

  it("draws a tiling pattern a cell fills with inside that cell, placed by the cell's own space", () => {
    // ISO 32000-1:2008, 8.7.3.1: the inner pattern's parent content stream is the outer cell, so it repeats every 2 from the cell's origin: red over u 0 to 1 of the outer cell's bottom row.
    const page = drawn(8, 4, '/Pattern<</P 10 0 R>>', '/Pattern cs /P scn 0 0 8 4 re f', [
      tiling(10, 1, '/BBox[0 0 4 2]/XStep 4/YStep 2/Matrix[1 0 0 1 1 0]/Resources<</Pattern<</Q 11 0 R>>>>', '/Pattern cs /Q scn 0 0 4 1 re f'),
      tiling(11, 1, '/BBox[0 0 2 1]/XStep 2/YStep 1', '1 0 0 rg 0 0 1 1 re f'),
    ]);
    expect(pixels(page)).toStrictEqual(expectedPixels(8, 4, (x, y) => (wrapped(y, 2) < 1 && wrapped(x - 1, 2) < 1 ? RED : WHITE)));
    expect(page.warnings).toStrictEqual([]);
  });

  it('draws a stroke with the cell of its own pattern, not the one the fill space chose before it', () => {
    // B with a fill whose uncoloured pattern's underlying space cannot be read, which paints nothing, and a stroke 1 wide in a pattern whose cell is red: the content interpreter draws the fill's cell, which paints nothing, first, then the stroke's.
    const page = drawn(4, 3, '/Pattern<</P 10 0 R/Q 11 0 R>>/ColorSpace<</V[/Pattern/Missing]>>', '1 w /Pattern CS /P SCN /V cs 1 /Q scn 0.5 0.5 3 2 re B', [
      tiling(10, 1, '/BBox[0 0 1 1]/XStep 1/YStep 1', '1 0 0 rg 0 0 1 1 re f'),
      tiling(11, 2, '/BBox[0 0 1 1]/XStep 1/YStep 1', '0 0 1 1 re f'),
    ]);
    expect(pixels(page)).toStrictEqual(expectedPixels(4, 3, (x, y) => (y === 1.5 && x > 1 && x < 3 ? WHITE : RED)));
  });

  it('composites the cell under the blend mode of the paint that draws it', () => {
    // ISO 32000-1:2008, 11.6.7: the cell's result is composited with the paint's blend mode: red Multiply green is black, where Normal would leave red.
    const page = drawn(6, 1, '/Pattern<</P 10 0 R>>/ExtGState<</M<</BM/Multiply>>>>', '0 1 0 rg 0 0 6 1 re f /M gs /Pattern cs /P scn 0 0 6 1 re f', [
      tiling(10, 1, '/BBox[0 0 1 1]/XStep 2/YStep 1', '1 0 0 rg 0 0 1 1 re f'),
    ]);
    expect(pixels(page)).toStrictEqual(expectedPixels(6, 1, x => (wrapped(x, 2) < 1 ? [0, 0, 0, 255] : GREEN)));
    expect(page.warnings).toStrictEqual([]);
  });

  it('blends a paint inside a coloured cell with the cell alone, warning that the cell is drawn as an isolated group', () => {
    // ISO 32000-1:2008, 11.6.7 makes the cell a non-isolated group, so red Multiply the green below the paint would be black; the tile starts transparent, so the red is drawn as it is.
    const page = drawn(2, 1, '/Pattern<</P 10 0 R>>', '0 1 0 rg 0 0 2 1 re f /Pattern cs /P scn 0 0 2 1 re f', [
      tiling(10, 1, '/BBox[0 0 1 1]/XStep 2/YStep 1/Resources<</ExtGState<</M<</BM/Multiply>>>>>>', '/M gs 1 0 0 rg 0 0 1 1 re f'),
    ]);
    expect(pixels(page)).toStrictEqual([RED, GREEN]);
    expect(page.warnings).toStrictEqual([
      {
        kind: 'transparency-approximated',
        detail:
          "the tiling pattern /P (10 0 R) has its cell drawn as an isolated group, so what is blended inside it under a blend mode other than Normal is blended with the cell's own content alone, not with what lies under the paint",
      },
    ]);
  });

  it.each([
    ['inside an isolated group in a coloured cell', 1, '/XObject<</G 11 0 R>>/ExtGState<</M<</BM/Multiply>>>>', '/G Do', [0, 0, 255, 255]],
    ['in an uncoloured cell, whose tile keeps shapes alone', 2, '/ExtGState<</M<</BM/Multiply>>>>', '/M gs 0 0 1 1 re f', RED],
  ] as const)('raises no warning for a blend mode %s', (_case, paintType, resources, cell, colour) => {
    // ISO 32000-1:2008, 11.4.5: the isolated group's blue Multiply its own transparent backdrop is blue, as the cell drawn non-isolated would give; an uncoloured cell's shapes take the colour scn gave, red, whatever blend mode drew them.
    const page = drawn(2, 1, '/Pattern<</P 10 0 R>>/ColorSpace<</U[/Pattern/DeviceRGB]>>', '0 1 0 rg 0 0 2 1 re f /U cs 1 0 0 /P scn 0 0 2 1 re f', [
      tiling(10, paintType, `/BBox[0 0 1 1]/XStep 2/YStep 1/Resources<<${resources}>>`, cell),
      {
        number: 11,
        body: streamBody(
          '/Type/XObject/Subtype/Form/BBox[0 0 1 1]/Group<</S/Transparency/I true>>/Resources<</ExtGState<</M<</BM/Multiply>>>>>>',
          '/M gs 0 0 1 rg 0 0 1 1 re f',
        ),
      },
    ]);
    expect(pixels(page)).toStrictEqual([colour, GREEN]);
    expect(page.warnings).toStrictEqual([]);
  });

  it("composites the cell at the alpha of the paint that draws it, as a fill in the cell's colour at that alpha is", () => {
    // ISO 32000-1:2008, 11.6.7: the cell is composited at the paint's alpha constant, 0.5, over green.
    const cell = drawn(1, 1, '/Pattern<</P 10 0 R>>/ExtGState<</H<</ca 0.5>>>>', '0 1 0 rg 0 0 1 1 re f /H gs /Pattern cs /P scn 0 0 1 1 re f', [
      tiling(10, 1, '/BBox[0 0 1 1]/XStep 1/YStep 1', '1 0 0 rg 0 0 1 1 re f'),
    ]);
    const twin = drawn(1, 1, '/ExtGState<</H<</ca 0.5>>>>', '0 1 0 rg 0 0 1 1 re f /H gs 1 0 0 rg 0 0 1 1 re f', []);
    expect([...cell.rgba]).toStrictEqual([...twin.rgba]);
    expect([...cell.rgba]).not.toStrictEqual([255, 0, 0, 255]);
  });

  it('draws nothing for a cell whose BBox has no area', () => {
    const page = drawn(4, 1, '/Pattern<</P 10 0 R>>', '0 1 0 rg 0 0 4 1 re f /Pattern cs /P scn 0 0 4 1 re f', [
      tiling(10, 1, '/BBox[0 0 0 1]/XStep 2/YStep 1', '1 0 0 rg 0 0 1 1 re f'),
    ]);
    expect(pixels(page)).toStrictEqual(expectedPixels(4, 1, () => GREEN));
    expect(page.warnings).toStrictEqual([]);
  });
});

describe('tiling patterns drawn in one flat colour', () => {
  const GREY: Rgba = [128, 128, 128, 255];

  it.each([
    ['its XStep is 0', '/BBox[0 0 1 1]/XStep 0/YStep 1', 'its BBox is not four numbers or its XStep or YStep is not a number other than 0'],
    ['its BBox is not four numbers', '/BBox[0 0 1]/XStep 1/YStep 1', 'its BBox is not four numbers or its XStep or YStep is not a number other than 0'],
    ['its matrix is singular', '/BBox[0 0 1 1]/XStep 1/YStep 1/Matrix[1 0 0 0 0 0]', 'its matrix maps its cell to no area'],
  ])('draws a coloured pattern in grey, warning that its cell cannot be tiled, where %s', (_case, entries, why) => {
    const page = drawn(2, 1, '/Pattern<</P 10 0 R>>', '/Pattern cs /P scn 0 0 2 1 re f', [tiling(10, 1, entries, '1 0 0 rg 0 0 1 1 re f')]);
    expect(pixels(page)).toStrictEqual([GREY, GREY]);
    expect(page.warnings).toStrictEqual([{ kind: 'pattern-approximated', detail: `the tiling pattern /P (10 0 R) is drawn in one flat colour, since ${why}` }]);
  });

  it('draws a pattern whose cell the content interpreter does not draw, one that is not a stream, in its flat colour', () => {
    const page = drawn(2, 1, '/Pattern<</P 10 0 R>>', '/Pattern cs /P scn 0 0 2 1 re f', [
      { number: 10, body: '<</PatternType 1/PaintType 1/TilingType 1/BBox[0 0 1 1]/XStep 1/YStep 1/Resources<<>>>>' },
    ]);
    expect(pixels(page)).toStrictEqual([GREY, GREY]);
    expect(page.warnings).toStrictEqual([
      { kind: 'pattern-approximated', detail: 'the tiling pattern /P (10 0 R) is drawn in one flat colour, since its cell is not drawn' },
    ]);
  });

  it('draws the fill of a path filled and stroked with a pattern as one object in its flat colour', () => {
    // ISO 32000-1:2008, 11.7.4.4: B composites the fill and the stroke as one object, each in one colour; the stroke, 0.5 wide inside the page edge, leaves the middle pixel to the fill.
    const page = drawn(3, 3, '/Pattern<</P 10 0 R>>', '/Pattern cs /P scn 0 0 1 RG 0.5 w 0.25 0.25 2.5 2.5 re B', [
      tiling(10, 1, '/BBox[0 0 1 1]/XStep 1/YStep 1', '1 0 0 rg 0 0 1 1 re f'),
    ]);
    expect(pixels(page)[4]).toStrictEqual(GREY);
    expect(page.warnings).toStrictEqual([
      {
        kind: 'pattern-approximated',
        detail: 'the tiling pattern /P (10 0 R) is drawn in one flat colour where a path is filled and stroked with it as one object',
      },
    ]);
  });
});

describe('the part of a cell a tile holds', () => {
  // A cell of 1200 by 1200 repeated every 10, whose copies overlap along both axes, so that its tile holds the whole BBox, 1,440,000 pixels, whose charge passes maxProcessedBytes 100,000.
  const heavy = [tiling(10, 1, '/BBox[0 0 1200 1200]/XStep 10/YStep 10', '1 0 0 rg 0 0 1200 1200 re f')];
  const heavyPage = (content: string): RenderedPage =>
    drawn(20, 20, '/Pattern<</P 10 0 R>>/ExtGState<</Z<</ca 0>>>>', `0 0 1 rg 0 0 20 20 re f /Pattern cs /P scn ${content}`, heavy, {
      maxProcessedBytes: 100_000,
    });

  it('makes the tile of a paint that reaches pixels on the page, which passes maxProcessedBytes here', () => {
    expect(() => heavyPage('0 0 10 10 re f')).toThrow(expect.objectContaining({ reason: 'max-processed-bytes' }));
  });

  it.each([
    ['at ca 0', '/Z gs 0 0 10 10 re f'],
    ['beyond the page', '-50 -50 10 10 re f'],
    ['clipped to no pixel of the page', '-50 -50 10 10 re W n 0 0 10 10 re f'],
  ])('makes no tile for a fill %s, which no colour it takes can show', (_case, content) => {
    const page = heavyPage(content);
    expect(pixels(page)).toStrictEqual(expectedPixels(20, 20, () => BLUE));
    expect(page.warnings).toStrictEqual([]);
  });

  it.each([
    ['past the right of the page', '1000000 0 5 5 re f'],
    ['past the bottom of the page', '0 -1000000 5 5 re f'],
    ['past the left of the page', '-1000000 0 5 5 re f'],
  ])('draws nothing of a fill whose device box lies beyond 2^53 pixels %s, and goes on with the page', (_case, path) => {
    const page = heavyPage(`q 1000000 0 0 1000000 0 0 cm 1000000 0 0 1000000 0 0 cm ${path} Q 1 0 0 rg 0 0 2 2 re f`);
    expect(pixels(page)).toStrictEqual(expectedPixels(20, 20, (x, y) => (x < 2 && y < 2 ? RED : BLUE)));
    expect(page.warnings).toStrictEqual([]);
  });

  it('holds only the part of a cell the paint reaches, so that a cell larger than maxRenderBytes allows is drawn where the page shows less of it', () => {
    // The cell, 3000 by 3000 and blue with a red rectangle at u 1000 to 1050, v 1000 to 1100, is placed by Matrix [1 0 0 1 −1000 −1000], so the page of 100 by 100 shows u 1000 to 1100 of one copy; its whole tile, 36,000,000 bytes, would pass the default maxRenderBytes.
    const page = drawn(100, 100, '/Pattern<</P 10 0 R>>', '/Pattern cs /P scn 0 0 100 100 re f', [
      tiling(10, 1, '/BBox[0 0 3000 3000]/XStep 3000/YStep 3000/Matrix[1 0 0 1 -1000 -1000]', '0 0 1 rg 0 0 3000 3000 re f 1 0 0 rg 1000 1000 50 100 re f'),
    ]);
    expect(pixels(page)).toStrictEqual(expectedPixels(100, 100, x => (x < 50 ? RED : BLUE)));
    expect(page.warnings).toStrictEqual([]);
  });

  it('holds only the part of a large cell the paint reaches where its BBox is as wide as its step and neither is a whole number of pixels', () => {
    // The step 9008.5 takes 9009 pixels, and so does the BBox, 8982.6 + 25.9 wide, whatever its product with 9009 / 9008.5 rounds to; the whole tile would pass the default maxRenderBytes.
    const page = drawn(100, 100, '/Pattern<</P 10 0 R>>', '/Pattern cs /P scn 0 0 100 100 re f', [
      tiling(10, 1, '/BBox[-25.9 -25.9 8982.6 8982.6]/XStep 9008.5/YStep 9008.5', '1 0 0 rg -30 -30 9100 9100 re f'),
    ]);
    expect(pixels(page)).toStrictEqual(expectedPixels(100, 100, () => RED));
    expect(page.warnings).toStrictEqual([]);
  });

  it('holds the part of the cell the paint reaches along an axis its copies do not overlap along, and the whole along one they overlap along', () => {
    // The cell, red over u 0 to 1 and blue over u 2 to 3, repeats every 2 along u, overlapping, and every 200 along v, which Matrix [1 0 0 1 0 −50] places so that the page shows v 50 to 60 of each copy: the red of each copy lies over the blue of the one before.
    const page = drawn(8, 10, '/Pattern<</P 10 0 R>>', '/Pattern cs /P scn 0 0 8 10 re f', [
      tiling(10, 1, '/BBox[0 0 3 100]/XStep 2/YStep 200/Matrix[1 0 0 1 0 -50]', '1 0 0 rg 0 0 1 100 re f 0 0 1 rg 2 0 1 100 re f'),
    ]);
    expect(pixels(page)).toStrictEqual(expectedPixels(8, 10, x => (wrapped(x, 2) < 1 ? RED : WHITE)));
    expect(page.warnings).toStrictEqual([]);
  });

  it('holds the whole cell along an axis its copies overlap along even where the paint reaches less than one period', () => {
    // The page's one pixel, u 0 to 1 of the cell drawn from 0, is empty in that copy and blue in the copy before, drawn from −2, whose u 2 to 3 lies there.
    const page = drawn(1, 1, '/Pattern<</P 10 0 R>>', '/Pattern cs /P scn 0 0 1 1 re f', [
      tiling(10, 1, '/BBox[0 0 3 1]/XStep 2/YStep 1', '0 0 1 rg 2 0 1 1 re f'),
    ]);
    expect(pixels(page)).toStrictEqual([BLUE]);
  });
});

describe('the render memory a tile reserves', () => {
  // The tile of the 2 by 2 BBox, 4 bytes a pixel and a record of 1,024 bytes, is granted only with 9 bytes a pixel and 1,288 bytes still free beside it: 16 + 1,024 + 36 + 1,288 = 2,364 bytes, the page's own buffer being bounded by maxPixels instead.
  const content = '0 1 0 rg 0 0 8 4 re f /Pattern cs /P scn 0 0 8 4 re f';
  const objects = [tiling(10, 1, '/BBox[0 0 2 2]/XStep 4/YStep 4', '1 0 0 rg 0 0 2 2 re f')];
  // A page of 400 by 400 pixels filled through a cell of 1 by 100, red over v 0 to 30, blue over v 30 to 80 and empty above.
  const whole = (maxRenderBytes: number) =>
    drawn(
      400,
      400,
      '/Pattern<</P 10 0 R>>',
      '/Pattern cs /P scn 0 0 400 400 re f',
      [tiling(10, 1, '/BBox[0 0 1 100]/XStep 1/YStep 100', '1 0 0 rg 0 0 1 30 re f 0 0 1 rg 0 30 1 50 re f')],
      { maxRenderBytes },
    );
  // The warnings a render under `maxHeldBytes` gives, and whether each says the tile would pass maxHeldBytes.
  const kinds = (maxHeldBytes: number) =>
    drawn(8, 4, '/Pattern<</P 10 0 R>>', content, objects, { maxHeldBytes }).warnings.map(({ kind, detail, reason }) => ({
      kind,
      reason,
      tile: detail.endsWith('its tile would pass maxHeldBytes'),
    }));

  it('draws the cell where the tile fits maxRenderBytes, and the pattern flat one byte under', () => {
    const fits = drawn(8, 4, '/Pattern<</P 10 0 R>>', content, objects, { maxRenderBytes: 2364 });
    const refused = drawn(8, 4, '/Pattern<</P 10 0 R>>', content, objects, { maxRenderBytes: 2363 });
    expect(fits.warnings).toStrictEqual([]);
    expect(pixels(fits)).toStrictEqual(expectedPixels(8, 4, (x, y) => (wrapped(x, 4) < 2 && wrapped(y, 4) < 2 ? RED : GREEN)));
    expect(refused.warnings).toStrictEqual([
      {
        kind: 'pattern-approximated',
        detail: 'the tiling pattern /P (10 0 R) is drawn in one flat colour, since its tile would pass maxRenderBytes',
        reason: 'max-render-bytes',
      },
    ]);
    expect(pixels(refused)[0]).toStrictEqual([128, 128, 128, 255]);
  });

  it('reserves the colours a paint takes from its tile for a strip of the band at a time, and draws each strip in its place', () => {
    // The tile of 1 by 100 pixels holds 400 bytes and its record 1,024, the coverage of the page of 400 by 400 pixels 160,000, and the colours of the 40 rows of 400 pixels that 16,384 pixels hold 64,000; the 100 rows of a cell are no whole number of strips.
    const page = whole(225_424);
    expect(page.warnings).toStrictEqual([]);
    expect(pixels(page)).toStrictEqual(
      expectedPixels(400, 400, (_x, y) => {
        const v = wrapped(y, 100);
        return v < 30 ? RED : v < 80 ? BLUE : WHITE;
      }),
    );
    expect(whole(225_423).warnings.map(({ kind, reason }) => ({ kind, reason }))).toStrictEqual([{ kind: 'paint-not-drawn', reason: 'max-render-bytes' }]);
  });

  it('grants the tile at the least maxHeldBytes that holds it beside what the call holds, and draws the pattern flat one byte under, naming maxHeldBytes', () => {
    // At 2,668 the tile is granted and the fill inside the cell, which needs more, is skipped.
    expect([kinds(2668), kinds(2667)]).toStrictEqual([
      [{ kind: 'paint-not-drawn', reason: 'max-held-bytes', tile: false }],
      [{ kind: 'pattern-approximated', reason: 'max-held-bytes', tile: true }],
    ]);
  });

  it('folds the copies of an overlapping cell at the least maxHeldBytes that holds the fold beside what the call keeps, and draws the pattern flat one byte under, naming maxHeldBytes', () => {
    // The cell, 400 by 1 repeated every 399, holds an axial shading clipped to one pixel. Its Function's outputs and their sRGB, kept for the call once evaluated, stay held after the ledger refuses the shading's own paint, which needs more, so that folding its copies, 4 bytes for each of 399 pixels, is granted at 20,165 and refused at 20,164, where the tile was granted. The paint through the tile, and the flat colour in its place, are skipped at both.
    const shading = '/Shading<</S<</ShadingType 2/ColorSpace/DeviceRGB/Coords[0 0 400 0]/Function<</FunctionType 2/Domain[0 1]/C0[1 0 0]/C1[0 0 1]/N 1>>>>>>';
    const folded = (maxHeldBytes: number) =>
      drawn(
        800,
        1,
        '/Pattern<</P 10 0 R>>',
        '0 1 0 rg 0 0 800 1 re f /Pattern cs /P scn 0 0 800 1 re f',
        [tiling(10, 1, `/Resources<<${shading}>>/BBox[0 0 400 1]/XStep 399/YStep 1`, '0 0 1 1 re W n /S sh')],
        {
          maxHeldBytes,
        },
      ).warnings.map(({ kind, detail, reason }) => ({ kind, reason, tile: detail.endsWith('its tile would pass maxHeldBytes') }));
    expect([folded(20_165), folded(20_164)]).toStrictEqual([
      [
        { kind: 'paint-not-drawn', reason: 'max-held-bytes', tile: false },
        { kind: 'paint-not-drawn', reason: 'max-held-bytes', tile: false },
      ],
      [
        { kind: 'paint-not-drawn', reason: 'max-held-bytes', tile: false },
        { kind: 'pattern-approximated', reason: 'max-held-bytes', tile: true },
        { kind: 'paint-not-drawn', reason: 'max-held-bytes', tile: false },
      ],
    ]);
  });
});

describe('a page ended inside a cell', () => {
  it('releases the tile and the buffer of the group the cell draws, so that nothing stays reserved once the call throws', () => {
    // The page's four operations select the pattern and fill with it; the cell's gs and Do begin a transparency group at ca 0.5, whose buffer the tile's frames reserve, and the group's second fill passes maxOperations 8.
    const bytes = textPdfBytes({
      pages: [{ mediaBox: '0 0 8 4', resources: '/Pattern<</P 10 0 R>>', content: '/Pattern cs /P scn 0 0 8 4 re f' }],
      objects: [
        tiling(10, 1, '/BBox[0 0 4 4]/XStep 4/YStep 4/Resources<</ExtGState<</H<</ca 0.5>>>>/XObject<</G 11 0 R>>>>', '/H gs /G Do'),
        { number: 11, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 4 4]/Group<</S/Transparency>>', '0 0 2 2 re f 2 2 2 2 re f') },
      ],
    });
    const memories: Array<RenderMemory> = [];
    const render = (maxOperations: number): RenderedPage =>
      renderPageObserved(loadDocument(bytes), 0, { size: PPI_72, maxOperations }, memory => {
        memories.push(memory);
      });
    expect(() => render(8)).toThrow(expect.objectContaining({ reason: 'max-operations' }));
    expect(() => render(8)).toThrow(ResourceLimitError);
    expect(render(10).warnings).toStrictEqual([]);
    expect(memories.map(memory => memory.usedBytes)).toStrictEqual([0, 0, 0]);
  });

  it('releases the tile of a pattern painted inside the cell beside the tile of the cell, so that nothing stays reserved once the call throws', () => {
    // The page fills with P in four operations, P's cell fills with Q in four more, and Q's cell fills twice in four, so that maxOperations 10 ends the call inside Q's cell, whose tile P's cell holds.
    const bytes = textPdfBytes({
      pages: [{ mediaBox: '0 0 8 4', resources: '/Pattern<</P 10 0 R>>', content: '/Pattern cs /P scn 0 0 8 4 re f' }],
      objects: [
        tiling(10, 1, '/BBox[0 0 4 4]/XStep 4/YStep 4/Resources<</Pattern<</Q 11 0 R>>>>', '/Pattern cs /Q scn 0 0 4 4 re f'),
        tiling(11, 1, '/BBox[0 0 2 2]/XStep 2/YStep 2', '0 0 1 1 re f 1 1 1 1 re f'),
      ],
    });
    const memories: Array<RenderMemory> = [];
    const render = (maxOperations: number): RenderedPage =>
      renderPageObserved(loadDocument(bytes), 0, { size: PPI_72, maxOperations }, memory => {
        memories.push(memory);
      });
    expect(() => render(10)).toThrow(expect.objectContaining({ reason: 'max-operations' }));
    expect(render(12).warnings).toStrictEqual([]);
    expect(memories.map(memory => memory.usedBytes)).toStrictEqual([0, 0]);
  });
});

describe('uncoloured tiling patterns', () => {
  it("paints the cell's shapes in the colour scn gave, ignoring the cell's own colour operators, with the gaps unpainted", () => {
    // ISO 32000-1:2008, 8.7.3.3: an uncoloured cell's colour operators are ignored, and its shapes are painted in the colour scn gives in the underlying space, blue.
    const page = drawn(8, 4, '/Pattern<</P 10 0 R>>/ColorSpace<</U[/Pattern/DeviceRGB]>>', '0 1 0 rg 0 0 8 4 re f /U cs 0 0 1 /P scn 0 0 8 4 re f', [
      tiling(10, 2, '/BBox[0 0 2 2]/XStep 3/YStep 2', '1 0 0 rg 0 0 1 1 re f 0 1 2 1 re f'),
    ]);
    expect(pixels(page)).toStrictEqual(
      expectedPixels(8, 4, (x, y) => {
        const u = wrapped(x, 3);
        const v = wrapped(y, 2);
        return (v < 1 && u < 1) || (v > 1 && u < 2) ? BLUE : GREEN;
      }),
    );
    expect(page.warnings).toStrictEqual([]);
  });

  it("paints the cell's shapes in the colour scn gave converted where scn gave it, through that stream's Default space", () => {
    // ISO 32000-1:2008, 8.6.5.6 and 8.7.3.3: the page's DefaultRGB, a CalRGB space whose Matrix exchanges red and blue, converts the colour scn gives in the underlying DeviceRGB, as it converts the fill beside it, and the cell's own Resources name no Default space.
    const calibrated = '[/CalRGB<</WhitePoint[0.9505 1 1.089]/Matrix[0.1805 0.0722 0.9505 0.3576 0.7152 0.1192 0.4124 0.2126 0.0193]>>]';
    const page = drawn(
      2,
      1,
      `/Pattern<</P 10 0 R>>/ColorSpace<</DefaultRGB ${calibrated}/U[/Pattern/DeviceRGB]>>`,
      '/U cs 0 0 1 /P scn 0 0 1 1 re f 0 0 1 rg 1 0 1 1 re f',
      [tiling(10, 2, '/BBox[0 0 1 1]/XStep 1/YStep 1', '0 0 1 1 re f')],
    );
    const [patterned, filled] = pixels(page);
    expect(patterned).toStrictEqual(filled);
    expect(filled).not.toStrictEqual(BLUE);
  });

  it("paints a stencil mask in the cell as its shape alone, resolving no colour through the cell's own Default space", () => {
    // ISO 32000-1:2008, 8.7.3.3: the cell's DefaultGray is an ICCBased space with no profile stream, which a grey resolved in the cell would warn of; the mask's sample 0, its left half, is painted in the grey scn gave, as the fill of x 6 to 7 beside the pattern paints it, and its right half not.
    const page = drawn(
      7,
      1,
      '/Pattern<</P 10 0 R>>/ColorSpace<</U[/Pattern/DeviceGray]>>',
      '0 1 0 rg 0 0 7 1 re f /U cs 0.5 /P scn 0 0 6 1 re f 0.5 g 6 0 1 1 re f',
      [
        tiling(
          10,
          2,
          '/BBox[0 0 2 1]/XStep 3/YStep 1/Resources<</ColorSpace<</DefaultGray[/ICCBased 11 0 R]>>>>',
          'q 2 0 0 1 0 0 cm BI /W 2 /H 1 /IM true /BPC 1 ID @ EI Q',
        ),
        { number: 11, body: '<</N 1>>' },
      ],
    );
    const grey = pixels(page)[6] ?? WHITE;
    expect(grey).not.toStrictEqual(GREEN);
    expect(pixels(page)).toStrictEqual(expectedPixels(7, 1, x => (x > 6 || wrapped(x, 3) < 1 ? grey : GREEN)));
    expect(page.warnings).toStrictEqual([]);
  });
});

describe('omitColorants', () => {
  it("decides each paint in a coloured cell on its own, leaving out a fill in a named Separation and drawing the cell's other fill", () => {
    // The cell fills u 0 to 1 in the Separation Spot, red at tint 1, and u 1 to 2 in DeviceRGB blue; with Spot left out only the blue column of each cell is drawn.
    const objects = [
      tiling(10, 1, '/BBox[0 0 2 1]/XStep 3/YStep 1/Resources<</ColorSpace<</S 11 0 R>>>>', '/S cs 1 scn 0 0 1 1 re f 0 0 1 rg 1 0 1 1 re f'),
      { number: 11, body: '[/Separation/Spot/DeviceRGB<</FunctionType 2/Domain[0 1]/C0[1 1 1]/C1[1 0 0]/N 1>>]' },
    ];
    const content = '0 1 0 rg 0 0 9 2 re f /Pattern cs /P scn 0 0 9 2 re f';
    const left = drawn(9, 2, '/Pattern<</P 10 0 R>>', content, objects, { omitColorants: ['Spot'] });
    const whole = drawn(9, 2, '/Pattern<</P 10 0 R>>', content, objects);
    const column =
      (spot: Rgba) =>
      (x: number): Rgba => {
        const u = wrapped(x, 3);
        return u < 1 ? spot : u < 2 ? BLUE : GREEN;
      };
    expect(pixels(left)).toStrictEqual(expectedPixels(9, 2, column(GREEN)));
    expect(pixels(whole)).toStrictEqual(expectedPixels(9, 2, column(RED)));
    expect([left.warnings, whole.warnings]).toStrictEqual([[], []]);
  });
});
