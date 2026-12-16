// Pages whose content and resources meet objects and streams that cannot be read for different reasons, for the tests of the reasons inspection warnings carry. Internal to the tests, not exported from testing.ts.

import type { InspectWarning } from '../content/inspectWarning.ts';
import type { DocumentInternals } from '../document/documentInternals.ts';
import type { LoadedDocument } from '../document/loadDocument.ts';
import type { TestSection } from './pdfBuilder.ts';

import { internalsOf } from '../document/documentInternals.ts';
import { loadDocument } from '../document/loadDocument.ts';

import { buildPdf, latin1Bytes, streamBody } from './pdfBuilder.ts';

// A classic cross-reference entry in use at `offset`, generation 0 (ISO 32000-1:2008, 7.5.4).
const entryLine = (offset: number): string => `${String(offset).padStart(10, '0')} 00000 n`;

const FORM = '/Type/XObject/Subtype/Form/BBox[0 0 10 10]';

/** Loads the sections with the cross-reference entries of `misplaced` pointing one byte past their objects, under `headerValidation: 'on-read'` so that each fails where it is read with `xref-entry-offset`. */
export const loadMisplaced = (sections: ReadonlyArray<TestSection>, misplaced: ReadonlyArray<number>): LoadedDocument => {
  const pdf = buildPdf(sections);
  let text = pdf.text;
  for (const number of misplaced) {
    const offset = pdf.offsets.get(number);
    if (offset === undefined) {
      throw new Error(`object ${String(number)} has no offset`);
    }
    text = text.replace(entryLine(offset), entryLine(offset + 1));
  }
  return loadDocument(latin1Bytes(text), { headerValidation: 'on-read' });
};

/**
 * One page, loaded with `headerValidation: 'on-read'` so that a misplaced object fails where it is read with `xref-entry-offset`.
 * Contents is [4 0 R 5 0 R 6 0 R 7 0 R]: damaged Flate data, JBIG2Decode data, the stream that draws, and a misplaced object, which ends the reading of Contents after the stream that draws.
 * That stream draws the forms X (misplaced), Y (an object that does not parse, for an error with no reason), Z (JBIG2Decode) and W (a Filter that is not a name), paints inside marked content whose optional content configuration is misplaced, and shows text in a font whose Widths is misplaced.
 * The colour space CS0, which no content selects, has a misplaced alternate space.
 */
export const unreadableContentDocument = (): LoadedDocument =>
  loadMisplaced(
    [
      {
        xref: 'classic',
        objects: [
          { number: 1, body: '<</Type/Catalog/Pages 2 0 R/OCProperties 12 0 R>>' },
          { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
          {
            number: 3,
            body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 10 10]/Resources<</XObject<</X 8 0 R/Y 9 0 R/Z 10 0 R/W 11 0 R>>/Properties<</P0 13 0 R>>/Font<</F1 15 0 R>>/ColorSpace<</CS0[/Separation/Spot 16 0 R<</FunctionType 2/Domain[0 1]/C0[0]/C1[1]/N 1>>]>>>>/Contents[4 0 R 5 0 R 6 0 R 7 0 R]>>',
          },
          { number: 4, body: '<</Filter/FlateDecode/Length 6>>\nstream\nxyzxyz\nendstream' },
          { number: 5, body: '<</Filter/JBIG2Decode/Length 6>>\nstream\nxyzxyz\nendstream' },
          { number: 6, body: streamBody('', '/X Do /Y Do /Z Do /W Do /OC /P0 BDC 1 0 0 rg 0 0 10 10 re f EMC BT /F1 5 Tf (A) Tj ET') },
          { number: 7, body: streamBody('', '0 0 1 rg 0 0 5 5 re f') },
          { number: 8, body: streamBody(FORM, '0 1 0 rg 0 0 5 5 re f') },
          { number: 9, body: '<</A [ 1 2' },
          { number: 10, body: `<<${FORM}/Filter/JBIG2Decode/Length 6>>\nstream\nxyzxyz\nendstream` },
          { number: 11, body: `<<${FORM}/Filter 5/Length 6>>\nstream\nxyzxyz\nendstream` },
          { number: 12, body: '<</OCGs[13 0 R]/D<<>>>>' },
          { number: 13, body: '<</Type/OCG/Name(A)>>' },
          { number: 14, body: '[500]' },
          { number: 15, body: '<</Type/Font/Subtype/Type1/BaseFont/Helvetica/FirstChar 65/LastChar 65/Widths 14 0 R>>' },
          { number: 16, body: '/DeviceGray' },
        ],
        trailer: '/Root 1 0 R',
      },
    ],
    [7, 8, 12, 14, 16],
  );

