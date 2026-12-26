import type { TestObject } from '../../testing/pdfBuilder.ts';
import type { RenderMemory } from '../renderMemory.ts';
import type { RenderedPage, RenderPageOptions } from '../renderPage.ts';

import { describe, expect, it } from 'vitest';

import { createBudget } from '../../document/budget.ts';
import { loadDocument } from '../../document/loadDocument.ts';
import { streamBody } from '../../testing/pdfBuilder.ts';
import { textPdfBytes } from '../../testing/textPdf.ts';
import { renderPageObserved } from '../renderPage.ts';

const WIDTH = 100;
const HEIGHT = 70;

// A lattice-form mesh of `side` by `side` vertices over the page, each colour component a byte that varies from vertex to vertex; `repeats` copies of its data follow one another, so that a longer mesh draws its first copy again over itself.
const latticeData = (side: number, repeats: number): Array<number> =>
  Array.from({ length: side * side * repeats }, (_, index) => {
    const row = Math.floor(index / side) % side;
    const column = index % side;
    return [
      Math.round((column * WIDTH) / (side - 1)),
      Math.round((row * HEIGHT) / (side - 1)),
      (column * 53 + row * 7) % 256,
      (column * 11 + row * 91) % 256,
      (column * 29 + row * 37) % 256,
    ];
  }).flat();

const MESH = '/ColorSpace/DeviceRGB/BitsPerCoordinate 8/BitsPerComponent 8/BitsPerFlag 8/Decode[0 255 0 255 0 1 0 1 0 1]';
const lattice = (side: number, repeats: number): string =>
  streamBody(`/ShadingType 5/VerticesPerRow ${String(side)}${MESH}`, String.fromCodePoint(...latticeData(side, repeats)));

interface Drawn extends RenderedPage {
  readonly charged: number;
  readonly held: number;
  readonly peak: number;
}

// The page of 100 by 70 pixels drawn with `content`, /S being the mesh `body`, /P its shading pattern, /G a transparency group over the whole page and /D a form that paints the mesh with sh eight times, its DeviceRGB being a CalRGB space, with what the call charged and what its render memory held after it and at most.
const draw = (body: string, content: string, options: RenderPageOptions = {}): Drawn => {
  const objects: ReadonlyArray<TestObject> = [
    { number: 10, body: '<</PatternType 2/Shading 11 0 R>>' },
    { number: 11, body },
    { number: 12, body: streamBody(`/Type/XObject/Subtype/Form/BBox[0 0 ${String(WIDTH)} ${String(HEIGHT)}]/Group<</S/Transparency/I true>>`, '0 0 1 1 re f') },
    {
      number: 13,
      body: streamBody(
        `/Type/XObject/Subtype/Form/BBox[0 0 ${String(WIDTH)} ${String(HEIGHT)}]/Resources<</Shading<</S 11 0 R>>/ColorSpace<</DefaultRGB[/CalRGB<</WhitePoint[0.95 1 1.09]/Gamma[3 3 3]>>]>>>>`,
        'q 10 10 20 20 re W n /S sh Q '.repeat(8),
      ),
    },
  ];
  const document = loadDocument(
    textPdfBytes({
      pages: [
        {
          mediaBox: `0 0 ${String(WIDTH)} ${String(HEIGHT)}`,
          resources: '/Shading<</S 11 0 R>>/Pattern<</P 10 0 R>>/XObject<</G 12 0 R/D 13 0 R>>',
          content: `/Pattern cs /P scn ${content}`,
        },
      ],
      objects,
    }),
  );
  const budget = createBudget([document]);
  const memories: Array<RenderMemory> = [];
  const page = budget.run(() =>
    renderPageObserved(document, 0, { size: { kind: 'resolution', pixelsPerInch: 72 }, ...options }, memory => {
      memories.push(memory);
    }),
  );
  return { ...page, charged: budget.processedBytes.spent, held: memories[0]?.usedBytes ?? -1, peak: memories[0]?.peakBytes ?? -1 };
};

// `count` fills of 5 by 5 points, each its own paint, ten to a row 7 points high, all lines of one length.
const fills = (count: number): string =>
  Array.from({ length: count }, (_, index) => `${String((index % 10) * 10 + 0.5)} ${String(Math.floor(index / 10) * 7 + 0.5)} 5 5 re f `).join('');

// What one more fill charges once 20 are drawn: the 24th beside the 23rd, whose lines are as long.
const oneMore = (body: string, options?: RenderPageOptions): number => draw(body, fills(24), options).charged - draw(body, fills(23), options).charged;

