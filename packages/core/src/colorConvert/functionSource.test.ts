import type { TestObject } from '../testing/pdfBuilder.ts';

import { describe, expect, it } from 'vitest';

import fograBytes from '../../../../tests/fixtures/icc/fogra28l.icc?icc-bytes';
import srgbBytes from '../../../../tests/fixtures/icc/sRGB2014.icc?icc-bytes';
import { createBudget } from '../document/budget.ts';
import { loadDocument } from '../document/loadDocument.ts';
import { buildPdf, streamBody } from '../testing/pdfBuilder.ts';

import { convertToCmyk } from './convertToCmyk.ts';

const OPTIONS = { sourceRgbProfile: srgbBytes, outputProfile: fograBytes, outputIntent: { outputConditionIdentifier: 'FOGRA28' } } as const;

/** What converting a page with `resources` charges, where object 5 is a calculator function that gives three components from its inputs after running the word pair `0 pop` `repeats` times. */
const charged = (resources: string, objects: ReadonlyArray<TestObject>, repeats: number): number => {
  const inputs = resources.includes('/DeviceN') ? 2 : 1;
  const program = `{ ${'0 pop '.repeat(repeats)}${'pop '.repeat(inputs - 1)}dup dup }`;
  const document = loadDocument(
    buildPdf([
      {
        xref: 'classic',
        trailer: '/Root 1 0 R',
        objects: [
          { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
          { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
          { number: 3, body: `<</Type/Page/Parent 2 0 R/MediaBox[0 0 100 100]/Resources<<${resources}>>/Contents 4 0 R>>` },
          { number: 4, body: streamBody('', '/GS gs /Sh sh') },
          { number: 5, body: streamBody(`/FunctionType 4/Domain[${'0 1 '.repeat(inputs)}]/Range[0 1 0 1 0 1]`, program) },
          ...objects,
        ],
      },
    ]).bytes,
  );
  const budget = createBudget([document]);
  budget.run(() => convertToCmyk(document, OPTIONS));
  return budget.processedBytes.spent;
};

const AXIAL = '<</ShadingType 2/ColorSpace/DeviceRGB/Coords[0 0 1 0]/Function 5 0 R>>';
// A triangle whose vertices are each a flag, x, y and the input of the function, a byte each.
const MESH = '/ShadingType 4/ColorSpace/DeviceRGB/BitsPerCoordinate 8/BitsPerComponent 8/BitsPerFlag 8/Decode[0 1 0 1 0 1]/Function 5 0 R';
const TRIANGLE = '\u0000\u0000\u0000\u0000\u0000\u0001\u0000\u0040\u0000\u0000\u0001\u0080';
const MASK = '/Type/XObject/Subtype/Form/BBox[0 0 1 1]/Group<</S/Transparency/CS/DeviceRGB>>/Resources<</Shading<</Sh 7 0 R>>>>';

// ISO 32000-1:2008, 7.10.5: a function can run thousands of operators for each of its samples, which its file spells once.
describe('the functions that conversion samples', () => {
  // A one-input function is sampled at 2 points or more and at the midpoints between them, one of two inputs at 17 along each, and one in a luminosity mask at 256.
  it.each([
    { name: 'a Separation tint transform', resources: '/ColorSpace<</C[/Separation/A/DeviceRGB 5 0 R]>>', objects: [], samples: 256 + 255 },
    { name: 'a DeviceN tint transform', resources: '/ColorSpace<</C[/DeviceN[/A/B]/DeviceRGB 5 0 R]>>', objects: [], samples: 17 * 17 },
    { name: 'an axial shading', resources: `/Shading<</Sh ${AXIAL}>>`, objects: [], samples: 3 },
    { name: 'a mesh', resources: '/Shading<</Sh 6 0 R>>', objects: [{ number: 6, body: streamBody(MESH, TRIANGLE) }], samples: 256 + 255 },
    {
      name: 'a shading of a luminosity mask',
      resources: '/ExtGState<</GS<</SMask<</S/Luminosity/G 6 0 R>>>>>>',
      objects: [
        { number: 6, body: streamBody(MASK, '/Sh sh') },
        { number: 7, body: AXIAL },
      ],
      samples: 256,
    },
  ])('charge each sample of $name for the length of the program', ({ resources, objects, samples }) => {
    const [short, long] = [100, 1100].map(repeats => charged(resources, objects, repeats));
    // 1,000 more pairs are 6,000 more bytes, for each of which an evaluation charges three quarters of a byte.
    expect((long ?? 0) - (short ?? 0)).toBeGreaterThanOrEqual(samples * 4500);
  });
});
