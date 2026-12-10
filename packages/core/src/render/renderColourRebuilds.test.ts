import type { LoadOptions } from '../document/loadDocument.ts';
import type { TestObject } from '../testing/pdfBuilder.ts';
import type { RenderPageOptions } from './renderPage.ts';

import { describe, expect, it } from 'vitest';

import { createBudget } from '../document/budget.ts';
import { loadDocument } from '../document/loadDocument.ts';
import { streamBody } from '../testing/pdfBuilder.ts';
import { textPdfBytes } from '../testing/textPdf.ts';

import { renderPage } from './renderPage.ts';

const PPI_72 = { kind: 'resolution', pixelsPerInch: 72 } as const;
// Every page is 4 by 1 points, drawn at one pixel a point.
const CROP = '/CropBox[0 0 4 1]';

const zeros = (count: number): string => Array.from({ length: count }, () => '0').join(' ');

// Object 10 is a Separation space over DeviceRGB whose tint transform, object 11, is a Type 2 function holding `padding` more values in an entry the function reader ignores.
const spot = (padding: number): ReadonlyArray<TestObject> => [
  { number: 10, body: '[/Separation/Spot/DeviceRGB 11 0 R]' },
  { number: 11, body: `<</FunctionType 2/Domain[0 1]/C0[1 1 1]/C1[0.2 0.4 0.6]/N 1/Padding[${zeros(padding)}]>>` },
];

// What a second renderPage of the page charges, once the document has parsed every object the first read: the transform is built again for the second call, whose resolver keeps nothing from the first.
const second = (resources: string, content: string, objects: ReadonlyArray<TestObject>, padding: number): number => {
  const document = loadDocument(textPdfBytes({ pages: [{ content, resources, entries: CROP }], objects: [...spot(padding), ...objects] }));
  const budget = createBudget([document]);
  budget.run(() => renderPage(document, 0, { size: PPI_72 }));
  const first = budget.processedBytes.spent;
  budget.run(() => renderPage(document, 0, { size: PPI_72 }));
  return budget.processedBytes.spent - first;
};

describe('the build of a tint transform', () => {
  // An uncoloured tiling pattern.
  const pattern: TestObject = {
    number: 13,
    body: streamBody('/PatternType 1/PaintType 2/TilingType 1/BBox[0 0 1 1]/XStep 1/YStep 1/Resources<<>>', '0 0 1 1 re f'),
  };
  // An axial shading in the Separation space, whose Function, object 15, is another Type 2 function.
  const shading: ReadonlyArray<TestObject> = [
    { number: 14, body: '<</ShadingType 2/ColorSpace 10 0 R/Coords[0 0 4 0]/Function 15 0 R>>' },
    { number: 15, body: '<</FunctionType 2/Domain[0 1]/C0[0]/C1[1]/N 1>>' },
  ];

  const paints: ReadonlyArray<readonly [string, string, string, ReadonlyArray<TestObject>]> = [
    ['a fill', '/ColorSpace<</S 10 0 R>>', '/S cs 0.5 scn 0 0 4 1 re f', []],
    ['a stroke', '/ColorSpace<</S 10 0 R>>', '/S CS 0.5 SCN 0 0.5 m 4 0.5 l S', []],
    [
      'a fill through an uncoloured tiling pattern over the space',
      '/ColorSpace<</P[/Pattern 10 0 R]>>/Pattern<</T 13 0 R>>',
      '/P cs 0.5 /T scn 0 0 4 1 re f',
      [pattern],
    ],
    ['a shading painted with sh', '/Shading<</Sh 14 0 R>>', '/Sh sh', shading],
  ];

  it.each(paints)(
    'charges one byte for each value of the objects it reads for %s, whether or not the document has them parsed',
    (_paint, resources, content, objects) => {
      expect(second(resources, content, objects, 100) - second(resources, content, objects, 0)).toBe(100);
    },
  );
});

