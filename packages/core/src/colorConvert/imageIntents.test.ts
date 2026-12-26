import type { LoadedDocument } from '../document/loadDocument.ts';
import type { RenderingIntent } from '../icc/iccStructure.ts';
import type { PdfDirectObject, PdfObject } from '../object/pdfObject.ts';

import { describe, expect, it } from 'vitest';

import fograBytes from '../../../../tests/fixtures/icc/fogra28l.icc?icc-bytes';
import srgbBytes from '../../../../tests/fixtures/icc/sRGB2014.icc?icc-bytes';
import { loadDocument } from '../document/loadDocument.ts';
import { pdfName, pdfReference } from '../object/pdfObject.ts';
import { buildPdf, streamBody } from '../testing/pdfBuilder.ts';

import { convertToCmyk } from './convertToCmyk.ts';

const OPTIONS = { sourceRgbProfile: srgbBytes, outputProfile: fograBytes, outputIntent: { outputConditionIdentifier: 'FOGRA28' } } as const;
const TINT = '<</FunctionType 2/Domain[0 1]/C0[.9 .9 1]/C1[.2 .4 .6]/N 1>>';
const SEPARATION = `[/Separation/Ink/DeviceRGB ${TINT}]`;

/** A page with `content` whose resources hold image 5 in `space`, with the further `entries`, and that space. */
const imagePage = (space: string, content: string, entries = ''): LoadedDocument =>
  loadDocument(
    buildPdf([
      {
        xref: 'classic',
        trailer: '/Root 1 0 R',
        objects: [
          { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
          { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
          {
            number: 3,
            body: `<</Type/Page/Parent 2 0 R/MediaBox[0 0 100 100]/Resources<</XObject<</Im 5 0 R>>/ColorSpace<</C ${space}>>>>/Contents 4 0 R>>`,
          },
          { number: 4, body: streamBody('', content) },
          {
            number: 5,
            body: streamBody(`/Type/XObject/Subtype/Image/Width 1/Height 1/BitsPerComponent 8/ColorSpace ${space}${entries}`, '\u0000'),
          },
        ],
      },
    ]).bytes,
  );

/** What `value` holds, the items of arrays and dictionaries one after another and each object in the place of the references to it. */
const heldBy = (document: LoadedDocument, value: PdfDirectObject | undefined): ReadonlyArray<PdfObject> => {
  const found = value?.kind === 'reference' ? document.get(value) : value;
  if (found?.kind === 'array') {
    return found.items.flatMap(item => heldBy(document, item));
  }
  if (found?.kind === 'dictionary') {
    return [...found.entries.entries()].flatMap(([, item]) => heldBy(document, item));
  }
  return found === undefined ? [] : [found];
};

/** The converted spaces of image 5 and of the ColorSpace resource. */
const converted = (
  document: LoadedDocument,
  intent: 'document' | RenderingIntent = 'document',
): Readonly<Record<'image' | 'resource', ReadonlyArray<PdfObject>>> => {
  convertToCmyk(document, { ...OPTIONS, intent });
  const image = document.get(pdfReference(5, 0));
  const spaces = document.page(0).resources().get(pdfName('ColorSpace').bytes);
  return {
    image: heldBy(document, image.kind === 'stream' ? image.dictionary.get(pdfName('ColorSpace').bytes) : undefined),
    resource: heldBy(document, spaces?.kind === 'dictionary' ? spaces.entries.get(pdfName('C').bytes) : undefined),
  };
};

// ISO 32000-1:2008, 8.6.5.8 and Table 89: an image is painted with the intent of its Intent entry, or else the one in force where Do paints it.
describe.each([
  { name: 'the lookup of an image in an Indexed space', space: '[/Indexed/DeviceRGB 0<E6E6FF>]' },
  { name: 'the tint transform of an image in a Separation', space: SEPARATION },
  { name: 'the tint transform of an image in an Indexed space over a Separation', space: `[/Indexed ${SEPARATION} 0<80>]` },
  { name: 'the tint transform of an image in a DeviceN', space: `[/DeviceN[/Ink]/DeviceRGB ${TINT}]` },
])('the intent that $name is converted with', ({ space }) => {
  const absolute = converted(imagePage(space, '/Im Do'), 'absoluteColorimetric');
  const relative = converted(imagePage(space, '/Im Do'), 'relativeColorimetric');

  it('differs between the intents compared here', () => {
    expect(absolute.image).not.toStrictEqual(relative.image);
  });

  it.each([
    { name: 'the one in force where Do paints it', content: '/AbsoluteColorimetric ri /Im Do', entries: '', expected: absolute },
    { name: 'that of its Intent entry', content: '/Im Do', entries: '/Intent/AbsoluteColorimetric', expected: absolute },
    {
      name: 'its Intent entry before the one in force',
      content: '/AbsoluteColorimetric ri /Im Do',
      entries: '/Intent/RelativeColorimetric',
      expected: relative,
    },
  ])('is $name, while a space of the resources is converted as a definition', ({ content, entries, expected }) => {
    expect(converted(imagePage(space, content, entries))).toStrictEqual({ image: expected.image, resource: relative.resource });
  });

  it('is refused when content paints the image under two', () => {
    expect(() => converted(imagePage(space, '/Im Do /AbsoluteColorimetric ri /Im Do'))).toThrow(
      expect.objectContaining({ name: 'ValidationError', reason: 'color-space' }),
    );
  });
});

// ISO 32000-1:2008, 8.6.6.5, Table 71: Colorants describes each colorant by itself, and the image paints through the alternate space of the DeviceN.
it('converts the Colorants of an image in a DeviceN over DeviceCMYK as definitions, under however many intents the image is painted', () => {
  const space = `[/DeviceN[/Ink]/DeviceCMYK<</FunctionType 2/Domain[0 1]/C0[0 0 0 0]/C1[1 0 0 0]/N 1>><</Colorants<</Ink ${SEPARATION}>>>>]`;
  const { image, resource } = converted(imagePage(space, '/Im Do /AbsoluteColorimetric ri /Im Do'));
  expect(image).toStrictEqual(converted(imagePage(space, '/Im Do'), 'relativeColorimetric').image);
  expect(resource).toStrictEqual(image);
});
