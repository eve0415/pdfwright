import type { DocumentInternals } from '../document/documentInternals.ts';
import type { PagePaint } from '../inspect/paints/walkPaints.ts';
import type { TestObject } from '../testing/pdfBuilder.ts';
import type { PageContent } from './pageContent.ts';

import { describe, expect, it } from 'vitest';

import { internalsOf, withDocumentOperation } from '../document/documentInternals.ts';
import { loadDocument } from '../document/loadDocument.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { listColorants } from '../inspect/colorants/listColorants.ts';
import { listFonts } from '../inspect/fonts/listFonts.ts';
import { walkPaints } from '../inspect/paints/walkPaints.ts';
import { extractText } from '../inspect/text/extractText.ts';
import { matchText } from '../inspect/text/matchText.ts';
import { pdfReference } from '../object/pdfObject.ts';
import { streamDescriptorBytes } from '../object/streamBytes.ts';
import { currentMeter } from '../operation/operation.ts';
import { inOperationOf } from '../testing/inOperation.ts';
import { latin1Bytes, latin1Text, streamBody } from '../testing/pdfBuilder.ts';
import { textPdfBytes } from '../testing/textPdf.ts';
import { unreadableContentInternals } from '../testing/unreadableContent.ts';

import { pageContent as pageContentRaw } from './pageContent.ts';

const pageContent = inOperationOf(pageContentRaw);

const stream = (number: number, data: string, dictionary = ''): TestObject => ({ number, body: streamBody(dictionary, data) });

// The default limit of loadDocument.
const DEFAULT_MAX_DECODED_BYTES = 16 * 1024 * 1024;

const documentWith = (entries: string, objects: ReadonlyArray<TestObject>, maxDecodedBytes: number): DocumentInternals => {
  const parts = internalsOf(loadDocument(textPdfBytes({ pages: [{ entries }], objects }), { maxDecodedBytes }));
  if (parts === undefined) {
    throw new Error('the document has no internals');
  }
  return parts;
};

const contentOf = (entries: string, objects: ReadonlyArray<TestObject> = [], maxDecodedBytes = DEFAULT_MAX_DECODED_BYTES): PageContent => {
  const document = documentWith(entries, objects, maxDecodedBytes);
  const [page] = document.pages;
  if (page === undefined) {
    throw new Error('the document has no page');
  }
  return pageContent(document, page);
};

const STREAMS = [stream(111, '0 g'), stream(112, '1 g')];

describe('page content', () => {
  it('reads a single stream and the streams of an array, in order', () => {
    expect([contentOf('/Contents 111 0 R', STREAMS), contentOf('/Contents[112 0 R 111 0 R]', STREAMS)]).toStrictEqual([
      { streams: [latin1Bytes('0 g')], indexes: [0], problems: [] },
      { streams: [latin1Bytes('1 g'), latin1Bytes('0 g')], indexes: [0, 1], problems: [] },
    ]);
  });

  it('reads Contents that is a reference to an array', () => {
    expect(contentOf('/Contents 120 0 R', [...STREAMS, { number: 120, body: '[111 0 R 112 0 R]' }])).toStrictEqual({
      streams: [latin1Bytes('0 g'), latin1Bytes('1 g')],
      indexes: [0, 1],
      problems: [],
    });
  });

  it('gives nothing for a page without Contents', () => {
    expect(contentOf('')).toStrictEqual({ streams: [], indexes: [], problems: [] });
  });

  it('skips null and references to missing objects without a problem, keeping the indexes of the streams it reads', () => {
    // ISO 32000-1:2008, 7.3.10: "An indirect reference to an undefined object shall not be considered an error by a conforming reader; it shall be treated as a reference to the null object."
    expect(contentOf('/Contents[null 199 0 R 111 0 R]', STREAMS)).toStrictEqual({ streams: [latin1Bytes('0 g')], indexes: [2], problems: [] });
  });

  it.each([
    ['is not a stream', { number: 110, body: '<</A 1>>' }, { detail: 'content stream 0 cannot be read: content stream 0 is not a stream' }],
    [
      'has a filter that is not supported',
      stream(110, '0 g', '/Filter/NoSuchFilter'),
      { detail: 'content stream 0 cannot be read: the NoSuchFilter filter is not supported for decoding', reason: 'stream-filter' },
    ],
    ['does not parse', { number: 110, body: '<</A [ 1 2' }, { detail: 'content stream 0 cannot be read: unexpected keyword endobj' }],
    [
      'has damaged Flate data',
      stream(110, 'xyz', '/Filter/FlateDecode'),
      { detail: 'content stream 0 cannot be read: invalid zlib header', reason: 'stream-data' },
    ],
  ])('reports an item of Contents that %s, with the reason of the error behind it, and reads the others', (_, item, problem) => {
    const { streams, indexes, problems } = contentOf('/Contents[110 0 R 112 0 R]', [...STREAMS, item]);
    expect([streams, indexes, problems]).toStrictEqual([[latin1Bytes('1 g')], [1], [problem]]);
  });

  it('reports Contents that cannot be parsed without throwing', () => {
    const { streams, problems } = contentOf('/Contents 120 0 R', [{ number: 120, body: '<</A (unterminated' }]);
    expect([streams, problems]).toStrictEqual([[], [{ detail: "the page's Contents cannot be read: unterminated literal string" }]]);
  });

  it('gives each problem the reason of the error behind it', () => {
    const document = unreadableContentInternals();
    const [page] = document.pages;
    if (page === undefined) {
      throw new Error('the document has no page');
    }
    const { indexes, problems } = pageContent(document, page);
    expect([indexes, problems]).toStrictEqual([
      [2],
      [
        { detail: 'content stream 0 cannot be read: invalid zlib header', reason: 'stream-data' },
        { detail: 'content stream 1 cannot be read: the JBIG2Decode filter is not supported for decoding', reason: 'stream-filter' },
        { detail: 'content stream 3 cannot be read: object 7 is not at its cross-reference offset', reason: 'xref-entry-offset' },
      ],
    ]);
  });

  it('reads streams that together decode to maxDecodedBytes and refuses one byte more', () => {
    // '0 g' and '1 g' decode to 3 bytes each.
    expect(contentOf('/Contents[111 0 R 112 0 R]', STREAMS, 6).indexes).toStrictEqual([0, 1]);
    expect(() => contentOf('/Contents[111 0 R 112 0 R]', STREAMS, 5)).toThrow(ResourceLimitError);
    expect(() => contentOf('/Contents[111 0 R 112 0 R]', STREAMS, 5)).toThrow(expect.objectContaining({ reason: 'max-decoded-bytes' }));
  });
});

