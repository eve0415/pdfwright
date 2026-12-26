import type { LoadedDocument } from '../document/loadDocument.ts';
import type { RenderingIntent } from '../icc/iccStructure.ts';
import type { PdfDirectObject } from '../object/pdfObject.ts';

import { describe, expect, it } from 'vitest';

import fograBytes from '../../../../tests/fixtures/icc/fogra28l.icc?icc-bytes';
import srgbBytes from '../../../../tests/fixtures/icc/sRGB2014.icc?icc-bytes';
import { loadDocument } from '../document/loadDocument.ts';
import { pdfName, pdfReference } from '../object/pdfObject.ts';
import { buildPdf, streamBody } from '../testing/pdfBuilder.ts';

import { convertToCmyk } from './convertToCmyk.ts';

const OPTIONS = { sourceRgbProfile: srgbBytes, outputProfile: fograBytes, outputIntent: { outputConditionIdentifier: 'FOGRA28' } } as const;
const INDEXED = '[/Indexed/DeviceRGB 0<E6E6FF>]';

/** A page with `content` whose resources hold image 5 in an Indexed space, with the further `entries`, and that space. */
const indexedPage = (content: string, entries = ''): LoadedDocument =>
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
            body: `<</Type/Page/Parent 2 0 R/MediaBox[0 0 100 100]/Resources<</XObject<</Im 5 0 R>>/ColorSpace<</I${INDEXED}>>>>/Contents 4 0 R>>`,
          },
          { number: 4, body: streamBody('', content) },
          {
            number: 5,
            body: streamBody(`/Type/XObject/Subtype/Image/Width 1/Height 1/BitsPerComponent 8/ColorSpace${INDEXED}${entries}`, '\u0000'),
          },
        ],
      },
    ]).bytes,
  );

const lookupOf = (space: PdfDirectObject | undefined): PdfDirectObject | undefined => (space?.kind === 'array' ? space.items[3] : undefined);

/** The converted lookups of image 5 and of the ColorSpace resource. */
const lookups = (
  document: LoadedDocument,
  intent: 'document' | RenderingIntent = 'document',
): Readonly<Record<'image' | 'resource', PdfDirectObject | undefined>> => {
  convertToCmyk(document, { ...OPTIONS, intent });
  const image = document.get(pdfReference(5, 0));
  const spaces = document.page(0).resources().get(pdfName('ColorSpace').bytes);
  return {
    image: lookupOf(image.kind === 'stream' ? image.dictionary.get(pdfName('ColorSpace').bytes) : undefined),
    resource: lookupOf(spaces?.kind === 'dictionary' ? spaces.entries.get(pdfName('I').bytes) : undefined),
  };
};

// ISO 32000-1:2008, 8.6.5.8 and Table 89: an image is painted with the intent of its Intent entry, or else the one in force where Do paints it.
describe('the intent that the lookup of an image in an Indexed space is converted with', () => {
  const absolute = lookups(indexedPage('/Im Do'), 'absoluteColorimetric');
  const relative = lookups(indexedPage('/Im Do'), 'relativeColorimetric');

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
    expect(lookups(indexedPage(content, entries))).toStrictEqual({ image: expected.image, resource: relative.resource });
  });

  it('is refused when content paints the image under two', () => {
    expect(() => lookups(indexedPage('/Im Do /AbsoluteColorimetric ri /Im Do'))).toThrow(
      expect.objectContaining({ name: 'ValidationError', reason: 'color-space' }),
    );
  });
});
