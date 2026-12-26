import { describe, expect, it } from 'vitest';

import { loadDocument } from '../document/loadDocument.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { buildPdf, streamBody } from '../testing/pdfBuilder.ts';

import { listColorants } from './colorants/listColorants.ts';
import { listFonts } from './fonts/listFonts.ts';

const TINT = '<</FunctionType 2/Domain[0 1]/C0[0 0 0 0]/C1[0 1 0 0]/N 1>>';
const RGB_TINT = '<</FunctionType 2/Domain[0 1]/C0[1 1 1]/C1[1 0 0]/N 1>>';

// A DeviceN space whose Colorants dictionary, object 36, also defines a colorant that the space does not use.
const EXTRA = `[/DeviceN[/Used]/DeviceCMYK ${TINT}<</Subtype/NChannel/Colorants 36 0 R>>]`;

// `size` names of each kind of resource, each font and image an object of its own, among them a font and a colour space that cannot be read, two DeviceN spaces that list colorants they do not use, and a colorant that a space uses and the Colorants dictionary of a later one defines another way.
const categories = (size: number): string => {
  const names = (valueOf: (index: number) => string): string =>
    Array.from({ length: size }, (_, index) => `/N${String(index).padStart(3, '0')} ${valueOf(index)}`).join('');
  return [
    `/Font<<${names(index => `${String(1000 + index)} 0 R`)}/Broken 31 0 R>>`,
    `/XObject<<${names(index => `${String(2000 + index)} 0 R`)}/Fm 33 0 R>>`,
    `/ColorSpace<<${names(() => `[/Separation/Spot/DeviceCMYK${TINT}]`)}/Listed[/Separation/Listed/DeviceRGB ${RGB_TINT}]/Extra ${EXTRA}/List[/DeviceN[/Used]/DeviceCMYK ${TINT}<</Subtype/NChannel/Colorants<</Listed[/Separation/Listed/DeviceCMYK ${TINT}]>>>>]/Broken[/Separation/Lost/DeviceCMYK 31 0 R]>>`,
  ].join('');
};

type Holding = 'node' | 'object' | 'copies';