/**
 * Two pages, loaded with `headerValidation: 'on-read'`.
 * The Resources of page 0 is the member of an object stream whose FlateDecode data is not zlib data, which fails with `stream-data`: loading reads each page's Resources, so a misplaced one would have the cross-reference data reconstructed instead.
 * Page 1 has a misplaced MediaBox, Pattern category and SeparationInfo, selects an Indexed space whose lookup is misplaced, and draws a form whose Matrix is misplaced.
 */
export const unreadableResourcesDocument = (): LoadedDocument =>
  loadMisplaced(
    [
      {
        xref: 'classic',
        objects: [
          { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
          { number: 2, body: '<</Type/Pages/Kids[3 0 R 4 0 R]/Count 2>>' },
          { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 10 10]/Resources 6 0 R/Contents 7 0 R>>' },
          {
            number: 4,
            body: '<</Type/Page/Parent 2 0 R/MediaBox 5 0 R/SeparationInfo 14 0 R/Resources<</ColorSpace<</CS0[/Indexed/DeviceRGB 0 9 0 R]>>/XObject<</X 11 0 R>>/Pattern 12 0 R>>/Contents 10 0 R>>',
          },
          { number: 5, body: '[0 0 10 10]' },
          { number: 7, body: streamBody('', '0 0 1 rg 0 0 5 5 re f') },
          { number: 9, body: '<00ff00>' },
          { number: 10, body: streamBody('', '/CS0 cs 0 sc 0 0 5 5 re f /X Do') },
          { number: 11, body: streamBody(`${FORM}/Matrix 13 0 R`, '0 0 1 rg 0 0 5 5 re f') },
          { number: 12, body: '<<>>' },
          { number: 13, body: '[1 0 0 1 0 0]' },
          { number: 14, body: '<</DeviceColorant/Cyan>>' },
        ],
        trailer: '/Root 1 0 R',
      },
      // ISO 32000-1:2008, 7.5.7: the object stream is indexed by a cross-reference stream (7.5.8), in an update section (7.5.6).
      {
        xref: 'stream',
        objects: [],
        objectStreams: [{ number: 20, dictionary: '/Filter/FlateDecode', members: [{ number: 6, body: '<<>>' }] }],
        trailer: '/Root 1 0 R',
      },
    ],
    [5, 9, 12, 13, 14],
  );

/** The internals of a document unreadableContentDocument loads. */
export const unreadableContentInternals = (): DocumentInternals => {
  const parts = internalsOf(unreadableContentDocument());
  if (parts === undefined) {
    throw new Error('the document has no internals');
  }
  return parts;
};

/** The warnings interpreting the page's content gives, in order, each with the reason of the error behind it where that error has one. */
export const UNREADABLE_CONTENT_WARNINGS: ReadonlyArray<InspectWarning> = [
  { code: 'content-unreadable', detail: 'content stream 0 cannot be read: invalid zlib header', reason: 'stream-data' },
  { code: 'content-unreadable', detail: 'content stream 1 cannot be read: the JBIG2Decode filter is not supported for decoding', reason: 'stream-filter' },
  { code: 'content-unreadable', detail: "the page's Contents cannot be read: object 7 is not at its cross-reference offset", reason: 'xref-entry-offset' },
  { code: 'content-unreadable', detail: 'an object cannot be read: object 8 is not at its cross-reference offset', reason: 'xref-entry-offset' },
  { code: 'content-unreadable', detail: 'an object cannot be read: unexpected keyword endobj' },
  {
    code: 'content-unreadable',
    detail: 'Do at offset 15 of content stream 2: the stream cannot be read: the JBIG2Decode filter is not supported for decoding',
    reason: 'stream-filter',
  },
  {
    code: 'content-unreadable',
    detail: 'Do at offset 21 of content stream 2: the stream cannot be read: a stream filter is not a name',
    reason: 'stream-filter',
  },
  {
    code: 'content-unreadable',
    detail: 'the optional content configuration reads 1 objects that cannot be read, the first: object 12 is not at its cross-reference offset',
    reason: 'xref-entry-offset',
  },
  { code: 'font-unreadable', detail: 'font 15.0: object 14 is not at its cross-reference offset', reason: 'xref-entry-offset' },
  { code: 'resource-missing', detail: 'Tj at offset 80 of content stream 2: no font is set' },
];

/** The warnings interpreting each page of unreadableResourcesDocument gives, in order. */
export const UNREADABLE_RESOURCES_WARNINGS: ReadonlyArray<ReadonlyArray<InspectWarning>> = [
  [{ code: 'content-unreadable', detail: 'the Resources of the page cannot be read: invalid zlib header', reason: 'stream-data' }],
  [{ code: 'content-unreadable', detail: 'an object cannot be read: object 13 is not at its cross-reference offset', reason: 'xref-entry-offset' }],
];
