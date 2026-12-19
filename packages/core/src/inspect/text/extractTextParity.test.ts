import type { PagePaint } from '../paints/walkPaints.ts';

import { expect, it } from 'vitest';

import { isUint8Array } from '../../bytes/isUint8Array.ts';
import { readContentOperations } from '../../content/contentOperations.ts';
import { withDocumentOperation } from '../../document/documentInternals.ts';
import { loadDocument } from '../../document/loadDocument.ts';
import { currentMeter } from '../../document/operation.ts';
import { PdfDictionaryEntries, pdfReference } from '../../object/pdfObject.ts';
import { latin1Text, streamBody } from '../../testing/pdfBuilder.ts';
import { textPdfBytes } from '../../testing/textPdf.ts';
import { listColorants } from '../colorants/listColorants.ts';
import { listFonts } from '../fonts/listFonts.ts';
import { walkPaints } from '../paints/walkPaints.ts';

import { extractText } from './extractText.ts';
import { matchText } from './matchText.ts';

const isDictionaryEntries = (entry: unknown): entry is PdfDictionaryEntries =>
  typeof entry === 'object' && entry !== null && Reflect.getPrototypeOf(entry) === PdfDictionaryEntries.prototype;

// Preserve property order, undefined fields, literal bytes and every bit of each number.
const digest = async (value: unknown): Promise<string> => {
  const number = new DataView(new ArrayBuffer(8));
  const json = JSON.stringify(value, (_key, entry: unknown) => {
    if (entry === undefined) {
      return { undefined: true };
    }
    if (typeof entry === 'number') {
      number.setFloat64(0, entry);
      return { number: number.getBigUint64(0).toString(16).padStart(16, '0') };
    }
    if (isUint8Array(entry)) {
      return { bytes: [...entry] };
    }
    if (isDictionaryEntries(entry)) {
      return { entries: [...entry.entries()] };
    }
    return entry;
  });
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(json));
  return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('');
};

const fixture = (content: string, split: string | undefined): ReturnType<typeof loadDocument> => {
  const bytes = textPdfBytes({
    pages: [{ content, resources: '/Font<</F 101 0 R/H 102 0 R/V 106 0 R>>/Properties<</Hidden 105 0 R>>' }],
    catalog: '/OCProperties<</OCGs[105 0 R]/D<</BaseState/ON/OFF[105 0 R]>>>>',
    objects: [
      { number: 101, body: '<</Type/Font/Subtype/Type1/BaseFont/Helvetica/Encoding/WinAnsiEncoding>>' },
      { number: 102, body: '<</Type/Font/Subtype/Type0/BaseFont/Test/Encoding/Identity-H/DescendantFonts[103 0 R]/ToUnicode 104 0 R>>' },
      {
        number: 103,
        body: '<</Type/Font/Subtype/CIDFontType2/BaseFont/Test/CIDSystemInfo<</Registry(Adobe)/Ordering(Identity)/Supplement 0>>/DW 870>>',
      },
      { number: 104, body: streamBody('', '1 begincodespacerange <0000> <ffff> endcodespacerange 1 beginbfchar <002a> <5c71> endbfchar') },
      { number: 105, body: '<</Type/OCG/Name(Hidden)>>' },
      { number: 106, body: '<</Type/Font/Subtype/Type0/BaseFont/Test/Encoding/Identity-V/DescendantFonts[107 0 R]/ToUnicode 104 0 R>>' },
      {
        number: 107,
        body: '<</Type/Font/Subtype/CIDFontType2/BaseFont/Test/CIDSystemInfo<</Registry(Adobe)/Ordering(Identity)/Supplement 0>>/DW 870/W2[42[-1130 270 915]]>>',
      },
    ],
  });
  if (split === undefined) {
    return loadDocument(bytes);
  }
  const start = latin1Text(bytes).indexOf(split);
  if (start < 0) {
    throw new Error('the content span boundary was not found');
  }
  const cut = start + split.length;
  return loadDocument([bytes.subarray(0, cut), bytes.subarray(cut)]);
};

it.each([
  {
    name: 'unclipped simple and Type0 text',
    content: 'q 0.25 -1 1 0.1 50 90 cm BT /H 13 Tf [<002a> -35 <002a>] TJ ET Q BT /F 10 Tf 1 0.02 0.1 1 100 200 Tm [(AB) 24 (BA)] TJ ET',
    intended: '山山 ABBA',
    split: undefined,
    expected: '753b680ea7708673bb652a303d9a26d08342ad19e76ef3079f6b78e85d45eb6b',
  },
  {
    name: 'covers, clips and hidden optional content',
    content: 'q 10 18 9 13 re W n BT /F 10 Tf 10 20 Td (ABC) Tj ET Q 9 17 8 14 re f /OC /Hidden BDC BT /F 12 Tf 30 60 Td (Hidden) Tj ET EMC Mystery',
    intended: 'BC',
    split: undefined,
    expected: '869a5d0b27e9cbe45176b32ddfa12f2b33201ac0e563178a179c9d2ba033f50f',
  },
  {
    name: 'skewed and rotated vertical text with fractional offsets',
    content: 'BT /V 1 Tf 0.69 -0.79 -10 0.001 139.56 170.53 Tm <002a> Tj /V 11.7 Tf 0.6 0.8 -0.8 0.6 253.17 384.93 Tm <002a> Tj ET',
    intended: '山山',
    split: undefined,
    expected: '88aecae512752c6658439d68a1f4d4251d52a5df3255b78c9fee04d0c7cfa7f3',
  },
  {
    name: 'plain, escaped, nested and split literal strings',
    content:
      '/Span <</MCID 7/ActualText (Literal text)>> BDC BT /F 10 Tf 20 30 Td [(Plain) 20 (AcrossSpans) (a(b)c) ' +
      String.raw`(d\re\nf\tg\bh\fi\(j\)k\\l\qm\7\40\103\777n)` +
      ' (A\\\rB\\\r\nC\\\nD\rE\r\nF\nG)] TJ ET EMC',
    intended: 'Literal text',
    split: '(Across',
    expected: 'ce62b5a3cb885c7b0d1a861d636c5c0fc1dd5d6f990b0fb5e50dea1b7ab42de4',
  },
])('preserves complete inspection results and charges for $name', async ({ content, intended, split, expected }) => {
  const document = fixture(content, split);
  const measure = <T>(run: () => T): readonly [T, number] => withDocumentOperation(document, () => [run(), currentMeter().used]);
  const text = measure(() => extractText(document, 0));
  const ignored = measure(() => extractText(document, 0, { optionalContent: 'ignore' }));
  const matched = measure(() => matchText(text[0], intended));
  const painted = measure(() => {
    const paints: Array<PagePaint> = [];
    const walk = walkPaints(document, 0, paint => {
      paints.push(paint);
      return undefined;
    });
    return { paints, walk };
  });
  const colorants = measure(() => listColorants(document));
  const fonts = measure(() => listFonts(document));
  const stored = document.encodedStream(pdfReference(4, 0)).data;
  const operations = measure(() => {
    const reader = readContentOperations(stored);
    const yielded = [];
    for (let step = reader.next(); ; step = reader.next()) {
      if (step.done === true) {
        return { yielded, left: step.value };
      }
      yielded.push(step.value);
    }
  });
  expect(await digest({ text, ignored, matched, painted, colorants, fonts, operations })).toBe(expected);
});
