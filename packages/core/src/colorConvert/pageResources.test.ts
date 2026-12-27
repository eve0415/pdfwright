import type { LoadedDocument } from '../document/loadDocument.ts';
import type { PdfDirectObject } from '../object/pdfObject.ts';

import { describe, expect, it } from 'vitest';

import fograBytes from '../../../../tests/fixtures/icc/fogra28l.icc?icc-bytes';
import srgbBytes from '../../../../tests/fixtures/icc/sRGB2014.icc?icc-bytes';
import { loadDocument } from '../document/loadDocument.ts';
import { pdfDictionary, pdfName } from '../object/pdfObject.ts';
import { buildPdf, latin1Text, streamBody } from '../testing/pdfBuilder.ts';

import { convertToCmyk } from './convertToCmyk.ts';

const OPTIONS = { sourceRgbProfile: srgbBytes, outputProfile: fograBytes, outputIntent: { outputConditionIdentifier: 'FOGRA28' } } as const;

type Holder = 'a page tree node' | 'an object that a page tree node names' | 'an object that every page names' | 'the categories that every page names';

// `count` pages that share the resources `categories`, which `holder` holds, and paint nothing in them but the first page, which runs `content`.
const sharing = (holder: Holder, count: number, categories: Readonly<Record<string, string>>, content = ''): Uint8Array => {
  const names = Object.keys(categories);
  const direct = `<<${names.map(name => `/${name}<<${categories[name] ?? ''}>>`).join('')}>>`;
  const node: Readonly<Partial<Record<Holder, string>>> = {
    'a page tree node': `/Resources${direct}`,
    'an object that a page tree node names': '/Resources 5 0 R',
  };
  const page: Readonly<Partial<Record<Holder, string>>> = {
    'an object that every page names': '/Resources 5 0 R',
    'the categories that every page names': `/Resources<<${names.map((name, index) => `/${name} ${String(10 + index)} 0 R`).join('')}>>`,
  };
  const pages = Array.from({ length: count }, (_, index) => 100 + index);
  return buildPdf([
    {
      xref: 'classic',
      trailer: '/Root 1 0 R',
      objects: [
        { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
        { number: 2, body: `<</Type/Pages/Kids[${pages.map(number => `${String(number)} 0 R`).join(' ')}]/Count ${String(count)}${node[holder] ?? ''}>>` },
        { number: 3, body: streamBody('', content) },
        { number: 4, body: streamBody('', '') },
        { number: 5, body: direct },
        ...names.map((name, index) => ({ number: 10 + index, body: `<<${categories[name] ?? ''}>>` })),
        { number: 30, body: streamBody('/Type/XObject/Subtype/Image/Width 1/Height 1/BitsPerComponent 8/ColorSpace/DeviceGray', 'A') },
        { number: 31, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 10 10]', '0 0 1 1 re f') },
        { number: 32, body: '<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>' },
        { number: 33, body: '<</PatternType 2/Shading 34 0 R>>' },
        { number: 34, body: '<</ShadingType 2/ColorSpace/DeviceGray/Coords[0 0 1 0]/Function<</FunctionType 2/Domain[0 1]/C0[0]/C1[1]/N 1>>>>' },
        ...pages.map((number, index) => ({
          number,
          body: `<</Type/Page/Parent 2 0 R/MediaBox[0 0 100 100]/Contents ${index === 0 ? '3' : '4'} 0 R${page[holder] ?? ''}>>`,
        })),
      ],
    },
  ]).bytes;
};

const HOLDERS = [
  'a page tree node',
  'an object that a page tree node names',
  'an object that every page names',
  'the categories that every page names',
] as const satisfies ReadonlyArray<Holder>;

// `size` names of each kind of resource, none of which conversion changes.
const unchanged = (size: number): Record<string, string> => {
  const names = (value: string): string => Array.from({ length: size }, (_, index) => `/N${String(index).padStart(3, '0')}${value}`).join('');
  return {
    XObject: names(' 30 0 R') + names('F 31 0 R'),
    Font: names(' 32 0 R'),
    ColorSpace: names('/DeviceCMYK'),
    ExtGState: names('<</LW 1>>'),
    Pattern: names(' 33 0 R'),
    Shading: names(' 34 0 R'),
  };
};

// How many objects converting such pages reads, where the document keeps none, so that each lookup of one reads it again.
const reads = (holder: Holder, count: number, size: number): number => {
  let total = 0;
  const document = loadDocument(sharing(holder, count, unchanged(size)), {
    parsedObjectCacheBytes: 0,
    beforeRead: () => {
      total++;
    },
  });
  const loading = total;
  convertToCmyk(document, OPTIONS);
  return total - loading;
};

const entry = (document: LoadedDocument, value: PdfDirectObject | undefined, key: string): PdfDirectObject | undefined => {
  const found = value?.kind === 'reference' ? document.get(value) : value;
  return found?.kind === 'dictionary' ? found.entries.get(pdfName(key).bytes) : undefined;
};

// The names that the array or dictionary `value` holds itself.
const namesIn = (value: PdfDirectObject | undefined): ReadonlyArray<string> => {
  const items = value?.kind === 'dictionary' ? [...value.entries.entries()].map(([, item]) => item) : value?.kind === 'array' ? value.items : [];
  return items.flatMap(item => (item.kind === 'name' ? [latin1Text(item.bytes)] : []));
};

describe('resources that pages share', () => {
  // ISO 32000-1:2008, 7.7.3.4: pages inherit Resources from the page tree, and any number of pages or resource dictionaries can name one object.
  it.each(HOLDERS)(
    'are gone through once for all pages when held in %s, so that further pages read as many objects however many resources they share',
    holder => {
      expect(reads(holder, 9, 40) - reads(holder, 1, 40)).toBe(reads(holder, 9, 4) - reads(holder, 1, 4));
    },
  );

  const rgbTint = '<</FunctionType 2/Domain[0 1]/C0[1 1 1]/C1[1 0 0]/N 1>>';
  it.each([
    ['a Separation space', { ColorSpace: `/A[/Separation/Ink/DeviceRGB${rgbTint}]` }],
    ['an Indexed space', { ColorSpace: '/A[/Indexed/DeviceRGB 0<FF0000>]' }],
    ['a shading', { Shading: `/A<</ShadingType 2/ColorSpace/DeviceRGB/Coords[0 0 1 0]/Function${rgbTint}>>` }],
  ])('are written once for all pages when conversion changes %s in them', (_, categories) => {
    const document = loadDocument(sharing('a page tree node', 3, categories));
    convertToCmyk(document, OPTIONS);
    const resources = [0, 1, 2].map(page => entry(document, document.page(page).reference, 'Resources'));
    expect(resources[0]?.kind).toBe('reference');
    expect(resources).toStrictEqual([resources[0], resources[0], resources[0]]);
    const [category = ''] = Object.keys(categories);
    const names = namesIn(entry(document, entry(document, resources[0], category), 'A'));
    expect([names.includes('DeviceCMYK'), names.includes('DeviceRGB')]).toStrictEqual([true, false]);
  });

  // ISO 32000-1:2008, 8.7.3.3: converted content gives the colours of uncoloured tiling patterns in DeviceCMYK.
  it('are given a Pattern space over DeviceCMYK where the page tree holds them, beside the one that conversion reads', () => {
    const document = loadDocument(sharing('a page tree node', 3, { ColorSpace: '/A[/Pattern/DeviceRGB]' }, '/A cs'));
    convertToCmyk(document, OPTIONS);
    const spaces = [0, 1, 2].map(page => pdfDictionary(document.page(page).resources())).map(resources => entry(document, resources, 'ColorSpace'));
    expect(spaces.map(space => [namesIn(entry(document, space, 'A')), namesIn(entry(document, space, 'PWPATTERN0'))])).toStrictEqual(
      Array.from({ length: 3 }, () => [
        ['Pattern', 'DeviceRGB'],
        ['Pattern', 'DeviceCMYK'],
      ]),
    );
    expect([0, 1, 2].map(page => entry(document, document.page(page).reference, 'Resources'))).toStrictEqual([undefined, undefined, undefined]);
  });

  it('are written apart for pages that paint one shading under different intents', () => {
    const shading = { Shading: `/A<</ShadingType 2/ColorSpace/DeviceRGB/Coords[0 0 1 0]/Function${rgbTint}>>` };
    const document = loadDocument(sharing('a page tree node', 3, shading, '/AbsoluteColorimetric ri /A sh'));
    expect(convertToCmyk(document, OPTIONS).shadings.shadings).toBe(2);
    const functions = [0, 1, 2].map(page => {
      const resources = entry(document, document.page(page).reference, 'Resources');
      return entry(document, entry(document, entry(document, resources, 'Shading'), 'A'), 'Function');
    });
    expect(functions.map(value => value?.kind)).toStrictEqual(['reference', 'reference', 'reference']);
    expect(functions[2]).toStrictEqual(functions[1]);
    expect(functions[0]).not.toStrictEqual(functions[1]);
  });

  it('get overprint states once for the pages whose conversion adds them', () => {
    const pages = [100, 101].map(number => ({
      number,
      body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 100 100]/Contents 3 0 R>>',
    }));
    const document = loadDocument(
      buildPdf([
        {
          xref: 'classic',
          trailer: '/Root 1 0 R',
          objects: [
            { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
            { number: 2, body: '<</Type/Pages/Kids[100 0 R 101 0 R]/Count 2/Resources<</ExtGState<</GS<</op true/OPM 1>>>>>>>>' },
            { number: 3, body: streamBody('', '/GS gs 1 0 0 rg 0 0 10 10 re f') },
            ...pages,
          ],
        },
      ]).bytes,
    );
    convertToCmyk(document, OPTIONS);
    const [first, second] = [0, 1].map(page => entry(document, document.page(page).reference, 'Resources'));
    expect(first?.kind).toBe('reference');
    expect(second).toStrictEqual(first);
    expect(entry(document, entry(document, entry(document, first, 'ExtGState'), 'PWOPM0'), 'OPM')).toStrictEqual({ kind: 'integer', value: 0 });
  });
});
