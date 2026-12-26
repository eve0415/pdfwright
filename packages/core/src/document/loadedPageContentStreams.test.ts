import type { PageContentStreams } from '../content/pageContent.ts';
import type { TestObject } from '../testing/pdfBuilder.ts';
import type { LoadOptions } from './loadDocument.ts';

import { describe, expect, it } from 'vitest';

import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { deflateZlib } from '../flate/deflate.ts';
import { pdfReference } from '../object/pdfObject.ts';
import { buildPdf, latin1Bytes, latin1Text, streamBody } from '../testing/pdfBuilder.ts';

import { createBudget } from './budget.ts';
import { loadDocument } from './loadDocument.ts';

// A one-page document whose page dictionary holds `extra`, with further objects from 9 on.
const pdf = (extra: string, objects: ReadonlyArray<TestObject>): Uint8Array =>
  buildPdf([
    {
      xref: 'classic',
      objects: [
        { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
        { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
        { number: 3, body: `<</Type/Page/Parent 2 0 R/MediaBox[0 0 10 10]/Resources<<>>${extra}>>` },
        ...objects,
      ],
      trailer: '/Root 1 0 R',
    },
  ]).bytes;

const stream = (number: number, data: string, dictionary = ''): TestObject => ({ number, body: streamBody(dictionary, data) });

const STREAMS = [stream(9, '0 g'), stream(10, '1 g')];

const streamsOf = (extra: string, objects: ReadonlyArray<TestObject> = STREAMS): PageContentStreams =>
  loadDocument(pdf(extra, objects)).page(0).contentStreams();

const entry = (index: number, objectNumber: number, data: string): PageContentStreams['streams'][number] => ({
  index,
  reference: pdfReference(objectNumber, 0),
  data: latin1Bytes(data),
});

// With no parsed object kept between reads, the document's caches count nothing, so that the held figures below are the cross-reference index, the decodes and the entries alone.
// Each entry returned is counted at 320 bytes beside its array's.
const UNCACHED = { parsedObjectCacheBytes: 0 } as const satisfies LoadOptions;

// An unfiltered stream of 3,000 bytes and a Flate stream that decodes to 1,000, so that the second decode holds more than the array it returns.
const FIRST = 'a'.repeat(3000);
const SECOND = 'b'.repeat(1000);
const SECOND_FLATE = { number: 10, body: streamBody('/Filter/FlateDecode', latin1Text(deflateZlib(latin1Bytes(SECOND)))) } as const satisfies TestObject;
const heldPdf = pdf('/Contents[9 0 R 10 0 R]', [stream(9, FIRST), SECOND_FLATE]);
// The peak, while the second stream decodes: the cross-reference index of 11 object numbers at 16 bytes each (176), the first entry (320) and its array (3,000), and the 2,024 bytes the Flate decode holds at its peak, which decodeStream of that stream alone bounds at 2,200; with the first entry or the decode not counted, the peak would be lower.
const HELD = 5520;

// Two streams of 300 and 200 bytes, each within a limit of 499 bytes and together past it.
const decodedPdf = pdf('/Contents[9 0 R 10 0 R]', [stream(9, 'c'.repeat(300)), stream(10, 'd'.repeat(200))]);

const lengths = ({ streams }: PageContentStreams): ReadonlyArray<number> => streams.map(({ data }) => data.length);

// The reason and message of the ResourceLimitError `run` throws; undefined when it returns.
const refusalOf = (run: () => void): readonly [string, string] | undefined => {
  try {
    run();
  } catch (error: unknown) {
    if (!(error instanceof ResourceLimitError)) {
      throw error;
    }
    return [error.reason, error.message];
  }
  return undefined;
};

describe('a page’s decoded content streams', () => {
  it('reads a single stream, a direct array and an indirect array in their order', () => {
    expect([
      streamsOf('/Contents 9 0 R'),
      streamsOf('/Contents[10 0 R 9 0 R]'),
      streamsOf('/Contents 11 0 R', [...STREAMS, { number: 11, body: '[10 0 R 9 0 R]' }]),
    ]).toStrictEqual([
      { streams: [entry(0, 9, '0 g')], warnings: [] },
      { streams: [entry(0, 10, '1 g'), entry(1, 9, '0 g')], warnings: [] },
      { streams: [entry(0, 10, '1 g'), entry(1, 9, '0 g')], warnings: [] },
    ]);
  });

  it('skips a null item and a reference to a missing object without a warning', () => {
    expect([streamsOf('/Contents[9 0 R null 10 0 R]'), streamsOf('/Contents[9 0 R 99 0 R 10 0 R]'), streamsOf('/Contents 99 0 R')]).toStrictEqual([
      { streams: [entry(0, 9, '0 g'), entry(2, 10, '1 g')], warnings: [] },
      { streams: [entry(0, 9, '0 g'), entry(2, 10, '1 g')], warnings: [] },
      { streams: [], warnings: [] },
    ]);
  });

  it('warns of an item that is not a stream and of one that cannot be decoded, and still reads the streams after them', () => {
    const { streams, warnings } = streamsOf('/Contents[9 0 R 7 12 0 R 10 0 R]', [...STREAMS, stream(12, 'x', '/Filter/Unknown')]);
    // Each detail names the item before the error's own message.
    expect([streams, warnings.map(warning => ({ ...warning, detail: warning.detail.slice(0, warning.detail.indexOf(':')) }))]).toStrictEqual([
      [entry(0, 9, '0 g'), entry(3, 10, '1 g')],
      [
        { code: 'content-unreadable', detail: 'content stream 1 cannot be read' },
        { code: 'content-unreadable', detail: 'content stream 2 cannot be read', reason: 'stream-filter' },
      ],
    ]);
  });

  it('keeps 1,024 warnings and counts the rest in one warnings-truncated warning', () => {
    const kept = Array.from({ length: 1024 }, (_, index) => ({
      code: 'content-unreadable',
      detail: `content stream ${String(index)} cannot be read: content stream ${String(index)} is not a stream`,
    }));
    expect([streamsOf(`/Contents[${'1 '.repeat(1024)}]`), streamsOf(`/Contents[${'1 '.repeat(1025)}]`)]).toStrictEqual([
      { streams: [], warnings: kept },
      { streams: [], warnings: [...kept, { code: 'warnings-truncated', detail: '1 further warnings were not kept past the first 1024' }] },
    ]);
  });

  it('returns a stream appendContent added', () => {
    const page = loadDocument(pdf('/Contents 9 0 R', STREAMS)).page(0);
    page.appendContent(latin1Bytes('1 0 0 RG'), { isolate: false });
    const { streams, warnings } = page.contentStreams();
    expect([streams.map(({ index, data }) => [index, latin1Text(data)]), streams[0]?.reference, warnings]).toStrictEqual([
      [
        [0, '0 g'],
        [1, '\n1 0 0 RG'],
      ],
      pdfReference(9, 0),
      [],
    ]);
  });

  it('returns arrays of the caller’s own', () => {
    const document = loadDocument(pdf('/Contents 9 0 R', STREAMS));
    const [first] = document.page(0).contentStreams().streams;
    first?.data.fill(0x58);
    if (first !== undefined) {
      first.reference.objectNumber = 10;
    }
    expect([document.decodeStream(pdfReference(9, 0)).data, document.page(0).contentStreams().streams]).toStrictEqual([
      latin1Bytes('0 g'),
      [entry(0, 9, '0 g')],
    ]);
  });

  it.each([
    ['unfiltered', stream(10, 'e'.repeat(2000))],
    ['Flate', { number: 10, body: streamBody('/Filter/FlateDecode', latin1Text(deflateZlib(latin1Bytes('f'.repeat(2000))))) }],
  ] as const)('charges what read of the page and decodeStream of each stream charge, for a %s stream', (_, second) => {
    const bytes = pdf('/Contents[9 0 R 10 0 R]', [stream(9, 'g'.repeat(1500)), second]);
    const measured = loadDocument(bytes);
    const measuredPage = measured.page(0);
    const measuredBudget = createBudget([measured]);
    measuredBudget.run(() => measuredPage.contentStreams());
    const independent = loadDocument(bytes);
    const independentPage = independent.page(0);
    const independentBudget = createBudget([independent]);
    independentBudget.run(() => {
      independent.read(independentPage.reference);
      independent.decodeStream(pdfReference(9, 0));
      independent.decodeStream(pdfReference(10, 0));
    });
    expect(measuredBudget.processedBytes.spent).toBe(independentBudget.processedBytes.spent);
  });

  it('bounds the streams together by maxDecodedBytes, through the option and the document’s limit', () => {
    expect(lengths(loadDocument(decodedPdf).page(0).contentStreams({ maxDecodedBytes: 500 }))).toStrictEqual([300, 200]);
    expect(lengths(loadDocument(decodedPdf, { maxDecodedBytes: 500 }).page(0).contentStreams())).toStrictEqual([300, 200]);
    const refused = ['max-decoded-bytes', 'the content of a page decodes to more than maxDecodedBytes (499 bytes)'];
    expect(refusalOf(() => loadDocument(decodedPdf).page(0).contentStreams({ maxDecodedBytes: 499 }))).toStrictEqual(refused);
    expect(refusalOf(() => loadDocument(decodedPdf, { maxDecodedBytes: 499 }).page(0).contentStreams())).toStrictEqual(refused);
    // The option only lowers the document's limit.
    expect(refusalOf(() => loadDocument(decodedPdf, { maxDecodedBytes: 499 }).page(0).contentStreams({ maxDecodedBytes: 500 }))).toStrictEqual(refused);
  });

  it('keeps each array counted while the later streams decode, under the option and LoadOptions.maxHeldBytes', () => {
    const capped = (maxHeldBytes: number) => loadDocument(heldPdf, { ...UNCACHED, maxHeldBytes, maxLoadHeldBytes: Infinity });
    expect(lengths(loadDocument(heldPdf, UNCACHED).page(0).contentStreams({ maxHeldBytes: HELD }))).toStrictEqual([3000, 1000]);
    expect(lengths(capped(HELD).page(0).contentStreams())).toStrictEqual([3000, 1000]);
    expect(
      refusalOf(() =>
        loadDocument(heldPdf, UNCACHED)
          .page(0)
          .contentStreams({ maxHeldBytes: HELD - 1 }),
      )?.[0],
    ).toBe('max-held-bytes');
    expect(
      refusalOf(() =>
        capped(HELD - 1)
          .page(0)
          .contentStreams(),
      )?.[0],
    ).toBe('max-held-bytes');
    // The option only lowers the document's cap.
    expect(
      refusalOf(() =>
        capped(HELD - 1)
          .page(0)
          .contentStreams({ maxHeldBytes: HELD }),
      )?.[0],
    ).toBe('max-held-bytes');
  });

  it('counts its arrays in the bound of a call it runs inside, each time it is called', () => {
    // Object 11 names its filter through object 12, so that onIndirectRead runs inside the decode.
    const bytes = pdf('/Contents[9 0 R 10 0 R]', [
      stream(9, FIRST),
      SECOND_FLATE,
      stream(11, '41>', '/Filter 12 0 R'),
      { number: 12, body: '/ASCIIHexDecode' },
    ]);
    const read = (maxHeldBytes: number): ReadonlyArray<ReadonlyArray<number>> => {
      const document = loadDocument(bytes, UNCACHED);
      const page = document.page(0);
      const lengths: Array<ReadonlyArray<number>> = [];
      document.decodeStream(pdfReference(11, 0), {
        maxHeldBytes,
        onIndirectRead: () => {
          lengths.push(
            page.contentStreams().streams.map(({ data }) => data.length),
            page.contentStreams().streams.map(({ data }) => data.length),
          );
        },
      });
      return lengths;
    };
    // As HELD, with an index of 13 object numbers.
    const enclosing = 5552;
    expect(read(enclosing)).toStrictEqual([
      [3000, 1000],
      [3000, 1000],
    ]);
    expect(refusalOf(() => read(enclosing - 1))?.[0]).toBe('max-held-bytes');
  });

  it('counts each entry it returns in the held bound', () => {
    // Three references to one empty stream, so that only the entries are counted beside the cross-reference index of 10 object numbers (160).
    const bytes = pdf('/Contents[9 0 R 9 0 R 9 0 R]', [stream(9, '')]);
    const read = (maxHeldBytes: number) => loadDocument(bytes, UNCACHED).page(0).contentStreams({ maxHeldBytes });
    expect(lengths(read(160 + 3 * 320))).toStrictEqual([0, 0, 0]);
    expect(refusalOf(() => read(160 + 3 * 320 - 1))?.[0]).toBe('max-held-bytes');
  });

  it.each([null, 'all'])('refuses the options %o', options => {
    const page = loadDocument(pdf('/Contents 9 0 R', STREAMS)).page(0);
    // @ts-expect-error -- a caller without type checking can pass options that are not an object.
    const call = () => page.contentStreams(options);
    expect(call).toThrow(InvalidArgumentError);
    expect(call).toThrow(expect.objectContaining({ reason: 'stream-options' }));
  });

  it.each([
    ['maxDecodedBytes', -1],
    ['maxDecodedBytes', 1.5],
    ['maxDecodedBytes', '500'],
    ['maxDecodedBytes', null],
    ['maxHeldBytes', -1],
    ['maxHeldBytes', Number.NaN],
    ['maxHeldBytes', Number.POSITIVE_INFINITY],
  ] as const)('refuses %s %o', (name, value) => {
    const page = loadDocument(pdf('/Contents 9 0 R', STREAMS)).page(0);
    const options = Object.defineProperty({ maxDecodedBytes: 0, maxHeldBytes: 0 }, name, { value });
    const call = () => page.contentStreams(options);
    expect(call).toThrow(InvalidArgumentError);
    expect(call).toThrow(expect.objectContaining({ reason: 'invalid-limit', argument: `options.${name}` }));
  });

  it('accepts limits of 0 for a page without content', () => {
    expect(
      loadDocument(pdf('', []))
        .page(0)
        .contentStreams({ maxDecodedBytes: 0, maxHeldBytes: 2 ** 40 }),
    ).toStrictEqual({ streams: [], warnings: [] });
  });
});
