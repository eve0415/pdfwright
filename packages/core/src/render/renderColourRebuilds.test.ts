import type { TestObject } from '../testing/pdfBuilder.ts';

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
