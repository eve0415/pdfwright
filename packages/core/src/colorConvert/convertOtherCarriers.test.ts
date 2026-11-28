import type { LoadedDocument } from '../document/loadDocument.ts';
import type { TestObject } from '../testing/pdfBuilder.ts';

import { describe, expect, it } from 'vitest';

import fograBytes from '../../../../tests/fixtures/icc/fogra28l.icc?icc-bytes';
import srgbBytes from '../../../../tests/fixtures/icc/sRGB.icm?icc-bytes';
import { internalsOf } from '../document/documentInternals.ts';
import { loadDocument } from '../document/loadDocument.ts';
import { decodedData } from '../font/fontValues.ts';
import { parseIccProfile } from '../icc/iccProfile.ts';
import { pdfReference } from '../object/pdfObject.ts';
import { buildPdf, latin1Text, streamBody } from '../testing/pdfBuilder.ts';

import { convertOtherCarriers } from './convertOtherCarriers.ts';

const OPTIONS = { sourceRgbProfile: parseIccProfile(srgbBytes), outputProfile: parseIccProfile(fograBytes) } as const;

const FORM = '/Type/XObject/Subtype/Form/BBox[0 0 10 10]';
const TYPE3 = '/Type/Font/FontBBox[0 0 1000 1000]/FontMatrix[0.001 0 0 0.001 0 0]/Encoding<</Type/Encoding/Differences[65/A]>>/FirstChar 65/LastChar 65/Widths[1000]';

/** A Type 3 font whose only glyph is object `charProc`, with `rest` appended to its dictionary. */
const type3 = (charProc: number, rest: string, subtype = '/Subtype/Type3'): string => `<<${TYPE3}${subtype}/CharProcs<</A ${String(charProc)} 0 R>>${rest}>>`;

const carrierPdf = (page: string, objects: ReadonlyArray<TestObject>, content = '0 0 1 1 re f'): LoadedDocument =>
  loadDocument(
    buildPdf([
      {
        xref: 'classic',
        objects: [
          { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
          { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
          { number: 3, body: `<</Type/Page/Parent 2 0 R/MediaBox[0 0 100 100]/Contents 4 0 R${page}>>` },
          { number: 4, body: streamBody('', content) },
          ...objects,
        ],
        trailer: '/Root 1 0 R',
      },
    ]).bytes,
  );

const streamText = (document: LoadedDocument, number: number): string => {
  const internals = internalsOf(document);
  const stream = document.get(pdfReference(number, 0));
  if (internals === undefined || stream.kind !== 'stream') {
    throw new Error('stream is missing');
  }
  const data = decodedData(internals, stream);
  if (typeof data === 'string') {
    throw new TypeError(data);
  }
  return latin1Text(data);
};

/** How the page selects Type 3 font 5: from its Font resources, or only through a graphics state's Font entry (ISO 32000-1:2008, Table 58). */
const routes = [
  { route: 'its Font resources', page: '/Resources<</Font<</F 5 0 R>>>>', objects: [] },
  { route: 'a graphics state', page: '/Resources<</ExtGState<</GS1 8 0 R>>>>', objects: [{ number: 8, body: '<</Type/ExtGState/Font[5 0 R 12]>>' }] },
] as const;

const RED_GLYPH = { number: 6, body: streamBody('', '1000 0 d0 1 0 0 rg 0 0 5 5 re f') };

/** The glyph content the pass writes for font 5 with `subtype`, reached through `page`. */
const convertedGlyph = (page: string, objects: ReadonlyArray<TestObject>, subtype: string): { glyphs: number; content: string } => {
  const document = carrierPdf(page, [...objects, RED_GLYPH, { number: 5, body: type3(6, '/Resources<<>>', subtype) }, { number: 13, body: '/Type3' }]);
  const { glyphs } = convertOtherCarriers(document, OPTIONS);
  return { glyphs, content: streamText(document, 6) };
};

describe('Type 3 fonts whose Subtype is an indirect name', () => {
  it.each(routes)('converts the glyph colours of a font reached through $route', ({ page, objects }) => {
    const direct = convertedGlyph(page, objects, '/Subtype/Type3');
    expect(direct.content).not.toBe('1000 0 d0 1 0 0 rg 0 0 5 5 re f');
    expect(convertedGlyph(page, objects, '/Subtype 13 0 R')).toStrictEqual({ glyphs: 1, content: direct.content });
  });
});
