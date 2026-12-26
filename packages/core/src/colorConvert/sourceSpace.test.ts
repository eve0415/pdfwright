import type { TestObject } from '../testing/pdfBuilder.ts';

import { describe, expect, it } from 'vitest';

import fograBytes from '../../../../tests/fixtures/icc/fogra28l.icc?icc-bytes';
import srgbBytes from '../../../../tests/fixtures/icc/sRGB2014.icc?icc-bytes';
import { createBudget } from '../document/budget.ts';
import { loadDocument } from '../document/loadDocument.ts';
import { parseIccProfile } from '../icc/iccProfile.ts';
import { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import { pdfReference } from '../object/pdfObject.ts';
import { inOperation } from '../testing/inOperation.ts';
import { buildPdf, latin1Text, streamBody } from '../testing/pdfBuilder.ts';

import { convertToCmyk } from './convertToCmyk.ts';
import { resolveSourceSpace } from './sourceSpace.ts';

const OPTIONS = { sourceRgbProfile: srgbBytes, outputProfile: fograBytes, outputIntent: { outputConditionIdentifier: 'FOGRA28' } } as const;
// An RGB profile that ends in 100,000 bytes that no tag uses, which its header counts (ICC.1:2022, 7.2.2).
const PADDING = 100_000;
const padded = (() => {
  const bytes = new Uint8Array(srgbBytes.length + PADDING);
  bytes.set(srgbBytes);
  new DataView(bytes.buffer).setUint32(0, bytes.length);
  return latin1Text(bytes);
})();

/** What converting a page with `content` and `resources` charges, where object 5 is the profile. */
const charged = (resources: string, content: string, objects: ReadonlyArray<TestObject>): number => {
  const document = loadDocument(
    buildPdf([
      {
        xref: 'classic',
        trailer: '/Root 1 0 R',
        objects: [
          { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
          { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
          { number: 3, body: `<</Type/Page/Parent 2 0 R/MediaBox[0 0 100 100]/Resources<<${resources}>>/Contents 4 0 R>>` },
          { number: 4, body: streamBody('', content) },
          { number: 5, body: streamBody('/N 3', padded) },
          ...objects,
        ],
      },
    ]).bytes,
  );
  const budget = createBudget([document]);
  budget.run(() => convertToCmyk(document, OPTIONS));
  return budget.processedBytes.spent;
};

const ICC = '[/ICCBased 5 0 R]';
const RAMP = '<</FunctionType 2/Domain[0 1]/C0[1 1 1]/C1[1 1 1]/N 1>>';
const names = (count: number, entry: (index: number) => string): string =>
  Array.from({ length: count }, (_, index) => `/N${String(index)} ${entry(index)}`).join(' ');
const reference = (index: number): string => `${String(10 + index)} 0 R`;
const numbered = (count: number, body: string): ReadonlyArray<TestObject> => Array.from({ length: count }, (_, index) => ({ number: 10 + index, body }));

// ISO 32000-1:2008, 8.6.5.5: any number of colour spaces can name one profile stream, which a page selects, or an object names, in a few bytes.
describe('a profile that many spaces name', () => {
  it.each<{ name: string; resources: (count: number) => string; content?: (count: number) => string; objects?: (count: number) => ReadonlyArray<TestObject> }>([
    { name: 'cs operators of a page', resources: () => `/ColorSpace<</C ${ICC}>>`, content: count => '/C cs 1 0 0 sc '.repeat(count) },
    { name: 'inline images of a page', resources: () => `/ColorSpace<</C ${ICC}>>`, content: count => 'BI /W 1 /H 1 /BPC 8 /CS /C ID abc EI '.repeat(count) },
    { name: 'Indexed spaces', resources: count => `/ColorSpace<<${names(count, () => `[/Indexed ${ICC} 0<FF0000>]`)}>>` },
    {
      name: 'images',
      resources: count => `/XObject<<${names(count, reference)}>>`,
      objects: count => numbered(count, streamBody(`/Type/XObject/Subtype/Image/Width 1/Height 1/BitsPerComponent 8/ColorSpace ${ICC}`, 'abc')),
    },
    {
      name: 'images in Indexed spaces, whose lookup has its length too,',
      resources: count => `/XObject<<${names(count, reference)}>>`,
      objects: count => [
        ...numbered(count, streamBody('/Type/XObject/Subtype/Image/Width 1/Height 1/BitsPerComponent 8/ColorSpace[/Indexed/DeviceGray 0 6 0 R]', '\0')),
        { number: 6, body: streamBody('', '\0'.repeat(PADDING)) },
      ],
    },
    {
      name: 'shadings',
      resources: count => `/Shading<<${names(count, () => `<</ShadingType 2/ColorSpace ${ICC}/Coords[0 0 1 0]/Function ${RAMP}>>`)}>>`,
    },
    {
      name: 'meshes',
      resources: count => `/Shading<<${names(count, reference)}>>`,
      objects: count =>
        numbered(
          count,
          streamBody(
            `/ShadingType 5/ColorSpace ${ICC}/BitsPerCoordinate 8/BitsPerComponent 8/VerticesPerRow 2/Decode[0 1 0 1 0 1 0 1 0 1]`,
            Array.from({ length: 4 }, () => '\u0000\u0001abc').join(''),
          ),
        ),
    },
  ])('is read no more often for 8 $name than for 1', ({ resources, content = () => '', objects = () => [] }) => {
    const [one, eight] = [1, 8].map(count => charged(resources(count), content(count), objects(count)));
    // Reading it once more would charge its data.
    expect((eight ?? 0) - (one ?? 0)).toBeLessThan(PADDING);
  });
});

// ISO 32000-1:2008, 8.6.6.3: the lookup holds hival + 1 colours of the base, and any number of spaces can name one of any length.
it.each([
  { base: '/DeviceRGB', copied: 7 },
  { base: '[/CalGray<</WhitePoint[0.9505 1 1.089]>>]', copied: 3 },
  { base: '/DeviceCMYK', copied: 0 },
])('copies no more of an Indexed lookup over $base than shows that it is too long', ({ base, copied }) => {
  const document = loadDocument(
    buildPdf([
      {
        xref: 'classic',
        trailer: '/Root 1 0 R',
        objects: [
          { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
          { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
          { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 100 100]>>' },
          { number: 5, body: `[/Indexed ${base} 1 6 0 R]` },
          { number: 6, body: `<${'0123456789'.repeat(4000)}>` },
        ],
      },
    ]).bytes,
  );
  const space = inOperation(() =>
    resolveSourceSpace(document, pdfReference(5, 0), { resources: new PdfDictionaryEntries(), sourceRgbProfile: parseIccProfile(srgbBytes) }),
  );
  expect(space).toMatchObject({ kind: 'indexed', lookup: Uint8Array.of(0x01, 0x23, 0x45, 0x67, 0x89, 0x01, 0x23).subarray(0, copied) });
});
