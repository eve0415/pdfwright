import type { LoadedDocument } from '../document/loadDocument.ts';
import type { PdfReference } from '../object/pdfObject.ts';
import type { TestObject } from '../testing/pdfBuilder.ts';

import { describe, expect, it } from 'vitest';

import displayP3Bytes from '../../../../tests/fixtures/icc/DisplayP3-v4.icc?icc-bytes';
import fograBytes from '../../../../tests/fixtures/icc/fogra28l.icc?icc-bytes';
import srgbBytes from '../../../../tests/fixtures/icc/sRGB2014.icc?icc-bytes';
import { internalsOf } from '../document/documentInternals.ts';
import { loadDocument } from '../document/loadDocument.ts';
import { InvalidProfileError } from '../error/invalidProfileError.ts';
import { parseIccProfile } from '../icc/iccProfile.ts';
import { dictionaryOf } from '../object/objectValues.ts';
import { PdfDictionaryEntries, pdfInteger, pdfName, pdfReference } from '../object/pdfObject.ts';
import { withMalformedCopyright } from '../testing/iccProfileBytes.ts';
import { inOperation } from '../testing/inOperation.ts';
import { buildPdf, latin1Text, streamBody } from '../testing/pdfBuilder.ts';

import { convertToCmyk } from './convertToCmyk.ts';
import { iccBasedRgb } from './profileObjects.ts';

const OPTIONS = { sourceRgbProfile: srgbBytes, outputProfile: fograBytes, outputIntent: { outputConditionIdentifier: 'FOGRA28' } } as const;
// A compressed image that is kept is not decoded, so any data stands for its JPEG.
const inline = (space: string): string => `BI /W 1 /H 1 /BPC 8 /CS /${space} /F /DCT ID jpeg EI`;
const IMAGE = '/Type/XObject/Subtype/Image/Width 1/Height 1/BitsPerComponent 8/Filter/DCTDecode/ColorSpace/DeviceRGB';

const onePage = (resources: string, content: string, objects: ReadonlyArray<TestObject>): LoadedDocument =>
  loadDocument(
    buildPdf([
      {
        xref: 'classic',
        trailer: `/Root 1 0 R/ID[<${'01'.repeat(16)}><${'02'.repeat(16)}>]`,
        objects: [
          { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
          { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
          { number: 3, body: `<</Type/Page/Parent 2 0 R/MediaBox[0 0 100 100]/Contents 4 0 R/Resources<<${resources}>>>>` },
          { number: 4, body: streamBody('', content) },
          ...objects,
        ],
      },
    ]).bytes,
  );

const compressedImages = (): LoadedDocument =>
  onePage('/ColorSpace<</Wide[/ICCBased 7 0 R]>>/XObject<</Fm 5 0 R/Im 6 0 R>>', `${inline('RGB')} ${inline('DeviceRGB')} ${inline('Wide')} /Fm Do /Im Do`, [
    { number: 5, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 1 1]/Resources<<>>', inline('RGB')) },
    { number: 6, body: streamBody(IMAGE, 'jpeg') },
    { number: 7, body: streamBody('/N 3', latin1Text(displayP3Bytes)) },
  ]);

/** The number of the object that the ICCBased space of image `name` of the resources of object `holder` names. */
const profileOf = (document: LoadedDocument, holder: number, name: string): number => {
  let value = document.get(pdfReference(holder, 0));
  for (const key of ['Resources', 'XObject', name, 'ColorSpace']) {
    const entry = dictionaryOf(value)?.get(pdfName(key).bytes);
    if (entry === undefined) {
      throw new Error(`${name} has no ${key}`);
    }
    value = entry.kind === 'reference' ? document.get(entry) : entry;
  }
  const profile = value.kind === 'array' ? value.items[1] : undefined;
  if (profile?.kind !== 'reference') {
    throw new Error(`${name} has no ICCBased space`);
  }
  return profile.objectNumber;
};

const streamObject = (data: Uint8Array) => ({ kind: 'stream' as const, dictionary: new PdfDictionaryEntries([[pdfName('N').bytes, pdfInteger(3)]]), data });

const profiles = (document: LoadedDocument): ReadonlyArray<number> => [
  ...['Im', 'PWIM0', 'PWIM1', 'PWIM2'].map(name => profileOf(document, 3, name)),
  profileOf(document, 5, 'PWIM0'),
];

describe('the profile of compressed images that are kept', () => {
  it('is one object for the image XObjects and inline images of a document that it tags', () => {
    const document = compressedImages();
    convertToCmyk(document, OPTIONS);
    const [shared, first, second, other, inForm] = profiles(document);
    expect([first, second, inForm]).toStrictEqual([shared, shared, shared]);
    expect(other).not.toBe(shared);
    const written = [shared, other].map(number => {
      const stream = document.get(pdfReference(number ?? 0, 0));
      return stream.kind === 'stream' ? stream.data : undefined;
    });
    expect(written).toStrictEqual([srgbBytes, displayP3Bytes]);
  });

  // A source profile that only converts numbers may have such a tag, but a file that takes it as its own must conform to ICC.1.
  it.each([
    { name: 'an image XObject', resources: '/XObject<</Im 5 0 R>>', content: '/Im Do' },
    { name: 'an inline image', resources: '', content: inline('RGB') },
  ])('refuses a source profile whose copyright cannot be read when $name would take it, and leaves the document unchanged', ({ resources, content }) => {
    const document = onePage(resources, content, [{ number: 5, body: streamBody(IMAGE, 'jpeg') }]);
    const before = document.save().toBytes();
    const convert = () => convertToCmyk(document, { ...OPTIONS, sourceRgbProfile: withMalformedCopyright(srgbBytes) });
    expect(convert).toThrow(InvalidProfileError);
    expect(convert).toThrow(expect.objectContaining({ reason: 'bad-tag-data', tag: 'cprt' }));
    expect(document.save().toBytes()).toStrictEqual(before);
  });

  it('is that of the document for an inline image that names it, even when its copyright cannot be read', () => {
    const malformed = withMalformedCopyright(displayP3Bytes);
    const document = onePage('/ColorSpace<</Wide[/ICCBased 5 0 R]>>', inline('Wide'), [{ number: 5, body: streamBody('/N 3', latin1Text(malformed)) }]);
    convertToCmyk(document, OPTIONS);
    const stream = document.get(pdfReference(profileOf(document, 3, 'PWIM0'), 0));
    expect(stream.kind === 'stream' ? stream.data : undefined).toStrictEqual(malformed);
  });

  it('is written again when its object is gone or another took its number', () => {
    const document = compressedImages();
    const internals = internalsOf(document);
    if (internals === undefined) {
      throw new Error('document internals are missing');
    }
    const profile = parseIccProfile(srgbBytes);
    const space = (): PdfReference => {
      const value = inOperation(() => iccBasedRgb(document, internals, { profile, sourceRgbProfile: profile }));
      const reference = value.kind === 'array' ? value.items[1] : undefined;
      if (reference?.kind !== 'reference') {
        throw new Error('the space names no profile object');
      }
      return reference;
    };
    const first = space();
    document.delete(first);
    const second = space();
    document.set(second, streamObject(displayP3Bytes));
    const third = space();
    expect([space(), document.get(third)]).toStrictEqual([third, streamObject(srgbBytes)]);
    expect(new Set([first, second, third].map(({ objectNumber }) => objectNumber)).size).toBe(3);
  });
});