describe('a colour space refused for what it counts', () => {
  // At a keptStateScaleBytes of 524,288 four spaces are kept or remembered as refused, a Separation space's alternate among them, and one space may count 262,144 bytes; a cache of 64 bytes keeps no parsed object, so that each read of an object parses it again, which beforeRead sees.
  const OPTIONS = { size: PPI_72, keptStateScaleBytes: 524_288 } as const satisfies RenderPageOptions;
  // A stitching function of 85 Type 2 functions, whose 86 function objects count 264,192 bytes, past that bound.
  const stitching = `<</FunctionType 3/Domain[0 1]/Functions[${'<</FunctionType 2/Domain[0 1]/C0[1]/C1[0]/N 1>>'.repeat(85)}]/Bounds[${Array.from({ length: 84 }, (_, bound) => String((bound + 1) / 85)).join(' ')}]/Encode[${'0 1 '.repeat(85)}]>>`;
  // Object 20 + n, a Separation space over DeviceGray whose tint transform is object 60 + n, such a function.
  const spaces = (count: number): ReadonlyArray<TestObject> =>
    Array.from({ length: count }, (_, index) => [
      { number: 20 + index, body: `[/Separation/S${String(index)}/DeviceGray ${String(60 + index)} 0 R]` },
      { number: 60 + index, body: stitching },
    ]).flat();

  // How many times the page reads object 20, the first space, and object 60, its tint transform, from its source, and what it warns of.
  const reads = (resources: string, content: string, objects: ReadonlyArray<TestObject>) => {
    const read: Array<number> = [];
    const load: LoadOptions = {
      parsedObjectCacheBytes: 64,
      beforeRead: event => {
        if (event.kind === 'object') {
          read.push(event.objectNumber);
        }
      },
    };
    const document = loadDocument(textPdfBytes({ pages: [{ content, resources, entries: CROP }], objects }), load);
    const page = renderPage(document, 0, OPTIONS);
    return {
      space: read.filter(number => number === 20).length,
      transform: read.filter(number => number === 60).length,
      warnings: page.warnings.map(warning => `${warning.kind}:${warning.reason ?? ''} ${warning.detail}`),
    };
  };

  const pattern: TestObject = {
    number: 13,
    body: streamBody('/PatternType 1/PaintType 2/TilingType 1/BBox[0 0 1 1]/XStep 1/YStep 1/Resources<<>>', '0 0 1 1 re f'),
  };

  it('is not built again when a later paint reads it again through its reference after the document parsed it again', () => {
    expect(reads('/ColorSpace<</R 20 0 R>>', '/R cs 0.5 scn 0 0 1 1 re f /R cs 0.5 scn 2 0 1 1 re f', spaces(1))).toStrictEqual({
      space: 2,
      transform: 1,
      warnings: ['colour-space-unreadable:color-space-bytes colour space /R (20 0 R): the colour space counts more than 262144 bytes'],
    });
  });

  it('is found refused by its object where a later paint gives no reference, as a shading painted with sh does', () => {
    const shading: TestObject = {
      number: 14,
      body: `<</ShadingType 2/ColorSpace 20 0 R/Coords[0 0 4 0]/Function<</FunctionType 2/Domain[0 1]/C0[0]/C1[1]/N 1>>>>`,
    };
    const document = loadDocument(
      textPdfBytes({
        pages: [{ content: '/R cs 0.5 scn 0 0 1 1 re f /Sh sh', resources: '/ColorSpace<</R 20 0 R>>/Shading<</Sh 14 0 R>>', entries: CROP }],
        objects: [...spaces(1), shading],
      }),
    );
    expect(renderPage(document, 0, OPTIONS).warnings.map(warning => `${warning.kind}:${warning.reason ?? ''} ${warning.detail}`)).toStrictEqual([
      'colour-space-unreadable:color-space-bytes colour space /R (20 0 R): the colour space counts more than 262144 bytes',
    ]);
  });

  it.each([
    ['an Indexed space', '/ColorSpace<</I 12 0 R>>', '/I cs 0 sc 0 0 1 1 re f /I cs 0 sc 2 0 1 1 re f', [{ number: 12, body: '[/Indexed 20 0 R 0 <00>]' }]],
    [
      'a Pattern space',
      '/ColorSpace<</P 12 0 R>>/Pattern<</T 13 0 R>>',
      '/P cs 0.5 /T scn 0 0 1 1 re f /P cs 0.5 /T scn 2 0 1 1 re f',
      [{ number: 12, body: '[/Pattern 20 0 R]' }, pattern],
    ],
  ])('is not built again when %s over it is read again after the document parsed both again', (_space, resources, content, objects) => {
    expect(reads(resources, content, [...spaces(1), ...objects]).transform).toBe(1);
  });

  it('is built again through a Pattern space parsed again at each paint only once that space, kept again each time, fills the kept spaces and drops the refusal', () => {
    // The first paint keeps DeviceGray, the refusal and the Pattern space; each later paint keeps the Pattern space again under its new object, and every second one drops them all first, so that the uncoloured pattern's own resolution of the underlying space builds it again.
    const paint = '/P cs 0.5 /T scn 0 0 1 1 re f ';
    expect(
      reads('/ColorSpace<</P 12 0 R>>/Pattern<</T 13 0 R>>', paint.repeat(6), [...spaces(1), { number: 12, body: '[/Pattern 20 0 R]' }, pattern]).transform,
    ).toBe(3);
  });

  // How many times the page builds the tint transform of the first of `count` such spaces when it paints in each in turn and then in the first again.
  const builds = (count: number): number => {
    const names = Array.from({ length: count }, (_, index) => `/S${String(index)} ${String(20 + index)} 0 R`).join('');
    const content = [...Array.from({ length: count }, (_, index) => index), 0].map(index => `/S${String(index)} cs 0.5 scn 0 0 1 1 re f`).join(' ');
    return reads(`/ColorSpace<<${names}>>`, content, spaces(count)).transform;
  };

  it('is remembered among the spaces kept, so that a page painting in more refused spaces than are kept builds the first again', () => {
    // DeviceGray, kept as the alternate, and three refused spaces are four; a fourth refused space drops them all.
    expect([builds(3), builds(4)]).toStrictEqual([1, 2]);
  });
});