describe('a mesh painted again and again', () => {
  it('charges a paint after the first few nothing for reading the mesh, however long it is', () => {
    expect(oneMore(lattice(20, 1))).toBe(oneMore(lattice(20, 8)));
  });

  it('draws the colours each paint would alone', () => {
    // At 14,000 bytes the colours of the whole page, 28,000 bytes, are never made, and each paint reads the mesh.
    const body = lattice(20, 1);
    const alone = draw(body, fills(60), { maxRenderBytes: 14_000 });
    const together = draw(body, fills(60));
    expect(together.warnings).toStrictEqual([]);
    expect({ rgba: together.rgba, warnings: together.warnings }).toStrictEqual({ rgba: alone.rgba, warnings: alone.warnings });
    expect([alone.peak <= 14_000, together.peak >= 28_000]).toStrictEqual([true, true]);
  });

  it('tells the mesh placed by another matrix, or painted without its Background, from the one it keeps', () => {
    // sh places the mesh by the CTM, at half its size here, and draws no Background; the pattern places it at its own size, over its Background.
    const body = streamBody(`/ShadingType 5/VerticesPerRow 20/Background[0 1 0]${MESH}`, String.fromCodePoint(...latticeData(20, 1)));
    const halves = 'q 0.5 0 0 0.5 0 0 cm 20 20 30 30 re W n /S sh Q '.repeat(8);
    const corners = '99 69 1 1 re f '.repeat(8);
    const whole = 'q 60 50 20 20 re W n /S sh Q '.repeat(8);
    const mixed = `${fills(24)}${halves}${corners}${whole}${fills(24)}`;
    expect(draw(body, mixed).rgba).toStrictEqual(draw(body, mixed, { maxRenderBytes: 14_000 }).rgba);
  });

  it('tells the mesh painted in the DefaultRGB space of a form from the one it keeps for the page', () => {
    // ISO 32000-1:2008, 8.6.5.6: the DefaultRGB of the form's own Resources stands for the DeviceRGB of the mesh there, and the page has none.
    const onPage = 'q 60 10 20 20 re W n /S sh Q '.repeat(8);
    const mixed = `${onPage}/D Do q 35 40 20 20 re W n /S sh Q`;
    const alone = draw(lattice(20, 1), mixed, { maxRenderBytes: 14_000 });
    const together = draw(lattice(20, 1), mixed);
    expect({ rgba: together.rgba, warnings: together.warnings }).toStrictEqual({ rgba: alone.rgba, warnings: [] });
    expect([alone.peak <= 14_000, together.peak >= 28_000]).toStrictEqual([true, true]);
  });

  it('gives the bytes of the colours it keeps to a transparency group that needs them, and holds none after the call', () => {
    // The group is granted its buffer with 13 × 7,000 + 2,312 = 93,312 bytes free, which 100,000 leave only without the 28,000 of the mesh's colours.
    const page = draw(lattice(20, 1), `${fills(24)}/G Do ${fills(24)}`, { maxRenderBytes: 100_000 });
    expect(page.warnings).toStrictEqual([]);
    expect(page.held).toBe(0);
    expect(page.rgba).toStrictEqual(draw(lattice(20, 1), `${fills(24)}/G Do ${fills(24)}`).rgba);
  });
});

const TRIANGLE_THEN_FLAG_3 = [0, 0, 0, 0, 0, 0, 0, 50, 0, 0, 0, 0, 0, 0, 50, 0, 0, 0, 3, 0, 0, 0, 0, 0] as const;

// A free-form mesh of `count` vertices at one point and a triangle after them, which ends in a vertex whose edge flag is 3, which no mesh takes.
const broken = (count: number): string =>
  streamBody(`/ShadingType 4${MESH}`, String.fromCodePoint(...Array.from({ length: count }, () => [0, 10, 10, 1, 2, 3]).flat(), ...TRIANGLE_THEN_FLAG_3));

// A free-form mesh of `count` vertices behind ASCIIHexDecode.
const packed = (count: number): string => streamBody(`/ShadingType 4/Filter/ASCIIHexDecode${MESH}`, '00'.repeat(count * 6));

describe('a mesh that cannot be drawn, painted again and again', () => {
  it('charges a paint after the first nothing for a mesh whose data no reader accepts, and warns of each paint', () => {
    expect(oneMore(broken(30))).toBe(oneMore(broken(300)));
    expect(draw(broken(30), fills(3)).warnings.map(({ kind }) => kind)).toStrictEqual(['paint-not-drawn', 'paint-not-drawn', 'paint-not-drawn']);
  });

  it('charges a paint after the first nothing for decoding a mesh whose data maxRenderBytes cannot hold', () => {
    const options = { maxRenderBytes: 2000 };
    expect(oneMore(packed(400), options)).toBe(oneMore(packed(800), options));
    expect(draw(packed(400), fills(1), options).warnings.map(({ kind, reason }) => ({ kind, reason }))).toStrictEqual([
      { kind: 'paint-not-drawn', reason: 'max-render-bytes' },
    ]);
  });
});
