import type { LoadedDocument } from '../document/loadDocument.ts';
import type { PdfDirectObject } from '../object/pdfObject.ts';

import { describe, expect, it, vi } from 'vitest';

import fograBytes from '../../../../tests/fixtures/icc/fogra28l.icc?icc-bytes';
import srgbBytes from '../../../../tests/fixtures/icc/sRGB2014.icc?icc-bytes';
import { loadDocument } from '../document/loadDocument.ts';
import { pdfName } from '../object/pdfObject.ts';
import { buildPdf, latin1Bytes, latin1Text, streamBody } from '../testing/pdfBuilder.ts';

import { convertToCmyk } from './convertToCmyk.ts';
import { convertImageRow } from './imageRows.ts';

vi.mock(import('./imageRows.ts'), { spy: true });

// A page with a form and a three-row RGB inline image.
const page = (): Uint8Array =>
  buildPdf([
    {
      xref: 'classic',
      trailer: '/Root 1 0 R',
      objects: [
        { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
        { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
        { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 100 100]/Resources<</XObject<</Fm 5 0 R>>>>/Contents 4 0 R>>' },
        { number: 4, body: streamBody('', `BI /W 1 /H 3 /BPC 8 /CS /RGB ID ${String.fromCodePoint(255, 0, 0, 0, 255, 0, 0, 0, 255)} EI /Fm Do`) },
        { number: 5, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 10 10]/Resources<<>>', '0 0 10 10 re f') },
      ],
    },
  ]).bytes;

describe('form discovery', () => {
  it('converts each row of an inline image on a page with forms once', () => {
    const document = loadDocument(page());
    vi.mocked(convertImageRow).mockClear();
    convertToCmyk(document, { sourceRgbProfile: srgbBytes, outputProfile: fograBytes, outputIntent: { outputConditionIdentifier: 'FOGRA28' } });
    expect(vi.mocked(convertImageRow)).toHaveBeenCalledTimes(3);
  });
});

// ISO 32000-1:2008, Annex C, Table C.1 limits a name to 127 bytes, which files pass.
it('converts a page whose resources and inline image hold names longer than 127 bytes, keeping the names', () => {
  const state = 'S'.repeat(128);
  const form = 'F'.repeat(128);
  const entry = 'E'.repeat(128);
  const { bytes } = buildPdf([
    {
      xref: 'classic',
      trailer: '/Root 1 0 R',
      objects: [
        { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
        { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
        {
          number: 3,
          body: `<</Type/Page/Parent 2 0 R/MediaBox[0 0 100 100]/Resources<</XObject<</${form} 5 0 R>>/ExtGState<</${state} 6 0 R>>>>/Contents 4 0 R>>`,
        },
        { number: 4, body: streamBody('', `BI /W 1 /H 1 /BPC 8 /CS [/I /RGB 0 <FF0000>] /${entry} 1 ID \0 EI /${form} Do`) },
        {
          number: 5,
          body: streamBody(`/Type/XObject/Subtype/Form/BBox[0 0 10 10]/Resources<</ExtGState<</${state} 6 0 R>>>>`, `/${state} gs 1 0 0 rg 0 0 10 10 re f`),
        },
        { number: 6, body: '<</Type/ExtGState/LW 2>>' },
      ],
    },
  ]);
  const document = loadDocument(bytes);
  convertToCmyk(document, { sourceRgbProfile: srgbBytes, outputProfile: fograBytes, outputIntent: { outputConditionIdentifier: 'FOGRA28' } });
  const saved = loadDocument(document.save().toBytes());
  const page = saved.page(0);
  const forms = page.resources().get(pdfName('XObject').bytes);
  const reference = forms?.kind === 'dictionary' ? forms.entries.get(latin1Bytes(form)) : undefined;
  expect([
    page.contentStreams().streams.map(({ data }) => latin1Text(data)),
    reference?.kind === 'reference' ? latin1Text(saved.decodeStream(reference).data) : undefined,
  ]).toStrictEqual([[expect.stringContaining(`/${entry} 1 ID`)], expect.stringMatching(new RegExp(`^/${state} gs [\\d. ]+ k 0 0 10 10 re f`, 'u'))]);
});

const long = (letter: string): string => letter.repeat(128);
const profiles = { sourceRgbProfile: srgbBytes, outputProfile: fograBytes, outputIntent: { outputConditionIdentifier: 'FOGRA28' } };

// The entries of a value of the saved document, a stream's dictionary among them, with names as text.
const reader = (document: LoadedDocument) => {
  const entries = (value: PdfDirectObject | undefined): ReadonlyMap<string, PdfDirectObject> => {
    const object = value?.kind === 'reference' ? document.get(value) : value;
    const found = object?.kind === 'dictionary' ? object.entries : object?.kind === 'stream' ? object.dictionary : undefined;
    return new Map([...(found?.entries() ?? [])].map(([name, entry]) => [latin1Text(name), entry]));
  };
  // The value at a path of keys below another.
  const at = (value: PdfDirectObject | undefined, ...path: ReadonlyArray<string>): PdfDirectObject | undefined =>
    path.reduce((parent, key) => entries(parent).get(key), value);
  return { entries, at };
};

const contentOf = (document: LoadedDocument, value: PdfDirectObject | undefined): string | undefined =>
  value?.kind === 'reference' ? latin1Text(document.decodeStream(value).data) : undefined;

describe('conversion of resources under names longer than 127 bytes that content draws', () => {
  it('gives each page its own conversion of a form that two pages draw in different graphics states', () => {
    const form = long('F');
    const pageOf = (contents: number): string =>
      `<</Type/Page/Parent 2 0 R/MediaBox[0 0 100 100]/Resources<</XObject<</${form} 7 0 R>>>>/Contents ${String(contents)} 0 R>>`;
    const { bytes } = buildPdf([
      {
        xref: 'classic',
        trailer: '/Root 1 0 R',
        objects: [
          { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
          { number: 2, body: '<</Type/Pages/Kids[3 0 R 4 0 R]/Count 2>>' },
          { number: 3, body: pageOf(5) },
          { number: 4, body: pageOf(6) },
          { number: 5, body: streamBody('', `/${form} Do`) },
          { number: 6, body: streamBody('', `/Saturation ri /${form} Do`) },
          { number: 7, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 10 10]/Resources<<>>', '1 0 0 rg 0 0 10 10 re f') },
        ],
      },
    ]);
    const document = loadDocument(bytes);
    convertToCmyk(document, profiles);
    const saved = loadDocument(document.save().toBytes());
    const { entries, at } = reader(saved);
    const forms = [0, 1].map(index => entries(at({ kind: 'dictionary', entries: saved.page(index).resources() }, 'XObject')));
    expect(forms.map(names => [...names.keys()])).toStrictEqual([[form], [form]]);
    const [first, second] = forms.map(names => names.get(form));
    expect(first).not.toStrictEqual(second);
    const converted: unknown = expect.stringMatching(/^[\d. ]+ k 0 0 10 10 re f/u);
    expect([contentOf(saved, first), contentOf(saved, second)]).toStrictEqual([converted, converted]);
  });

  it('converts soft masks, and the shadings, images and forms of their luminosity groups', () => {
    const [luminosity, alpha, shading, image, form] = [long('L'), long('A'), long('S'), long('I'), long('F')] as const;
    const { bytes } = buildPdf([
      {
        xref: 'classic',
        trailer: '/Root 1 0 R',
        objects: [
          { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
          { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
          {
            number: 3,
            body: `<</Type/Page/Parent 2 0 R/MediaBox[0 0 100 100]/Resources<</ExtGState<</${luminosity} 5 0 R/${alpha} 10 0 R>>/XObject<</Fm 11 0 R>>>>/Contents 4 0 R>>`,
          },
          { number: 4, body: streamBody('', `/${luminosity} gs 0 0 10 10 re f /${alpha} gs 0 0 10 10 re f /Fm Do`) },
          { number: 5, body: '<</SMask<</S/Luminosity/G 6 0 R/BC[1 1 1]>>>>' },
          {
            number: 6,
            body: streamBody(
              `/Type/XObject/Subtype/Form/BBox[0 0 10 10]/Group<</S/Transparency/CS/DeviceRGB>>/Resources<</Shading<</${shading} 7 0 R>>/XObject<</${image} 8 0 R/${form} 9 0 R>>>>`,
              `/${shading} sh /${image} Do /${form} Do`,
            ),
          },
          { number: 7, body: '<</ShadingType 2/ColorSpace/DeviceRGB/Coords[0 0 10 0]/Function<</FunctionType 2/Domain[0 1]/C0[1 0 0]/C1[0 0 1]/N 1>>>>' },
          { number: 8, body: streamBody('/Type/XObject/Subtype/Image/Width 1/Height 1/BitsPerComponent 8/ColorSpace/DeviceRGB', 'abc') },
          { number: 9, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 10 10]/Resources<<>>', '1 0 0 rg 0 0 10 10 re f') },
          { number: 10, body: '<</SMask<</S/Alpha/G 11 0 R>>>>' },
          {
            number: 11,
            body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 10 10]/Group<</S/Transparency/CS/DeviceRGB>>/Resources<<>>', '1 0 0 rg 0 0 10 10 re f'),
          },
        ],
      },
    ]);
    const document = loadDocument(bytes);
    convertToCmyk(document, profiles);
    const saved = loadDocument(document.save().toBytes());
    const { entries, at } = reader(saved);
    const resources = { kind: 'dictionary', entries: saved.page(0).resources() } as const;
    expect([...entries(at(resources, 'ExtGState')).keys()].toSorted()).toStrictEqual([alpha, luminosity]);
    const group = at(resources, 'ExtGState', luminosity, 'SMask', 'G');
    const gray = pdfName('DeviceGray');
    expect([
      at(group, 'Group', 'CS'),
      [...entries(at(group, 'Resources', 'Shading')).keys()],
      at(group, 'Resources', 'Shading', shading, 'ColorSpace'),
      [...entries(at(group, 'Resources', 'XObject')).keys()].toSorted(),
      at(group, 'Resources', 'XObject', image, 'ColorSpace'),
      contentOf(saved, at(group, 'Resources', 'XObject', form)),
      contentOf(saved, at(resources, 'ExtGState', alpha, 'SMask', 'G')),
    ]).toStrictEqual([
      gray,
      [shading],
      gray,
      [form, image],
      gray,
      expect.stringMatching(/^[\d.]+ g 0 0 10 10 re f/u),
      expect.stringMatching(/^[\d. ]+ k 0 0 10 10 re f/u),
    ]);
  });
});