const contentFile = (content: string) => {
  const bytes = textPdfBytes({
    pages: [{ content, resources: '/Font<</F1 100 0 R>>' }],
    objects: [{ number: 100, body: '<</Type/Font/Subtype/Type1/BaseFont/Helvetica/Encoding/WinAnsiEncoding>>' }],
  });
  const start = latin1Text(bytes).indexOf('\nstream\n') + '\nstream\n'.length;
  return { bytes, start };
};

const readInspections = (document: ReturnType<typeof loadDocument>) =>
  withDocumentOperation(document, () => {
    const paints: Array<PagePaint> = [];
    const walk = walkPaints(document, 0, paint => {
      paints.push(paint);
      return undefined;
    });
    const cost = currentMeter().used;
    const text = extractText(document, 0);
    return { value: { paints, walk, text, matched: matchText(text, 'First Second'), colorants: listColorants(document), fonts: listFonts(document) }, cost };
  });

it('walks segmented page content without a cached join and keeps paints, text, fonts, colorants and warnings', () => {
  const content = 'q % comment\r\n0.15 0.6 0.3 rg 2 4 17 8 re f BT /F1 12 Tf 15 40 Td [(First) -80 <5365636f6e64>] TJ ET Mystery Q';
  const { bytes, start } = contentFile(content);
  const contiguous = readInspections(loadDocument(bytes));
  const cuts = [start + 3, start + 15, start + 61, start + content.length - 8];
  const spans = [
    bytes.subarray(0, cuts[0]),
    bytes.subarray(cuts[0], cuts[1]),
    bytes.subarray(cuts[1], cuts[2]),
    bytes.subarray(cuts[2], cuts[3]),
    bytes.subarray(cuts[3]),
  ];
  const document = loadDocument(spans);
  const split = readInspections(document);
  expect(split.value).toStrictEqual(contiguous.value);
  expect(split.cost - contiguous.cost).toBe(streamDescriptorBytes(spans.length));
  const stored = document.encodedStream(pdfReference(4, 0)).data;
  const store = internalsOf(document)?.objects.store;
  if (store === undefined) {
    throw new Error('expected an object store');
  }
  withDocumentOperation(document, () => {
    const before = currentMeter().used;
    expect(store.joinStream(stored)).toStrictEqual(latin1Bytes(content));
    expect(currentMeter().used - before).toBe(content.length);
  });
});

it('reads segmented content at the decoded and execution byte limits and refuses a byte more', () => {
  const content = '0.2 g 1 3 5 7 re f';
  const { bytes, start } = contentFile(content);
  const spans = [bytes.subarray(0, start + 2), bytes.subarray(start + 2)];
  const document = loadDocument(spans, { maxDecodedBytes: content.length });
  const parts = internalsOf(document);
  const page = parts?.pages[0];
  if (parts === undefined || page === undefined) {
    throw new Error('expected a page');
  }
  expect(pageContent(parts, page).streams).toStrictEqual([document.encodedStream(pdfReference(4, 0)).data]);
  const painted: Array<PagePaint> = [];
  const paint = (value: PagePaint): undefined => {
    painted.push(value);
    return undefined;
  };
  const run = (input: ReturnType<typeof loadDocument>, maxContentBytes: number) => walkPaints(input, 0, paint, { maxContentBytes });
  expect(run(document, content.length)).toStrictEqual(run(loadDocument(bytes), content.length));
  expect(painted[0]).toStrictEqual(painted[1]);
  const before = () => run(document, content.length - 1);
  expect(before).toThrow(ResourceLimitError);
  expect(before).toThrow(expect.objectContaining({ reason: 'max-content-bytes' }));
  const decoded = () => run(loadDocument(spans, { maxDecodedBytes: content.length - 1 }), content.length);
  expect(decoded).toThrow(ResourceLimitError);
  expect(decoded).toThrow(expect.objectContaining({ reason: 'max-decoded-bytes' }));
});
