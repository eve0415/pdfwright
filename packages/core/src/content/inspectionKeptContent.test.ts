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

import { COUNTED_FORM_FILTER_OBJECTS, KEPT_FORM_FILTER_OBJECT, keptFormContentPage, keptFormCountPage } from './testing/keptFormContentFixture.ts';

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
let pastRendererCount: Uint8Array;
let withoutRepeatedForms: Uint8Array;

const REPEATED_FORM_COUNT = 8193;

const repeatedFormPage = (drawForms: boolean): Uint8Array => {
  const forms = drawForms ? Array.from({ length: REPEATED_FORM_COUNT }, (_, index) => ({ name: `/F${String(index)}`, number: 200 + index })) : [];
  const form = '/Type/XObject/Subtype/Form/BBox[0 0 40 40]';
  const empty = streamBody(form, '');
  const counted = streamBody(`${form}/Filter ${String(KEPT_FORM_FILTER_OBJECT)} 0 R`, '>');
  const draws = drawForms ? forms.map(({ name }) => `${name} Do `.repeat(3)).join('') : 'n '.repeat(3 * REPEATED_FORM_COUNT);
  return textPdfBytes({
    pages: [
      {
        content: `${draws}BT /F 12 Tf 10 20 Td (A) Tj ET /S cs 0.6 sc 0 0 10 10 re f`,
        resources: `/XObject<<${forms.map(({ name, number }) => `${name} ${String(number)} 0 R`).join('')}>>/Font<</F 103 0 R>>/ColorSpace<</S[/Separation/Spot/DeviceGray<</FunctionType 2/Domain[0 1]/C0[1]/C1[0]/N 1>>]>>`,
      },
    ],
    objects: [
      { number: KEPT_FORM_FILTER_OBJECT, body: '/ASCIIHexDecode' },
      { number: 103, body: '<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>' },
      ...forms.map(({ number }, index) => ({ number, body: index === REPEATED_FORM_COUNT - 1 ? counted : empty })),
    ],
  });
};

beforeAll(() => {
  atAndPastCount = keptFormCountPage(true);
  withoutEmptyForms = keptFormCountPage(false);
  pastRendererCount = repeatedFormPage(true);
  withoutRepeatedForms = repeatedFormPage(false);
});

it.each(inspections)('%s keeps repeated form content past the renderer’s tracked stream count', (_entry, inspect, syntaxReads) => {
  const repeated = inspected(pastRendererCount, inspect);
  expect(repeated.output).toStrictEqual(inspect(loadDocument(withoutRepeatedForms)));
  expect(repeated.filterReads).toBe(2 + syntaxReads);
});

it('walkPaints tracks the 65,536th form and decodes the next at every draw', () => {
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
  expect(readPaints(document, 'every-draw')).toStrictEqual(readPaints(loadDocument(withoutEmptyForms), 'every-draw'));
  // The empty forms hold their slots after one draw, leaving only the first painted form room to keep its second decode.
  // walkPaints reads both filters again when it checks their original syntax.
  expect(COUNTED_FORM_FILTER_OBJECTS.map(number => filterReads.get(number))).toStrictEqual([3, 4]);
}, 180_000);