// `count` pages with the resources of `categories`: held by the page tree node, by an object every page names, or by each page as a copy of its own. The first page alone has an annotation whose appearance names the Colorants dictionary that those resources name, and the second alone one whose appearance names another font and colorant.
const pages = (holding: Holding, count: number, size: number): Uint8Array => {
  const direct = `<<${categories(size)}>>`;
  const page = { node: '', object: '/Resources 5 0 R', copies: `/Resources${direct}` }[holding];
  const numbers = Array.from({ length: count }, (_, index) => 100 + index);
  return buildPdf([
    {
      xref: 'classic',
      trailer: '/Root 1 0 R',
      objects: [
        { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
        {
          number: 2,
          body: `<</Type/Pages/Kids[${numbers.map(number => `${String(number)} 0 R`).join(' ')}]/Count ${String(count)}${holding === 'node' ? `/Resources${direct}` : ''}>>`,
        },
        { number: 4, body: streamBody('', '/N000 cs 1 scn 0 0 1 1 re f') },
        { number: 5, body: direct },
        { number: 6, body: '<</Type/Annot/Subtype/Stamp/Rect[0 0 1 1]/F 4/AP<</N 7 0 R>>>>' },
        {
          number: 7,
          body: streamBody(
            `/Type/XObject/Subtype/Form/BBox[0 0 1 1]/Resources<</Font<</A 34 0 R>>/ColorSpace<</A[/Separation/Stamp/DeviceCMYK ${TINT}]>>>>`,
            '',
          ),
        },
        { number: 8, body: '<</Type/Annot/Subtype/Stamp/Rect[0 0 1 1]/F 4/AP<</N 9 0 R>>>>' },
        { number: 9, body: streamBody(`/Type/XObject/Subtype/Form/BBox[0 0 1 1]/Resources<</ColorSpace<</A ${EXTRA}>>>>`, '') },
        { number: 36, body: `<</Used[/Separation/Used/DeviceCMYK ${TINT}]/Unused[/Separation/Unused/DeviceCMYK ${TINT}]>>` },
        ...Array.from({ length: size }, (_, index) => [
          { number: 1000 + index, body: '<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>' },
          { number: 2000 + index, body: streamBody('/Type/XObject/Subtype/Image/Width 1/Height 1/BitsPerComponent 8/ColorSpace/DeviceGray', 'A') },
        ]).flat(),
        { number: 31, body: '<</Broken (unterminated' },
        { number: 33, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 1 1]/Resources<</Font<</B 35 0 R>>>>', '') },
        { number: 34, body: '<</Type/Font/Subtype/Type1/BaseFont/Courier>>' },
        { number: 35, body: '<</Type/Font/Subtype/Type1/BaseFont/Times-Roman>>' },
        ...numbers.map((number, index) => ({
          number,
          body: `<</Type/Page/Parent 2 0 R/MediaBox[0 0 100 100]/Contents 4 0 R${page}${['/Annots[8 0 R]', '/Annots[6 0 R]'][index] ?? ''}>>`,
        })),
      ],
    },
  ]).bytes;
};

// How many objects `list` reads from such pages, where the document keeps none, so that each lookup of one reads it again.
const reads = (list: typeof listFonts | typeof listColorants, holding: Holding, config: { readonly count: number; readonly size: number }): number => {
  let total = 0;
  const document = loadDocument(pages(holding, config.count, config.size), {
    parsedObjectCacheBytes: 0,
    beforeRead: () => {
      total++;
    },
  });
  const loading = total;
  list(document);
  return total - loading;
};

// ISO 32000-1:2008, 7.7.3.4: any number of pages can name or inherit one resource dictionary.
describe.each([
  ['listFonts', listFonts],
  ['listColorants', listColorants],
] as const)('%s of pages that share their resources', (_, list) => {
  it.each(['node', 'object'] as const)('reports on each page what copies of the resources would, when they are held by one %s', holding => {
    expect(list(loadDocument(pages(holding, 3, 2)))).toStrictEqual(list(loadDocument(pages('copies', 3, 2))));
  });

  it.each(['node', 'object'] as const)('reads as many objects for further pages however many resources one %s holds', holding => {
    const further = (size: number): number => reads(list, holding, { count: 9, size }) - reads(list, holding, { count: 2, size });
    expect(further(40)).toBe(further(4));
  });
});

// Resources with a DeviceN space whose Colorants dictionary is object `dictionary`.
const sharingResources = (dictionary: number): string =>
  `/Resources<</ColorSpace<</A[/DeviceN[/E0]/DeviceCMYK ${TINT}<</Colorants ${String(dictionary)} 0 R>>]>>>>`;

// What listing the colorants of two pages gives whose shared resources name a Colorants dictionary of 33,000 entries, object 36, and the second of which has an annotation whose appearance names object `other`, a dictionary of as many: the colorants of each page, or the reason for a refusal.
const besideShared = (other: number): ReadonlyArray<number> | string => {
  const entries = Array.from({ length: 33_000 }, (_, index) => `/E${String(index)} 1`).join('');
  const page = '/Type/Page/Parent 2 0 R/MediaBox[0 0 9 9]';
  const bytes = buildPdf([
    {
      xref: 'classic',
      trailer: '/Root 1 0 R',
      objects: [
        { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
        { number: 2, body: `<</Type/Pages/Kids[3 0 R 4 0 R]/Count 2${sharingResources(36)}>>` },
        { number: 3, body: `<<${page}>>` },
        { number: 4, body: `<<${page}/Annots[5 0 R]>>` },
        { number: 5, body: '<</Type/Annot/Subtype/Stamp/Rect[0 0 1 1]/F 4/AP<</N 6 0 R>>>>' },
        { number: 6, body: streamBody(`/Type/XObject/Subtype/Form/BBox[0 0 1 1]${sharingResources(other)}`, '') },
        { number: 36, body: `<<${entries}>>` },
        { number: 37, body: `<<${entries}>>` },
      ],
    },
  ]).bytes;
  try {
    return listColorants(loadDocument(bytes)).map(({ colorants }) => colorants.length);
  } catch (error: unknown) {
    return error instanceof ResourceLimitError ? error.reason : String(error);
  }
};

// A page may read 65,536 entries of Colorants dictionaries, and one that several colour spaces name counts once.
it('listColorants counts the Colorants entries of shared resources for each page as it counts those the page reads itself', () => {
  expect([besideShared(36), besideShared(37)]).toStrictEqual([[33_000, 33_000], 'colorants-entries']);
});
