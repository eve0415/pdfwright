import type { LoadedDocument } from '../document/loadDocument.ts';
import type { PagePaint } from '../inspect/paints/walkPaints.ts';

import { beforeAll, expect, it } from 'vitest';

import { loadDocument } from '../document/loadDocument.ts';
import { listColorants } from '../inspect/colorants/listColorants.ts';
import { listFonts } from '../inspect/fonts/listFonts.ts';
import { walkPaints } from '../inspect/paints/walkPaints.ts';
import { extractText } from '../inspect/text/extractText.ts';
import { streamBody } from '../testing/pdfBuilder.ts';
import { textPdfBytes } from '../testing/textPdf.ts';

import { KEPT_FORM_FILTER_OBJECT, keptFormContentPage } from './keptFormContentFixture.ts';

const readPaints = (document: LoadedDocument, forms: 'every-draw' | 'once-per-state') => {
  const paints: Array<PagePaint> = [];
  const walk = walkPaints(
    document,
    0,
    paint => {
      paints.push(paint);
    },
    { forms },
  );
  return { walk, paints };
};

type Inspection = (
  document: LoadedDocument,
) => ReturnType<typeof readPaints> | ReturnType<typeof extractText> | ReturnType<typeof listColorants> | ReturnType<typeof listFonts>;

const inspections: ReadonlyArray<readonly [string, Inspection, number]> = [
  ['walkPaints (every-draw)', document => readPaints(document, 'every-draw'), 1],
  ['walkPaints (once-per-state)', document => readPaints(document, 'once-per-state'), 1],
  ['extractText', document => extractText(document, 0), 0],
  ['listColorants', listColorants, 0],
  ['listFonts', listFonts, 0],
];

const inspected = (bytes: Uint8Array, inspect: Inspection) => {
  let filterReads = 0;
  const document = loadDocument(bytes, {
    parsedObjectCacheBytes: 0,
    beforeRead: read => {
      if (read.kind === 'object' && read.objectNumber === KEPT_FORM_FILTER_OBJECT) {
        filterReads++;
      }
    },
  });
  const output = inspect(document);
  return { output, filterReads };
};

let atLimit: Uint8Array;
let pastLimit: Uint8Array;

beforeAll(() => {
  atLimit = keptFormContentPage(2_097_152, 2_097_152);
  pastLimit = keptFormContentPage(2_097_152, 2_097_153);
});

it.each(inspections)('%s keeps 4 MiB of form content and decodes again one byte past it', (_entry, inspect, syntaxReads) => {
  const at = inspected(atLimit, inspect);
  const past = inspected(pastLimit, inspect);
  expect(past.output).toStrictEqual(at.output);
  // Each decode of /B parses its filter once. The content kept from the second draw serves the third only when both forms fit.
  // walkPaints also reads the filter's original syntax after interpretation.
  expect([at.filterReads, past.filterReads]).toStrictEqual([2 + syntaxReads, 3 + syntaxReads]);
});

const filterReadsAfter = (precedingForms: number): number => {
  const indexes = Array.from({ length: precedingForms }, (_, index) => index);
  const form = '/Type/XObject/Subtype/Form/BBox[0 0 1 1]';
  const bytes = textPdfBytes({
    pages: [
      {
        content: `${indexes.map(index => `/F${String(index)} Do\n`).join('')}/B Do /B Do /B Do`,
        resources: `/XObject<</B 101 0 R${indexes.map(index => `/F${String(index)} ${String(200 + index)} 0 R`).join('')}>>`,
      },
    ],
    objects: [
      { number: 101, body: streamBody(`${form}/Filter ${String(KEPT_FORM_FILTER_OBJECT)} 0 R`, '>') },
      { number: KEPT_FORM_FILTER_OBJECT, body: '/ASCIIHexDecode' },
      ...indexes.map(index => ({ number: 200 + index, body: streamBody(form, '') })),
    ],
  });
  return inspected(bytes, document => extractText(document, 0)).filterReads;
};

it('tracks 8,192 form streams for keeping, including those drawn once', () => {
  expect([filterReadsAfter(8191), filterReadsAfter(8192)]).toStrictEqual([2, 3]);
});
