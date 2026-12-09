import type { LoadedDocument } from '../document/loadDocument.ts';
import type { PagePaint } from '../inspect/paints/walkPaints.ts';

import { beforeAll, expect, it } from 'vitest';

import { loadDocument } from '../document/loadDocument.ts';
import { listColorants } from '../inspect/colorants/listColorants.ts';
import { listFonts } from '../inspect/fonts/listFonts.ts';
import { walkPaints } from '../inspect/paints/walkPaints.ts';
import { extractText } from '../inspect/text/extractText.ts';

import { COUNTED_FORM_FILTER_OBJECTS, KEPT_FORM_FILTER_OBJECT, keptFormContentPage, keptFormCountPage } from './keptFormContentFixture.ts';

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
  ['extractText', document => extractText(document, 0), 0],
  ['listColorants', listColorants, 0],
  ['listFonts', listFonts, 0],
];

const byteInspections: typeof inspections = [...inspections, ['walkPaints (once-per-state)', document => readPaints(document, 'once-per-state'), 1]];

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

it.each(byteInspections)('%s keeps 4 MiB of form content and decodes again one byte past it', (_entry, inspect, syntaxReads) => {
  const at = inspected(atLimit, inspect);
  const past = inspected(pastLimit, inspect);
  expect(past.output).toStrictEqual(at.output);
  // Each decode of /B parses its filter once. The content kept from the second draw serves the third only when both forms fit.
  // walkPaints also reads the filter's original syntax after interpretation.
  expect([at.filterReads, past.filterReads]).toStrictEqual([2 + syntaxReads, 3 + syntaxReads]);
});

let atAndPastCount: Uint8Array;
let withoutEmptyForms: Uint8Array;

beforeAll(() => {
  atAndPastCount = keptFormCountPage(true);
  withoutEmptyForms = keptFormCountPage(false);
});

it.each(inspections)('%s tracks the 65,536th form and decodes the next at every draw', (_entry, inspect, syntaxReads) => {
  const filterReads = new Map<number, number>();
  const document = loadDocument(atAndPastCount, {
    maxObjectValues: 200_000,
    parsedObjectCacheBytes: 0,
    beforeRead: read => {
      if (read.kind === 'object' && COUNTED_FORM_FILTER_OBJECTS.includes(read.objectNumber)) {
        filterReads.set(read.objectNumber, (filterReads.get(read.objectNumber) ?? 0) + 1);
      }
    },
  });
  expect(inspect(document)).toStrictEqual(inspect(loadDocument(withoutEmptyForms)));
  // The empty forms hold their slots after one draw, leaving only the first painted form room to keep its second decode.
  expect(COUNTED_FORM_FILTER_OBJECTS.map(number => filterReads.get(number))).toStrictEqual([2 + syntaxReads, 3 + syntaxReads]);
});
