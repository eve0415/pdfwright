import type { ReadonlyPdfObject } from '../object/publicObject.ts';
import type { LoadWarning } from '../parse/loadWarning.ts';
import type { RandomAccessSource } from '../parse/sourcePages.ts';
import type { RenderPageOptions } from '../render/renderPage.ts';
import type { TestObject } from '../testing/pdfBuilder.ts';
import type { SavedPdf } from '../write/savedPdf.ts';
import type { LoadOptions, LoadedDocument, SaveOptions } from './loadDocument.ts';
import type { DecodedStream } from './loadedStreams.ts';

import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import fograBytes from '../../../../tests/fixtures/icc/fogra28l.icc?icc-bytes';
import srgbBytes from '../../../../tests/fixtures/icc/sRGB.icm?icc-bytes';
import { convertToCmyk } from '../colorConvert/convertToCmyk.ts';
import { encodeAscii85 } from '../colorConvert/inlineAscii85.ts';
import { compareDocuments } from '../compare/compareDocuments.ts';
import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { ParseError } from '../error/parseError.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { UnsupportedFeatureError } from '../error/unsupportedFeatureError.ts';
import { deflateZlib } from '../flate/deflate.ts';
import { walkPaints } from '../inspect/paints/walkPaints.ts';
import { extractText } from '../inspect/text/extractText.ts';
import { pt } from '../length/length.ts';
import { readMetadata } from '../metadata/readMetadata.ts';
import { pdfName, pdfReference } from '../object/pdfObject.ts';
import { copyPage } from '../place/copyPage.ts';
import { placePage } from '../place/placePage.ts';
import { renderPage } from '../render/renderPage.ts';
import { gammaCurveTag, iccProfileBytes, sampledCurveTag } from '../testing/iccProfileBytes.ts';
import { dcJpeg } from '../testing/jpegFixture.ts';
import { buildPdf, latin1Bytes, latin1Text, streamBody } from '../testing/pdfBuilder.ts';
import { syntheticTrueType } from '../testing/syntheticTrueType.ts';

import { createBudget } from './budget.ts';
import { loadDocument } from './loadDocument.ts';
import { createDocument } from './pdfDocument.ts';
import { rect } from './rect.ts';

const PAGE = 4096;
const SIZE: RenderPageOptions = { size: { kind: 'fit', width: 12, height: 24 } };

// A source over `bytes` that records each read as its offset and length, and runs `before` first, which can make a read fail.
const sourceOf = (
  bytes: Uint8Array,
  reads: Array<readonly [number, number]> = [],
  before?: (offset: number, target: Uint8Array) => number | undefined,
): RandomAccessSource => ({
  byteLength: bytes.length,
  read(offset, target) {
    reads.push([offset, target.length]);
    const result = before?.(offset, target);
    if (result !== undefined) {
      return result;
    }
    target.set(bytes.subarray(offset, offset + target.length));
    return target.length;
  },
});

// The ResourceLimitError a call throws, or undefined when it returns; any other error fails the test. Each call is made once, since a refused call changes the pages the cache keeps, and so what the next call reads.
const refusedBy = (call: () => void): ResourceLimitError | undefined => {
  try {
    call();
  } catch (error: unknown) {
    if (error instanceof ResourceLimitError) {
      return error;
    }
    throw error;
  }
  return undefined;
};

// The bytes the recorded reads asked for.
const total = (reads: ReadonlyArray<readonly [number, number]>): number => reads.reduce((sum, [, length]) => sum + length, 0);

const segmentsOf = (bytes: Uint8Array, size: number): Array<Uint8Array> =>
  Array.from({ length: Math.ceil(bytes.length / size) }, (_, index) => bytes.subarray(index * size, (index + 1) * size));

// Deterministic bytes that do not compress, so that their Flate encoding is about as long as they are.
const noise = (length: number, seed: number): Uint8Array<ArrayBuffer> => {
  const bytes = new Uint8Array(length);
  let state = seed;
  for (let index = 0; index < length; index++) {
    state = (Math.imul(state, 1_103_515_245) + 12_345) >>> 0;
    bytes[index] = state >>> 24;
  }
  return bytes;
};

const hex = (bytes: Uint8Array): string => Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');

// LZW data of one literal code per byte, all at 9 bits, a clear code before every 200 so that the table never needs a tenth bit, ended by EOD (ISO 32000-1:2008, 7.4.4.2).
const lzwLiterals = (bytes: Uint8Array): Uint8Array => {
  let bits = '';
  for (const [index, byte] of bytes.entries()) {
    bits += (index % 200 === 0 ? '100000000' : '') + byte.toString(2).padStart(9, '0');
  }
  bits = `${bits}100000001`.padEnd(Math.ceil((bits.length + 9) / 8) * 8, '0');
  return Uint8Array.from({ length: bits.length / 8 }, (_, index) => Number.parseInt(bits.slice(8 * index, 8 * index + 8), 2));
};

// RunLengthDecode data of literal runs of at most 128 bytes, ended by the EOD byte 128 (ISO 32000-1:2008, 7.4.5).
const literalRuns = (bytes: Uint8Array): Uint8Array => {
  const runs: Array<number> = [];
  for (let offset = 0; offset < bytes.length; offset += 128) {
    const run = bytes.subarray(offset, offset + 128);
    runs.push(run.length - 1, ...run);
  }
  return Uint8Array.from([...runs, 128]);
};

type ImageEncoding = 'raw' | 'flate' | 'hex-flate';

// A DeviceGray image of 100 columns whose data holds `rows` rows but declares only `height`, encoded as asked.
const imageBody = (encoding: ImageEncoding, rows: number, height: number, seed: number): string => {
  const samples = noise(100 * rows, seed);
  const dictionary = `/Type/XObject/Subtype/Image/Width 100/Height ${String(height)}/ColorSpace/DeviceGray/BitsPerComponent 8`;
  if (encoding === 'raw') {
    return streamBody(dictionary, latin1Text(samples));
  }
  const flate = deflateZlib(samples);
  return encoding === 'flate'
    ? streamBody(`${dictionary}/Filter/FlateDecode`, latin1Text(flate))
    : streamBody(`${dictionary}/Filter[/ASCIIHexDecode/FlateDecode]`, `${hex(flate)}>`);
};

// The stream of an ICCBased Gray space whose profile has the tone curve `curve` (ISO 32000-1:2008, 8.6.5.5).
const grayProfile = (curve: Uint8Array): string =>
  streamBody('/N 1', latin1Text(iccProfileBytes({ profileClass: 'mntr', colorSpace: 'GRAY', pcs: 'XYZ ', tags: [['kTRC', curve]] })));

// An unfiltered type 0 function of one input and one output, of `size` 8-bit samples of noise (ISO 32000-1:2008, 7.10.2).
const sampledFunction = (size: number, seed: number): string =>
  streamBody(`/FunctionType 0/Domain[0 1]/Range[0 1]/Size[${String(size)}]/BitsPerSample 8`, latin1Text(noise(size, seed)));

// Where the data of the file's image starts and ends.
const dataOf = (bytes: Uint8Array) => {
  const text = latin1Text(bytes);
  const start = text.indexOf('stream\n', text.indexOf('/Subtype/Image')) + 'stream\n'.length;
  return { start, end: text.indexOf('\nendstream', start) };
};

// Where the data of stream object `number` of a built file starts, and its length.
const streamDataOf = ({ text, offsets }: { text: string; offsets: ReadonlyMap<number, number> }, number: number) => {
  const start = text.indexOf('stream\n', offsets.get(number)) + 'stream\n'.length;
  return [start, text.indexOf('\nendstream', start) - start] as const;
};

const pageObjects = (contents: ReadonlyArray<string>, image?: string): Array<TestObject> => {
  const kids = contents.map((_, index) => `${String(3 + 2 * index)} 0 R`).join(' ');
  const resources = image === undefined ? '<<>>' : `<</XObject<</Im ${String(3 + 2 * contents.length)} 0 R>>>>`;
  return [
    { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
    { number: 2, body: `<</Type/Pages/Kids[${kids}]/Count ${String(contents.length)}>>` },
    ...contents.flatMap((content, index) => [
      { number: 3 + 2 * index, body: `<</Type/Page/Parent 2 0 R/MediaBox[0 0 10 20]/Contents ${String(4 + 2 * index)} 0 R/Resources ${resources}>>` },
      { number: 4 + 2 * index, body: streamBody('', content) },
    ]),
    ...(image === undefined ? [] : [{ number: 3 + 2 * contents.length, body: image }]),
  ];
};

// Content that paints a square of its own colour and, with an image, draws it; `pad` comment bytes put what follows on another page of the source.
const content = (index: number, pad: number, image: boolean): string =>
  `${String((index % 3) / 2)} 0 1 rg 0 0 5 5 re f\n%${'p'.repeat(pad)}\n1 0 0 rg 5 15 5 5 re f${image ? ' q 10 0 0 20 0 0 cm /Im Do Q' : ''}`;

const filePdf = (pads: ReadonlyArray<number>, image?: string): Uint8Array<ArrayBuffer> =>
  buildPdf([
    {
      xref: 'classic',
      trailer: '/Root 1 0 R',
      objects: pageObjects(
        pads.map((pad, index) => content(index, pad, image !== undefined)),
        image,
      ),
    },
  ]).bytes;

// The smallest maxProcessedBytes `load` succeeds under, by bisection.
const loadCharge = (load: (maxProcessedBytes: number) => LoadedDocument): number => {
  let low = 0;
  let high = 1 << 24;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    try {
      load(middle);
      high = middle;
    } catch (error: unknown) {
      if (!(error instanceof ResourceLimitError) || error.reason !== 'max-processed-bytes') {
        throw error;
      }
      low = middle + 1;
    }
  }
  return low;
};

// What a document gives for every page, rendered twice in turn, so that what the cache keeps from the first pass shows in the charges of the second: its pixels and warnings, the bytes rendering it charges, and the load's warnings.
const outcome = (document: LoadedDocument) => {
  const pages = Array.from({ length: 2 * document.pageCount }, (_, pass) => {
    const index = pass % document.pageCount;
    const budget = createBudget([document]);
    const rendered = budget.run(() => renderPage(document, index, SIZE));
    return { rgba: Array.from(rendered.rgba), warnings: rendered.warnings, charged: budget.processedBytes.spent };
  });
  return { pages, warnings: document.warnings };
};

// What get, read, encodedStream and decodeStream of stream `number` each return, and what each charges.
const streamReads = (document: LoadedDocument, number: number) => {
  const stream = pdfReference(number, 0);
  const calls: ReadonlyArray<() => object> = [
    () => document.get(stream),
    () => document.read(stream),
    () => document.encodedStream(stream),
    () => document.decodeStream(stream),
  ];
  return calls.map(call => {
    const budget = createBudget([document]);
    return { value: budget.run(call), charged: budget.processedBytes.spent };
  });
};

// What a read of the dictionary of object 5 alone gives, and what it charges.
const dictionaryOf = (document: LoadedDocument) => {
  const budget = createBudget([document]);
  return { value: budget.run(() => document.read(pdfReference(5, 0), { streamData: 'omit' })), charged: budget.processedBytes.spent };
};

// What onIndirectRead's read gives, and whether a second call gives the same object, for each follow of a decode of stream 4 that its external file refuses.
const followed = (document: LoadedDocument): Array<readonly [ReadonlyPdfObject, boolean]> => {
  const reads: Array<readonly [ReadonlyPdfObject, boolean]> = [];
  const decode = (): DecodedStream =>
    document.decodeStream(pdfReference(4, 0), {
      onIndirectRead: (_reference, read) => {
        const object = read();
        reads.push([object, read() === object]);
      },
    });
  expect(decode).toThrow(UnsupportedFeatureError);
  expect(decode).toThrow(expect.objectContaining({ reason: 'external-stream' }));
  return reads;
};

// A damaged file holding object 4 twice: a stream of three pages of a, then one of `later`.
const threePageCopies = (later: string): Uint8Array => {
  const { text } = buildPdf([
    {
      xref: 'classic',
      trailer: '/Root 1 0 R',
      objects: [
        { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
        { number: 2, body: '<</Type/Pages/Kids[]/Count 0>>' },
        { number: 4, body: streamBody('', 'a'.repeat(3 * PAGE)) },
        { number: 4, body: streamBody('', later) },
      ],
    },
  ]);
  return latin1Bytes(text.replace(/startxref\s+\d+/u, 'startxref 7'));
};

// A cross-reference stream entry of type, 8-byte offset and 2-byte generation, high byte first (ISO 32000-1:2008, 7.5.8.3).
const entry = (type: number, offset: number, generation: number): string => {
  let field = '';
  for (let shift = 7; shift >= 0; shift--) {
    field += String.fromCodePoint(Math.floor(offset / 256 ** shift) % 256);
  }
  return String.fromCodePoint(type) + field + String.fromCodePoint(Math.floor(generation / 256), generation % 256);
};

// A file whose object 4, which no page uses, has the body `body`.
const objectFile = (body: string): Uint8Array<ArrayBuffer> =>
  buildPdf([
    {
      xref: 'classic',
      trailer: '/Root 1 0 R',
      objects: [
        { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
        { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
        { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 10 20]>>' },
        { number: 4, body },
      ],
    },
  ]).bytes;

// What a read gives: the kind of the object it returns, or the reason of a ResourceLimitError, or the class of any other error.
const outcomeOf = (read: () => ReadonlyPdfObject): string => {
  try {
    return read().kind;
  } catch (error: unknown) {
    return error instanceof ResourceLimitError ? error.reason : error instanceof Error ? error.name : 'thrown';
  }
};

// Bodies of object 4 with a literal string of 20,000 bytes in a dictionary, escaped so that it is decoded byte by byte, or after the endstream keyword of a stream, where endobj belongs: closed, or of 262,144 bytes running to the end of the file.
const literals = {
  'in a dictionary': `<</Pad (\\101${'A'.repeat(20_000)})>>`,
  'after endstream': `${streamBody('', 'hello')}\n(${'A'.repeat(20_000)})`,
  'after endstream, unterminated': `${streamBody('', 'hello')}\n(${'A'.repeat(262_144)}`,
} as const;

// A damaged file, whose startxref points into its header, with a literal string of `length` bytes in object 4's dictionary or in a trailer before object 4, which only a reconstruction reads.
const damagedWithString = (place: 'object' | 'trailer', length: number): Uint8Array => {
  const pad = `/Pad (${'A'.repeat(length)})`;
  const { text } = buildPdf([
    {
      xref: 'classic',
      trailer: '/Root 1 0 R',
      objects: [
        { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
        { number: 2, body: '<</Type/Pages/Kids[]/Count 0>>' },
        { number: 4, body: `<<${place === 'object' ? pad : ''}>>` },
      ],
    },
  ]);
  const damaged = text.replace(/startxref\s+\d+/u, 'startxref 7');
  return latin1Bytes(place === 'object' ? damaged : damaged.replace('4 0 obj', `trailer\n<<${pad}>>\n4 0 obj`));
};

// A read of object 4 under `maxProcessedBytes`, from a source that records the length of each read in `reads`.
const readUnder = (body: string, maxProcessedBytes: number, reads: Array<readonly [number, number]> = []) => {
  const document = loadDocument(sourceOf(objectFile(body), reads), { sourcePageBytes: PAGE, sourceCacheBytes: 2 * PAGE });
  reads.length = 0;
  return () => createBudget([document], { maxProcessedBytes }).run(() => document.read(pdfReference(4, 0)));
};

// The processed bytes the read of object 4 charges from the same file in one array.
const readCharge = (body: string): number => {
  let low = 0;
  let high = 1 << 24;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    const document = loadDocument(objectFile(body));
    if (outcomeOf(() => createBudget([document], { maxProcessedBytes: middle }).run(() => document.read(pdfReference(4, 0)))) === 'max-processed-bytes') {
      low = middle + 1;
    } else {
      high = middle;
    }
  }
  return low;
};

describe('loading from a random-access source', () => {
  it('renders, reads and charges as the same file given as an array of segments of the page size, but for the copies read and encodedStream make of data across pages', () => {
    const bytes = filePdf([5000, 300, 7000]);
    const paged = loadDocument(sourceOf(bytes), { sourcePageBytes: PAGE, sourceCacheBytes: 2 * PAGE });
    const segmented = loadDocument(segmentsOf(bytes, PAGE));
    expect(outcome(paged)).toStrictEqual(outcome(segmented));
    // The unfiltered content streams 4, 6 and 8 touch two pages, one and three, so they are read as one span per page, as the segments hold them.
    const read = [4, 6, 8].flatMap(number => streamReads(segmented, number));
    const pagedRead = [4, 6, 8].flatMap(number => streamReads(paged, number));
    expect(pagedRead.map(({ value }) => value)).toStrictEqual(read.map(({ value }) => value));
    // Of the 5,046, 348 and 7,046 bytes of data, get charges a copy and, across pages, a wrapper and a view per page; decodeStream charges the data and its copy; read and encodedStream charge nothing, borrowing the segments.
    expect(read.map(({ charged }) => charged)).toStrictEqual([5046 + 128 + 2 * 256, 0, 0, 2 * 5046, 348, 0, 0, 2 * 348, 7046 + 128 + 3 * 256, 0, 0, 2 * 7046]);
    // From the source, read and encodedStream copy data across pages into new arrays and charge it; data within a page stands for a view and is free.
    expect(pagedRead.map(({ charged }) => charged)).toStrictEqual([
      5046 + 128 + 2 * 256,
      5046,
      5046,
      2 * 5046,
      348,
      0,
      0,
      2 * 348,
      7046 + 128 + 3 * 256,
      7046,
      7046,
      2 * 7046,
    ]);
    expect(loadCharge(maxProcessedBytes => loadDocument(sourceOf(bytes), { maxProcessedBytes, sourcePageBytes: PAGE }))).toBe(
      loadCharge(maxProcessedBytes => loadDocument(segmentsOf(bytes, PAGE), { maxProcessedBytes })),
    );
  });

  it("with headerValidation 'on-read', reads for a load and a render of the first page only the pages that hold the header, the objects the render reads and the cross-reference data", () => {
    // Objects 1 to 4 and most of object 5 fit in the first page, and each of objects 5 to 28 is about a page long.
    const padding = Array.from({ length: 24 }, (_, index) => ({ number: 5 + index, body: `<</Pad(${'x'.repeat(PAGE - 32)})>>` }));
    const pdf = buildPdf([
      {
        xref: 'classic',
        objects: [
          { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
          { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
          { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 10 20]/Contents 4 0 R>>' },
          { number: 4, body: streamBody('', '0 0 1 rg 0 0 5 5 re f') },
          ...padding,
        ],
        trailer: '/Root 1 0 R',
      },
    ]);
    const last = Math.floor((pdf.bytes.length - 1) / PAGE);
    // The pages each read of the source touches, from the page of its first byte to that of its last.
    const pagesRead = (options: LoadOptions): Array<number> => {
      const reads: Array<readonly [number, number]> = [];
      renderPage(loadDocument(sourceOf(pdf.bytes, reads), { ...options, sourcePageBytes: PAGE }), 0, SIZE);
      const touched = reads.flatMap(([offset, length]) =>
        Array.from({ length: Math.floor((offset + length - 1) / PAGE) - Math.floor(offset / PAGE) + 1 }, (_, index) => Math.floor(offset / PAGE) + index),
      );
      return [...new Set(touched)].toSorted((left, right) => left - right);
    };
    // The cross-reference data and the trailer fill the last of the 25 pages, and the search for startxref reads the last 4,096 bytes of the file, which begin in the page before it.
    expect([Math.floor((pdf.sections[0] ?? 0) / PAGE), last]).toStrictEqual([24, 24]);
    expect(pagesRead({ headerValidation: 'on-read' })).toStrictEqual([0, last - 1, last]);
    expect(pagesRead({})).toStrictEqual(Array.from({ length: last + 1 }, (_, page) => page));
  });

  it("reads an image's dictionary without its data, reading none of the pages that hold only data and charging as the segment array does", () => {
    // The image's 40,000 bytes of data run across about ten pages.
    const bytes = filePdf([10], imageBody('raw', 400, 400, 1));
    const { start, end } = dataOf(bytes);
    const reads: Array<readonly [number, number]> = [];
    const paged = loadDocument(sourceOf(bytes, reads), { sourcePageBytes: PAGE, sourceCacheBytes: 2 * PAGE });
    reads.length = 0;
    const read = dictionaryOf(paged);
    const interior = [Math.ceil(start / PAGE) * PAGE, Math.floor(end / PAGE) * PAGE] as const;
    expect(interior[1] - interior[0]).toBeGreaterThanOrEqual(8 * PAGE);
    expect(reads.filter(([offset, length]) => offset < interior[1] && offset + length > interior[0])).toStrictEqual([]);
    expect(read).toStrictEqual(dictionaryOf(loadDocument(segmentsOf(bytes, PAGE))));
    expect(read.value).not.toHaveProperty('data');
  });

  it("reads a dictionary that runs across pages without its data, reading no page of data past twice the object's length to its data", () => {
    // The dictionary's 10,000-byte string runs across about three pages, past the first copy that parsing makes of the object and within the second, which is twice as long; the image's 100,000 bytes of data run across about twenty-five more.
    const samples = noise(100_000, 3);
    const dictionary = `/Type/XObject/Subtype/Image/Width 100/Height 1000/ColorSpace/DeviceGray/BitsPerComponent 8/Note (${'n'.repeat(10_000)})`;
    const bytes = filePdf([10], streamBody(dictionary, latin1Text(samples)));
    const { start, end } = dataOf(bytes);
    const text = latin1Text(bytes);
    const object = text.lastIndexOf('5 0 obj', text.indexOf('/Subtype/Image'));
    const reads: Array<readonly [number, number]> = [];
    const paged = loadDocument(sourceOf(bytes, reads), { sourcePageBytes: PAGE, sourceCacheBytes: 2 * PAGE });
    reads.length = 0;
    const read = dictionaryOf(paged);
    const beyond = [Math.ceil((object + 2 * (start - object)) / PAGE) * PAGE, Math.floor(end / PAGE) * PAGE] as const;
    expect([start - object > 2 * PAGE, end - start, beyond[1] - beyond[0] >= 8 * PAGE]).toStrictEqual([true, 100_000, true]);
    expect(reads.filter(([offset, length]) => offset < beyond[1] && offset + length > beyond[0])).toStrictEqual([]);
    expect(read).toStrictEqual(dictionaryOf(loadDocument(segmentsOf(bytes, PAGE))));
    expect(read.value).not.toHaveProperty('data');
  });

  it('charges read and encodedStream the copy of data that ends one byte into the next page, and nothing for data that ends at the end of its page', () => {
    // The image's 5,000 bytes of data end at `end`, which with pages of `end` bytes is the end of page 0 and with one byte fewer the first byte of page 1.
    const bytes = filePdf([10], imageBody('raw', 50, 50, 1));
    const { start, end } = dataOf(bytes);
    const extra = (sourcePageBytes: number) =>
      (['read', 'encodedStream'] as const).map(method => {
        const spent = (document: LoadedDocument): number => {
          const budget = createBudget([document]);
          budget.run(() => (method === 'read' ? document.read(pdfReference(5, 0)) : document.encodedStream(pdfReference(5, 0))));
          return budget.processedBytes.spent;
        };
        return (
          spent(loadDocument(sourceOf(bytes), { sourcePageBytes, sourceCacheBytes: 2 * sourcePageBytes })) -
          spent(loadDocument(segmentsOf(bytes, sourcePageBytes)))
        );
      });
    expect([start < PAGE, end - start, extra(end), extra(end - 1)]).toStrictEqual([true, 5000, [0, 0], [5000, 5000]]);
  });

  it.each(['read', 'encodedStream'] as const)('refuses %s of data across pages before reading any of it when the budget cannot charge its copy', method => {
    // The image's 40,000 bytes of data run across about ten pages.
    const bytes = filePdf([10], imageBody('raw', 400, 400, 1));
    const { start, end } = dataOf(bytes);
    const options: LoadOptions = { sourcePageBytes: PAGE, sourceCacheBytes: 2 * PAGE };
    const call = (document: LoadedDocument): object => (method === 'read' ? document.read(pdfReference(5, 0)) : document.encodedStream(pdfReference(5, 0)));
    const segmented = loadDocument(segmentsOf(bytes, PAGE));
    const borrowed = createBudget([segmented]);
    borrowed.run(() => call(segmented));
    const under = (maxProcessedBytes: number, reads: Array<readonly [number, number]> = []) => {
      const document = loadDocument(sourceOf(bytes, reads), options);
      reads.length = 0;
      return () => createBudget([document], { maxProcessedBytes }).run(() => call(document));
    };
    const reads: Array<readonly [number, number]> = [];
    const refused = under(borrowed.processedBytes.spent + end - start - 1, reads);
    expect(refused).toThrow(ResourceLimitError);
    expect(reads.filter(([offset, length]) => offset < Math.floor(end / PAGE) * PAGE && offset + length > Math.ceil(start / PAGE) * PAGE)).toStrictEqual([]);
    expect(under(borrowed.processedBytes.spent + end - start - 1)).toThrow(expect.objectContaining({ reason: 'max-processed-bytes' }));
    expect(under(borrowed.processedBytes.spent + end - start)()).toStrictEqual(call(loadDocument(segmentsOf(bytes, PAGE))));
  });

  it('charges a render for joining the data of functions and ICC profiles across pages as the segment array does, and for data within a page nothing', () => {
    // Two Separation spaces whose tint transforms are unfiltered type 0 functions (ISO 32000-1:2008, 8.6.6.4 and 7.10.2) and two ICCBased Gray spaces (8.6.5.5), the first of each within page 0 of the source and the second across pages.
    const spaces = '/F[/Separation/F/DeviceGray 5 0 R]/G[/Separation/G/DeviceGray 6 0 R]/I[/ICCBased 7 0 R]/J[/ICCBased 8 0 R]';
    const bytes = buildPdf([
      {
        xref: 'classic',
        trailer: '/Root 1 0 R',
        objects: [
          { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
          { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
          { number: 3, body: `<</Type/Page/Parent 2 0 R/MediaBox[0 0 10 20]/Contents 4 0 R/Resources<</ColorSpace<<${spaces}>>>>>>` },
          { number: 4, body: streamBody('', '/F cs 0.3 scn 0 0 5 5 re f /G cs 0.6 scn 5 0 5 5 re f /I cs 0.2 scn 0 10 5 5 re f /J cs 0.7 scn 5 10 5 5 re f') },
          { number: 5, body: sampledFunction(16, 1) },
          { number: 7, body: grayProfile(gammaCurveTag(2.2)) },
          { number: 6, body: sampledFunction(8192, 2) },
          { number: 8, body: grayProfile(sampledCurveTag(Array.from({ length: 3000 }, (_, index) => Math.round((index * 65_535) / 2999)))) },
        ],
      },
    ]).bytes;
    const paged = outcome(loadDocument(sourceOf(bytes), { sourcePageBytes: PAGE, sourceCacheBytes: 2 * PAGE }));
    expect(paged).toStrictEqual(outcome(loadDocument(segmentsOf(bytes, PAGE))));
    // The first render joins the data of function 6 and profile 8, which the second finds kept.
    expect(paged.pages.map(({ warnings, charged }) => [warnings, charged])).toStrictEqual([
      [[], 38_929],
      [[], 16_267],
    ]);
  });

  it('reconstructs a damaged file through its pages, charged as the same file in segments', () => {
    const { text } = buildPdf([{ xref: 'classic', trailer: '/Root 1 0 R', objects: pageObjects([content(0, 6000, false), content(1, 9000, false)]) }]);
    const bytes = latin1Bytes(text.replace(/startxref\s+\d+/u, 'startxref 7'));
    const paged = loadDocument(sourceOf(bytes), { sourcePageBytes: PAGE });
    expect(paged.warnings.map(({ code }) => code)).toContain('xref-reconstructed');
    expect(outcome(paged)).toStrictEqual(outcome(loadDocument(segmentsOf(bytes, PAGE))));
    expect(loadCharge(maxProcessedBytes => loadDocument(sourceOf(bytes), { maxProcessedBytes, sourcePageBytes: PAGE + 1 }))).toBe(
      loadCharge(maxProcessedBytes => loadDocument(segmentsOf(bytes, PAGE + 1), { maxProcessedBytes })),
    );
  });

  // A parse across pages lexes no further than one byte past the processed bytes left, so a long or unterminated string is refused at that byte rather than read to its end (CWE-770).
  it('refuses a literal string in a dictionary that runs across pages, reading no page past the one that holds the byte one past the processed bytes left', () => {
    const reads: Array<readonly [number, number]> = [];
    const start = latin1Text(objectFile(literals['in a dictionary'])).indexOf('4 0 obj');
    const refusal = refusedBy(readUnder(literals['in a dictionary'], 13_000, reads));
    expect([refusal instanceof ResourceLimitError, refusal?.reason]).toStrictEqual([true, 'max-processed-bytes']);
    expect([reads.every(([offset, length]) => length <= PAGE && offset <= start + 13_000), reads]).toStrictEqual([
      true,
      [
        [PAGE, PAGE],
        [2 * PAGE, PAGE],
        [3 * PAGE, PAGE],
      ],
    ]);
  });

  // A stream is whole once its endstream is found, so what stands where endobj belongs is damage the read passes over, not a token it reads.
  it.each(['after endstream', 'after endstream, unterminated'] as const)('reads a stream without reading a literal string %s', shape => {
    const reads: Array<readonly [number, number]> = [];
    // The one read is of the data.
    expect([outcomeOf(readUnder(literals[shape], 13_000, reads)), reads]).toStrictEqual([
      'stream',
      [[latin1Text(objectFile(literals[shape])).indexOf('hello'), 5]],
    ]);
    expect(readCharge(literals[shape])).toBe(413);
  });

  it.each([['in a dictionary', 20_414, 'dictionary']] as const)(
    'reads a literal string %s across pages under the %i processed bytes the same file in one array charges, and refuses it with one byte fewer',
    (shape, charged, read) => {
      expect([readCharge(literals[shape]), outcomeOf(readUnder(literals[shape], charged)), outcomeOf(readUnder(literals[shape], charged - 1))]).toStrictEqual([
        charged,
        read,
        'max-processed-bytes',
      ]);
    },
  );

  it.each(['object', 'trailer'] as const)(
    'refuses, in a reconstruction, a literal string in the %s that runs across pages, in reads of at most a page',
    place => {
      const reads: Array<readonly [number, number]> = [];
      expect(
        refusedBy(() => loadDocument(sourceOf(damagedWithString(place, 262_144), reads), { maxLoadProcessedBytes: 13_000, sourcePageBytes: PAGE })),
      ).toStrictEqual(expect.objectContaining({ reason: 'max-processed-bytes' }));
      expect(reads.filter(([, length]) => length > PAGE)).toStrictEqual([]);
    },
  );

  it.each([
    ['object', 27_154],
    ['trailer', 27_307],
  ] as const)(
    'reconstructs a file with a literal string in the %s across pages, in reads of at most a page, under the %i processed bytes the same file in one array needs, and refuses it with one byte fewer',
    (place, charged) => {
      const bytes = damagedWithString(place, 20_000);
      const reads: Array<readonly [number, number]> = [];
      const paged = (maxLoadProcessedBytes: number) =>
        refusedBy(() => loadDocument(sourceOf(bytes, reads), { maxLoadProcessedBytes, sourcePageBytes: PAGE }))?.reason;
      expect([loadCharge(maxLoadProcessedBytes => loadDocument(bytes, { maxLoadProcessedBytes })), paged(charged), paged(charged - 1)]).toStrictEqual([
        charged,
        undefined,
        'max-processed-bytes',
      ]);
      expect(reads.filter(([, length]) => length > PAGE)).toStrictEqual([]);
    },
  );

  it('reconstructs a stream of 64 pages through its pages, reading no more than two pages at once, and renders, warns and charges as the same file in segments', () => {
    const { text } = buildPdf([{ xref: 'classic', trailer: '/Root 1 0 R', objects: pageObjects([content(0, 64 * PAGE, false)]) }]);
    const bytes = latin1Bytes(text.replace(/startxref\s+\d+/u, 'startxref 7'));
    for (const size of [PAGE, PAGE + 1]) {
      const reads: Array<readonly [number, number]> = [];
      const paged = loadDocument(sourceOf(bytes, reads), { sourcePageBytes: size });
      expect(paged.warnings.map(({ code }) => code)).toContain('xref-reconstructed');
      expect(outcome(paged)).toStrictEqual(outcome(loadDocument(segmentsOf(bytes, size))));
      expect(reads.filter(([, length]) => length > 2 * PAGE)).toStrictEqual([]);
      expect(loadCharge(maxProcessedBytes => loadDocument(sourceOf(bytes), { maxProcessedBytes, sourcePageBytes: size }))).toBe(
        loadCharge(maxProcessedBytes => loadDocument(segmentsOf(bytes, size), { maxProcessedBytes })),
      );
    }
  });

  it('compares two copies of a stream of three pages a page at a time, and copies of unequal lengths without reading them', () => {
    // The later copy has the same length and ends in b, or is one byte longer.
    for (const later of [`${'a'.repeat(3 * PAGE - 1)}b`, 'a'.repeat(3 * PAGE + 1)]) {
      const bytes = threePageCopies(later);
      const reads: Array<readonly [number, number]> = [];
      const paged = loadDocument(sourceOf(bytes, reads), { sourcePageBytes: PAGE, recovery: 'latest' });
      expect([paged.warnings.map(({ code }) => code), reads.filter(([, length]) => length > 2 * PAGE)]).toStrictEqual([
        ['recovery-ambiguous-object', 'xref-reconstructed'],
        [],
      ]);
      expect(loadCharge(maxProcessedBytes => loadDocument(sourceOf(bytes), { maxProcessedBytes, sourcePageBytes: PAGE, recovery: 'latest' }))).toBe(
        loadCharge(maxProcessedBytes => loadDocument(segmentsOf(bytes, PAGE), { maxProcessedBytes, recovery: 'latest' })),
      );
    }
  });

  it('compares the data of two copies of a stream of three pages a page of each at a time, reading neither past their first difference', () => {
    // The later copy has the same length and begins with b, so that its first page of data differs from the earlier copy's.
    const bytes = threePageCopies(`b${'a'.repeat(3 * PAGE - 1)}`);
    const text = latin1Text(bytes);
    const earlier = text.indexOf('stream\n') + 'stream\n'.length;
    const later = text.indexOf('stream\n', text.lastIndexOf('4 0 obj')) + 'stream\n'.length;
    const reads: Array<readonly [number, number]> = [];
    const paged = loadDocument(sourceOf(bytes, reads), { sourcePageBytes: PAGE, recovery: 'latest' });
    // The comparison reads the first page of the earlier copy's data and then the first of the later copy's, and stops.
    expect([paged.warnings.map(({ code }) => code), reads.slice(-2)]).toStrictEqual([
      ['recovery-ambiguous-object', 'xref-reconstructed'],
      [
        [earlier, PAGE - earlier],
        [later, Math.ceil(later / PAGE) * PAGE - later],
      ],
    ]);
  });

  it("charges a reconstruction's scan of every page to maxLoadProcessedBytes, refusing it after reading no more than the allowance, a page and the head and tail of the file", () => {
    // The objects, `pages` pages of NUL bytes and a trailer whose startxref points past the end of the file.
    const padded = (pages: number): Uint8Array =>
      latin1Bytes(
        `%PDF-1.7\n1 0 obj\n<</Type/Catalog/Pages 2 0 R>>\nendobj\n2 0 obj\n<</Type/Pages/Kids[]/Count 0>>\nendobj\n${'\0'.repeat(pages * PAGE)}trailer\n<</Root 1 0 R/Size 3>>\nstartxref\n999999999\n%%EOF\n`,
      );
    const charge = (pages: number): number =>
      loadCharge(maxLoadProcessedBytes => loadDocument(sourceOf(padded(pages)), { maxLoadProcessedBytes, sourcePageBytes: PAGE }));
    expect(charge(17) - charge(16)).toBe(PAGE);
    const reads: Array<readonly [number, number]> = [];
    const allowance = 8 * PAGE;
    expect(refusedBy(() => loadDocument(sourceOf(padded(64), reads), { maxLoadProcessedBytes: allowance, sourcePageBytes: PAGE }))).toStrictEqual(
      expect.objectContaining({ reason: 'max-processed-bytes' }),
    );
    expect(total(reads)).toBeLessThanOrEqual(allowance + PAGE + 1024 + 4096);
  });

  it('reads offsets past 4 GiB exactly', () => {
    // A 5 GiB file of spaces holding a header at its start and, past 5 GiB, a page indexed by a cross-reference stream with 8-byte offsets (ISO 32000-1:2008, 7.5.8.2).
    const base = 5 * 1024 * 1024 * 1024;
    const objects = ['<</Type/Catalog/Pages 2 0 R>>', '<</Type/Pages/Kids[3 0 R]/Count 1>>', '<</Type/Page/Parent 2 0 R/MediaBox[0 0 10 20]>>'];
    let tail = '';
    const offsets: Array<number> = [];
    for (const [index, body] of objects.entries()) {
      offsets.push(base + tail.length);
      tail += `${String(index + 1)} 0 obj\n${body}\nendobj\n`;
    }
    const xref = base + tail.length;
    const entries = [entry(0, 0, 65_535), ...offsets.map(offset => entry(1, offset, 0)), entry(1, xref, 0)].join('');
    tail += `4 0 obj\n${streamBody('/Type/XRef/Size 5/W[1 8 2]/Root 1 0 R', entries)}\nendobj\nstartxref\n${String(xref)}\n%%EOF\n`;
    const header = latin1Bytes('%PDF-1.7\n');
    const end = latin1Bytes(tail);
    const source: RandomAccessSource = {
      byteLength: base + end.length,
      read(offset, target) {
        target.fill(0x20);
        if (offset < header.length) {
          target.set(header.subarray(offset, offset + target.length));
        }
        const from = Math.max(offset, base);
        if (from < offset + target.length) {
          target.set(end.subarray(from - base, offset + target.length - base), from - offset);
        }
        return target.length;
      },
    };
    const document = loadDocument(source);
    const rendered = renderPage(document, 0, SIZE);
    // A truncated offset misses its object, and the reconstruction that follows finds the same objects at the same offsets, so only its warning tells them apart.
    expect([
      document.pageCount,
      document.objectLocation(pdfReference(3, 0)),
      document.warnings.map(({ code }) => code),
      rendered.width,
      rendered.height,
      rendered.rgba.every(value => value === 255),
    ]).toStrictEqual([1, { kind: 'file', offset: offsets[2] }, ['resources-missing'], 12, 24, true]);
  });

  it.each<readonly [ImageEncoding, number]>([
    ['raw', 40],
    ['flate', 40],
    ['hex-flate', 72],
  ])('reads only the pages of %s image data that the rows drawn need, none from page %i of the data on', (encoding, first) => {
    // The data holds 2,000 rows of 100 samples, encoded in 49 pages or more, and the image declares the first 20; a filter decodes 64 KiB at a time, 16 pages of Flate data or 32 of hexadecimal digits, and Flate needs a little more input than the 64 KiB it makes from noise.
    const bytes = filePdf([10], imageBody(encoding, 2000, 20, 7));
    const { start, end } = dataOf(bytes);
    const reads: Array<readonly [number, number]> = [];
    const paged = loadDocument(sourceOf(bytes, reads), { sourcePageBytes: PAGE, sourceCacheBytes: 2 * PAGE });
    expect(outcome(paged)).toStrictEqual(outcome(loadDocument(segmentsOf(bytes, PAGE))));
    // Pages `first` to the one before the page that ends the data hold data no row needs; the parse reads the last page to find endstream.
    const unneeded = [(Math.floor(start / PAGE) + first) * PAGE, (Math.floor(end / PAGE) - 1) * PAGE] as const;
    expect(unneeded[1] - unneeded[0]).toBeGreaterThanOrEqual(PAGE);
    expect(reads.filter(([offset, length]) => offset < unneeded[1] && offset + length > unneeded[0])).toStrictEqual([]);
  });

  it.each<readonly [ImageEncoding, number]>([
    ['raw', 2],
    ['flate', 40],
    ['hex-flate', 72],
  ])('reads %s image rows a page at a time, none from page %i of the data on, charged as the segment array of the same pages', (encoding, first) => {
    // As above, 2,000 rows of data of which the image declares 20: the 2,000 bytes of raw rows end in the data's first page or its second, and the encoded data is read as far as for a render, which decodes it through the same chunks.
    const bytes = filePdf([10], imageBody(encoding, 2000, 20, 7));
    const { start, end } = dataOf(bytes);
    const image = pdfReference(5, 0);
    const rowsOf = (document: LoadedDocument): Array<Array<number>> => Array.from(document.imageRows(image), row => Array.from(row));
    const reads: Array<readonly [number, number]> = [];
    const paged = loadDocument(sourceOf(bytes, reads), { sourcePageBytes: PAGE, sourceCacheBytes: 2 * PAGE });
    const loaded = reads.length;
    const rows = rowsOf(paged);
    expect(rows).toStrictEqual(rowsOf(loadDocument(segmentsOf(bytes, PAGE))));
    expect(rows).toHaveLength(20);
    const unneeded = [(Math.floor(start / PAGE) + first) * PAGE, (Math.floor(end / PAGE) - 1) * PAGE] as const;
    expect(unneeded[1] - unneeded[0]).toBeGreaterThanOrEqual(PAGE);
    expect(reads.slice(loaded).filter(([offset, length]) => offset < unneeded[1] && offset + length > unneeded[0])).toStrictEqual([]);
    // Each generator has budgets of the document's limits, so the read is measured with the load as the smallest maxProcessedBytes both run under; the read decides it, as it is charged more than the load.
    const charge = (load: (maxProcessedBytes: number) => LoadedDocument): number =>
      loadCharge(maxProcessedBytes => {
        const document = load(maxProcessedBytes);
        rowsOf(document);
        return document;
      });
    const pagedCharge = charge(maxProcessedBytes => loadDocument(sourceOf(bytes), { maxProcessedBytes, sourcePageBytes: PAGE }));
    expect(pagedCharge).toBe(charge(maxProcessedBytes => loadDocument(segmentsOf(bytes, PAGE), { maxProcessedBytes })));
    expect(pagedCharge).toBeGreaterThan(loadCharge(maxProcessedBytes => loadDocument(sourceOf(bytes), { maxProcessedBytes, sourcePageBytes: PAGE })));
  });

  it('keeps the data of a spare unfiltered object stream counted against the pool, and decodes it again once the pool drops it', () => {
    // Six object streams, 10 to 15, each with members 20 + i and 30 + i, each shorter than the one before; stream 10 is unfiltered and stream 11 Flate-encoded, and four more pinned after them send both to the spare pool.
    const streams = [10, 11, 12, 13, 14, 15];
    const build = (flate: boolean) =>
      buildPdf([
        {
          xref: 'stream',
          trailer: '/Root 1 0 R',
          objects: [
            { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
            { number: 2, body: '<</Type/Pages/Kids[]/Count 0>>' },
          ],
          objectStreams: streams.map(number => ({
            number,
            encoding: flate && number === 11 ? 'flate' : 'none',
            members: [
              { number: number + 10, body: `(${'a'.repeat(320 - number)})` },
              { number: number + 20, body: String(number) },
            ],
          })),
        },
      ]);
    const built = build(true);
    const [dataStart, dataLength] = streamDataOf(built, 10);
    // What the pool counts for each of streams 10 and 11: the stream, two members and the data, decoded for stream 11.
    const pooled = 320 + 2 * 64 + dataLength + 320 + 2 * 64 + streamDataOf(build(false), 11)[1];
    // The first member of each stream in turn, then the second of stream 11 and of stream 10, from the spare pool; each step's reads of the source and its charge.
    const steps = [...streams.map(number => number + 10), 31, 30];
    const run = (parsedObjectCacheBytes: number) => {
      const reads: Array<readonly [number, number]> = [];
      const paged = loadDocument(sourceOf(built.bytes, reads), { parsedObjectCacheBytes, sourcePageBytes: PAGE, sourceCacheBytes: 2 * PAGE });
      const segmented = loadDocument(segmentsOf(built.bytes, PAGE), { parsedObjectCacheBytes });
      const step = (document: LoadedDocument, number: number) => {
        const from = reads.length;
        const budget = createBudget([document]);
        const value = budget.run(() => document.get(pdfReference(number, 0)));
        return { value, charged: budget.processedBytes.spent, read: reads.slice(from) };
      };
      return { paged: steps.map(number => step(paged, number)), segmented: steps.map(number => step(segmented, number)) };
    };
    // Charged as the segment array, whose pool counts the data free, while the pool holds both streams; one byte less drops stream 10, which is read and charged again when used.
    const charges = [1995, 2297, 1991, 1989, 1987, 1985, 1619, 1345];
    const kept = run(pooled);
    expect(kept.segmented.map(({ charged }) => charged)).toStrictEqual(charges);
    expect(kept.paged.map(({ value, charged }) => ({ value, charged }))).toStrictEqual(kept.segmented.map(({ value, charged }) => ({ value, charged })));
    expect(kept.paged.slice(-2).map(({ value, read }) => [value, read])).toStrictEqual([
      [{ kind: 'integer', value: 11 }, []],
      [{ kind: 'integer', value: 10 }, []],
    ]);
    const dropped = run(pooled - 1);
    expect(dropped.segmented.map(({ value, charged }) => ({ value, charged }))).toStrictEqual(kept.segmented.map(({ value, charged }) => ({ value, charged })));
    expect(dropped.paged.map(({ charged }) => charged)).toStrictEqual([...charges.slice(0, -1), 1685]);
    expect(dropped.paged.slice(-2).map(({ value, read }) => [value, read])).toStrictEqual([
      [{ kind: 'integer', value: 11 }, []],
      [{ kind: 'integer', value: 10 }, [[dataStart, dataLength]]],
    ]);
  });

  it('gives onIndirectRead a followed stream with its data in memory, as the segment array does, the same object at each read', () => {
    // Stream 4 names stream 5 as its external file (ISO 32000-1:2008, 7.3.8.2, Table 5), whose 9,000 bytes of data touch three pages of the source.
    const bytes = buildPdf([
      {
        xref: 'classic',
        trailer: '/Root 1 0 R',
        objects: [
          { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
          { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
          { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 10 20]>>' },
          { number: 4, body: streamBody('/F 5 0 R', 'data') },
          { number: 5, body: streamBody('', latin1Text(noise(9000, 3))) },
        ],
      },
    ]).bytes;
    const segmented = loadDocument(segmentsOf(bytes, PAGE));
    const read = segmented.read(pdfReference(5, 0));
    expect(read.kind === 'stream' && 'spans' in read.data ? read.data.spans.length : 0).toBe(3);
    expect(followed(loadDocument(sourceOf(bytes), { sourcePageBytes: PAGE }))).toStrictEqual([
      [read, true],
      [read, true],
    ]);
    expect(followed(segmented)).toStrictEqual([
      [read, true],
      [read, true],
    ]);
  });

  it('gives a read that onIndirectRead keeps uncalled past the call the followed stream, the same object at each later read', () => {
    // Stream 4 names stream 5 as its external file (ISO 32000-1:2008, 7.3.8.2, Table 5), and image 6 names it as its ICCBased profile (8.6.5.5); its 9,000 bytes of data touch three pages of the source.
    const bytes = buildPdf([
      {
        xref: 'classic',
        trailer: '/Root 1 0 R',
        objects: [
          { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
          { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
          { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 10 20]>>' },
          { number: 4, body: streamBody('/F 5 0 R', 'data') },
          { number: 5, body: streamBody('/N 1', latin1Text(noise(9000, 3))) },
          { number: 6, body: streamBody('/Type/XObject/Subtype/Image/Width 2/Height 1/BitsPerComponent 8/ColorSpace[/ICCBased 5 0 R]', 'ab') },
        ],
      },
    ]).bytes;
    const document = loadDocument(sourceOf(bytes), { sourcePageBytes: PAGE });
    const kept: Array<() => ReadonlyPdfObject> = [];
    const keep = { onIndirectRead: (_reference: unknown, read: () => ReadonlyPdfObject) => void kept.push(read) };
    expect(() => document.decodeStream(pdfReference(4, 0), keep)).toThrow(expect.objectContaining({ reason: 'external-stream' }));
    expect([...document.imageRows(pdfReference(6, 0), keep)]).toStrictEqual([latin1Bytes('ab')]);
    const profile = loadDocument(segmentsOf(bytes, PAGE)).read(pdfReference(5, 0));
    expect(profile.kind === 'stream' && 'spans' in profile.data ? profile.data.spans.length : 0).toBe(3);
    const later = kept.map(read => read());
    expect(later).toStrictEqual([profile, profile]);
    expect(kept.map((read, index) => read() === later[index])).toStrictEqual([true, true]);
  });
});

// A file whose page draws an unfiltered image of 30,000 bytes, its data across eight pages of 4,096 bytes, and whose every other object fits in one page.
const placedFile = (): Uint8Array<ArrayBuffer> => filePdf([10], imageBody('raw', 300, 300, 7));
// The pages of the source that hold only the image's data.
const dataPages = (bytes: Uint8Array, pageBytes: number): Array<number> => {
  const { start, end } = dataOf(bytes);
  return Array.from({ length: Math.floor(end / pageBytes) - Math.ceil(start / pageBytes) }, (_, index) => Math.ceil(start / pageBytes) + index);
};
const placedBox = rect(pt(0), pt(0), pt(10), pt(20));
// An update that writes the ID it is given, so that its save derives none and reads nothing of the source for it.
const UPDATE = { mode: 'incremental', fileIdentifier: [latin1Bytes('first'), latin1Bytes('second')] } satisfies SaveOptions;
type StreamData = 'view' | 'copy';

// The pages `indices` of `source`, the first unless given, placed into a created document and drawn on its only page.
const placedIntoCreated = (source: LoadedDocument, streamData: StreamData, indices: ReadonlyArray<number> = [0]) => {
  const target = createDocument();
  const forms = indices.map(index => placePage(target, source, index, { streamData }));
  target.addPage({ mediaBox: placedBox }).draw(content => {
    for (const form of forms) {
      content.form(form, [1, 0, 0, 1, 0, 0]);
    }
  });
  return target;
};
// A file of two pages that each draw an unfiltered image of their own, of 30,000 bytes across eight pages of 4,096 bytes.
const twoImagesFile = (): Uint8Array<ArrayBuffer> =>
  buildPdf([
    {
      xref: 'classic',
      trailer: '/Root 1 0 R',
      objects: [
        { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
        { number: 2, body: '<</Type/Pages/Kids[3 0 R 6 0 R]/Count 2>>' },
        ...[3, 6].flatMap(page => [
          {
            number: page,
            body: `<</Type/Page/Parent 2 0 R/MediaBox[0 0 10 20]/Contents ${String(page + 1)} 0 R/Resources<</XObject<</Im ${String(page + 2)} 0 R>>>>>>`,
          },
          { number: page + 1, body: streamBody('', 'q 10 0 0 20 0 0 cm /Im Do Q') },
          { number: page + 2, body: imageBody('raw', 300, 300, page) },
        ]),
      ],
    },
  ]).bytes;
// The first page of `source` placed into `target`, loaded, and drawn over its first page.
const placedIntoLoaded = (source: LoadedDocument, target: LoadedDocument, streamData: StreamData): LoadedDocument => {
  const form = placePage(target, source, 0, { streamData });
  target.page(0).appendContent(content => {
    content.form(form, [1, 0, 0, 1, 0, 0]);
  });
  return target;
};
// What a save gives a reader: its mode, its warnings and its bytes.
const savedOutcome = (saved: SavedPdf) => ({ mode: saved.mode, warnings: saved.warnings, bytes: saved.toBytes() });

describe('copying and placing pages of a document read from a random-access source', () => {
  it.for([PAGE, PAGE + 1])(
    'places and copies as the same file in one array writes, charged and reported as the file in segments of the page size, at pages of %i bytes',
    pageBytes => {
      const bytes = placedFile();
      const paged = (): LoadedDocument => loadDocument(sourceOf(bytes), { sourcePageBytes: pageBytes });
      const segmented = (): LoadedDocument => loadDocument(segmentsOf(bytes, pageBytes));
      const array = (): LoadedDocument => loadDocument(bytes);
      for (const streamData of ['view', 'copy'] as const) {
        expect(savedOutcome(placedIntoCreated(paged(), streamData).save())).toStrictEqual(savedOutcome(placedIntoCreated(array(), streamData).save()));
        for (const options of [UPDATE, { mode: 'full' }, {}] as const) {
          const saved = placedIntoLoaded(paged(), loadDocument(filePdf([10])), streamData).save(options);
          expect(savedOutcome(saved)).toStrictEqual(savedOutcome(placedIntoLoaded(array(), loadDocument(filePdf([10])), streamData).save(options)));
          // Data copied by view stays in the source, so the target's save reads it again at every read.
          expect(saved.kind).toBe(streamData === 'view' ? 'streamed' : 'buffered');
        }
        // A copy's report counts a view for each segment the data spans, so it equals the report of the segment array, not that of one array.
        expect(copyPage(createDocument(), paged(), 0, { streamData })).toStrictEqual(copyPage(createDocument(), segmented(), 0, { streamData }));
        const charges = [paged(), segmented()].map(source => {
          const target = loadDocument(filePdf([10]));
          const budget = createBudget([source, target]);
          budget.run(() => {
            copyPage(createDocument(), source, 0, { streamData });
            placePage(createDocument(), source, 0, { streamData });
            placedIntoLoaded(source, target, streamData).save(UPDATE).toBytes();
          });
          return budget.processedBytes.spent;
        });
        expect(charges[0]).toBe(charges[1]);
      }
    },
  );

  it("leaves data copied by view in the source until the target's save, and reads data copied by copy during the placement, a page at a time under a maxReadBytes of a page", () => {
    const bytes = placedFile();
    const data = dataPages(bytes, PAGE).map(page => [page * PAGE, PAGE]);
    expect(data.length).toBeGreaterThan(0);
    for (const streamData of ['view', 'copy'] as const) {
      const reads: Array<readonly [number, number]> = [];
      const source = loadDocument({ ...sourceOf(bytes, reads), maxReadBytes: PAGE }, { sourcePageBytes: PAGE, sourceCacheBytes: 2 * PAGE });
      reads.length = 0;
      const target = placedIntoCreated(source, streamData);
      const placing = [...reads];
      reads.length = 0;
      const saved = target.save().toBytes();
      expect(saved).toStrictEqual(placedIntoCreated(loadDocument(bytes), streamData).save().toBytes());
      expect([...placing, ...reads].filter(([offset, length]) => length > PAGE - (offset % PAGE))).toStrictEqual([]);
      expect(data.filter(read => !(streamData === 'view' ? reads : placing).some(([offset]) => offset === read[0]))).toStrictEqual([]);
      expect(data.filter(read => (streamData === 'view' ? placing : reads).some(([offset]) => offset === read[0]))).toStrictEqual([]);
    }
  });

  it("counts the reads copyPage makes of data copied by copy against the source's maxSourceReadBytes, at their count and one byte under it", () => {
    const bytes = placedFile();
    const reads: Array<readonly [number, number]> = [];
    const load = (maxSourceReadBytes = Number.POSITIVE_INFINITY): LoadedDocument =>
      loadDocument(sourceOf(bytes, reads), { sourcePageBytes: PAGE, sourceCacheBytes: 2 * PAGE, maxSourceReadBytes });
    const unbounded = load();
    reads.length = 0;
    const expected = copyPage(createDocument(), unbounded, 0, { streamData: 'copy' });
    const asked = total(reads);
    reads.length = 0;
    const fits = load(asked);
    // The load reads less than the copy, so the copy is what the allowance refuses.
    expect(total(reads)).toBeLessThan(asked - 1);
    expect(copyPage(createDocument(), fits, 0, { streamData: 'copy' })).toStrictEqual(expected);
    const short = load(asked - 1);
    const refused = refusedBy(() => copyPage(createDocument(), short, 0, { streamData: 'copy' }));
    expect(refused).toBeInstanceOf(ResourceLimitError);
    expect(refused?.reason).toBe('max-source-read-bytes');
  });

  it("counts the reads a created target's save makes of data copied by view from every page placed against the source's maxSourceReadBytes, one fresh allowance for each save, at their count and one byte under it", () => {
    const bytes = twoImagesFile();
    const reads: Array<readonly [number, number]> = [];
    const load = (maxSourceReadBytes = Number.POSITIVE_INFINITY): LoadedDocument =>
      loadDocument(sourceOf(bytes, reads), { sourcePageBytes: PAGE, sourceCacheBytes: 2 * PAGE, maxSourceReadBytes });
    // What the save asks the source for with the pages `indices` placed.
    const askedFor = (indices: ReadonlyArray<number>): number => {
      const target = placedIntoCreated(load(), 'view', indices);
      reads.length = 0;
      target.save();
      return total(reads);
    };
    const asked = askedFor([0, 1]);
    // Each page's form alone reads less than the allowance that refuses both, so the allowance spans the save rather than each form.
    expect(Math.max(askedFor([0]), askedFor([1]))).toBeLessThan(asked - 1);
    const expected = placedIntoCreated(loadDocument(bytes), 'view', [0, 1]).save().toBytes();
    reads.length = 0;
    const fits = placedIntoCreated(load(asked), 'view', [0, 1]);
    // The load and the placements each read less than the save, so the save is what the allowance refuses.
    expect(total(reads)).toBeLessThan(asked - 1);
    expect([fits.save().toBytes(), fits.save().toBytes()]).toStrictEqual([expected, expected]);
    reads.length = 0;
    const short = placedIntoCreated(load(asked - 1), 'view', [0, 1]);
    expect(total(reads)).toBeLessThan(asked - 1);
    const refused = refusedBy(() => short.save());
    expect(refused).toBeInstanceOf(ResourceLimitError);
    expect(refused?.reason).toBe('max-source-read-bytes');
  });

  it("counts the reads of a loaded target's save of data copied by view against the source's maxSourceReadBytes and the target's own, each read with fresh allowances, at their count and one byte under it", async () => {
    const bytes = placedFile();
    const reads: Array<readonly [number, number]> = [];
    const place = (sourceLimit = Number.POSITIVE_INFINITY, targetLimit = Number.POSITIVE_INFINITY): SavedPdf =>
      placedIntoLoaded(
        loadDocument(sourceOf(bytes, reads), { sourcePageBytes: PAGE, sourceCacheBytes: 2 * PAGE, maxSourceReadBytes: sourceLimit }),
        loadDocument(filePdf([10]), { maxSourceReadBytes: targetLimit }),
        'view',
      ).save(UPDATE);
    const measured = place();
    reads.length = 0;
    const expected = measured.toBytes();
    const asked = total(reads);
    expect(expected).toStrictEqual(
      placedIntoLoaded(loadDocument(bytes), loadDocument(filePdf([10])), 'view')
        .save(UPDATE)
        .toBytes(),
    );
    for (const [sourceLimit, targetLimit] of [
      [asked, Number.POSITIVE_INFINITY],
      [Number.POSITIVE_INFINITY, asked],
    ] as const) {
      reads.length = 0;
      const saved = place(sourceLimit, targetLimit);
      expect(total(reads)).toBeLessThan(asked - 1);
      expect([saved.toBytes(), await streamed(saved.toStream()), saved.toBytes()]).toStrictEqual([expected, expected, expected]);
    }
    for (const [sourceLimit, targetLimit] of [
      [asked - 1, Number.POSITIVE_INFINITY],
      [Number.POSITIVE_INFINITY, asked - 1],
    ] as const) {
      reads.length = 0;
      const saved = place(sourceLimit, targetLimit);
      expect(total(reads)).toBeLessThan(asked - 1);
      expect(() => saved.toBytes()).toThrow(ResourceLimitError);
      expect(() => saved.toBytes()).toThrow(expect.objectContaining({ reason: 'max-source-read-bytes' }));
      await expect(streamed(saved.toStream())).rejects.toThrow(expect.objectContaining({ reason: 'max-source-read-bytes' }));
    }
  });

  it("asks a loaded target's shouldStop after each page a synchronous read of its save reads of data copied by view, and stops before reading the next", () => {
    const bytes = placedFile();
    const reads: Array<readonly [number, number]> = [];
    let armed = false;
    let stop = false;
    const source = loadDocument(
      sourceOf(bytes, reads, () => {
        stop = armed;
        return undefined;
      }),
      { sourcePageBytes: PAGE },
    );
    const saved = placedIntoLoaded(source, loadDocument(filePdf([10]), { shouldStop: () => stop }), 'view').save(UPDATE);
    for (const read of [() => saved.toBytes(), () => saved.chunks]) {
      reads.length = 0;
      stop = false;
      armed = true;
      const error = refusedBy(read);
      armed = false;
      expect(error).toBeInstanceOf(ResourceLimitError);
      expect(error?.reason).toBe('stopped');
      expect(reads).toHaveLength(1);
    }
  });
});

// A file whose content stream, object 4, runs across six pages of the source, four of them data alone, with a file identifier so that an update derives its second one, ending with or without the end-of-line after %%EOF.
const savedFile = (xref: 'classic' | 'stream', endOfLine: boolean): Uint8Array => {
  const { bytes } = buildPdf([
    {
      xref,
      trailer: '/Root 1 0 R/ID[<00112233445566778899aabbccddeeff><ffeeddccbbaa99887766554433221100>]',
      objects: pageObjects([content(0, 20_000, false)]),
    },
  ]);
  return endOfLine ? bytes : bytes.subarray(0, -1);
};
const edits = {
  none: () => undefined,
  contentAndBox: (document: LoadedDocument) => {
    document.replaceStreamData(pdfReference(4, 0), latin1Bytes('0.5 g 0 0 20 20 re f'), { filter: 'FlateDecode' });
    document.page(0).setBox('MediaBox', rect(pt(0), pt(0), pt(30), pt(40)));
  },
} satisfies Record<string, (document: LoadedDocument) => void>;
const saves = [{ mode: 'incremental' }, {}, { fileIdentifier: [latin1Bytes('first'), latin1Bytes('second')] }] as const satisfies Array<SaveOptions>;
// What a save of `document` after `edit` writes, with its mode and warnings.
const written = (document: LoadedDocument, edit: (document: LoadedDocument) => void, options: SaveOptions) => {
  edit(document);
  const saved = document.save(options);
  return { mode: saved.mode, warnings: saved.warnings, bytes: saved.toBytes() };
};
// The bytes `stream` gives, read to its end, rejecting with the error that ends it.
const streamed = async (stream: ReadableStream<Uint8Array>): Promise<Uint8Array> => {
  const chunks: Array<Uint8Array> = [];
  for await (const chunk of stream) {
    chunks.push(chunk);
  }
  return Uint8Array.from(chunks.flatMap(chunk => [...chunk]));
};
// The processed bytes the save and a read of it charge a budget on `document`.
const charge = (document: LoadedDocument, edit: (document: LoadedDocument) => void, options: SaveOptions): number => {
  edit(document);
  const budget = createBudget([document]);
  budget.run(() => {
    document.save(options).toBytes();
  });
  return budget.processedBytes.spent;
};

describe('an incremental save of a document read from a random-access source', () => {
  it.for([
    { xref: 'classic', endOfLine: true, pageBytes: PAGE },
    { xref: 'classic', endOfLine: false, pageBytes: PAGE + 1 },
    { xref: 'stream', endOfLine: true, pageBytes: PAGE + 1 },
    { xref: 'stream', endOfLine: false, pageBytes: PAGE },
  ] as const)(
    'writes the bytes the same file held in one array writes, charged as the file in segments of the page size, a $xref file at pages of $pageBytes bytes',
    ({ xref, endOfLine, pageBytes }) => {
      const bytes = savedFile(xref, endOfLine);
      for (const edit of Object.values(edits)) {
        for (const options of saves) {
          const paged = loadDocument(sourceOf(bytes), { sourcePageBytes: pageBytes });
          expect(written(paged, edit, options)).toStrictEqual(written(loadDocument(bytes), edit, options));
          const charges = [loadDocument(sourceOf(bytes), { sourcePageBytes: pageBytes }), loadDocument(segmentsOf(bytes, pageBytes))].map(document =>
            charge(document, edit, options),
          );
          expect(charges[0]).toBe(charges[1]);
        }
      }
      // Without changes the update is the file itself, kept as the source's bytes rather than in memory.
      expect(loadDocument(sourceOf(bytes), { sourcePageBytes: pageBytes }).save().kind).toBe('streamed');
      expect(loadDocument(bytes).save().kind).toBe('buffered');
    },
  );

  it('reads the original bytes again at every read of the result, a page at a time past the page cache, and none for byteLength', async () => {
    const bytes = savedFile('classic', true);
    const reads: Array<readonly [number, number]> = [];
    const document = loadDocument(sourceOf(bytes, reads), { sourcePageBytes: PAGE, sourceCacheBytes: 2 * PAGE, parsedObjectCacheBytes: 0 });
    const catalog = document.get(pdfReference(1, 0));
    reads.length = 0;
    const saved = document.save({ mode: 'incremental' });
    expect([saved.byteLength, reads]).toStrictEqual([bytes.length, []]);
    const pages = Array.from({ length: Math.ceil(bytes.length / PAGE) }, (_, index) => [index * PAGE, Math.min(PAGE, bytes.length - index * PAGE)]);
    expect(saved.toBytes()).toStrictEqual(bytes);
    expect(reads).toStrictEqual(pages);
    reads.length = 0;
    expect(await streamed(saved.toStream())).toStrictEqual(bytes);
    expect(reads).toStrictEqual(pages);
    // The cache of two pages still holds the page of the catalog, which reads through the cache would have dropped.
    reads.length = 0;
    expect(document.get(pdfReference(1, 0))).toStrictEqual(catalog);
    expect(reads).toStrictEqual([]);
  });

  it.for(['none', 'contentAndBox'] as const)(
    "counts each read of the result against the document's maxSourceReadBytes, at the file's length and one byte under it, after edit %s",
    async key => {
      const bytes = savedFile('classic', true);
      const loadReads: Array<readonly [number, number]> = [];
      const load = (maxSourceReadBytes: number): LoadedDocument => loadDocument(sourceOf(bytes, loadReads), { sourcePageBytes: PAGE, maxSourceReadBytes });
      const expected = written(loadDocument(bytes), edits[key], { mode: 'incremental' }).bytes;
      expect(written(load(bytes.length), edits[key], { mode: 'incremental' }).bytes).toStrictEqual(expected);
      loadReads.length = 0;
      const tight = load(bytes.length - 1);
      // The load reads less than the file, so the read of the result is what the allowance refuses.
      expect(total(loadReads)).toBeLessThan(bytes.length - 1);
      edits[key](tight);
      const saved = tight.save({ mode: 'incremental' });
      expect(() => saved.toBytes()).toThrow(ResourceLimitError);
      expect(() => saved.toBytes()).toThrow(expect.objectContaining({ reason: 'max-source-read-bytes' }));
      await expect(streamed(saved.toStream())).rejects.toThrow(ResourceLimitError);
      await expect(streamed(saved.toStream())).rejects.toThrow(expect.objectContaining({ reason: 'max-source-read-bytes' }));
    },
  );

  it("asks the document's shouldStop after each page a synchronous read of the result reads, and stops before reading the next", () => {
    const bytes = savedFile('classic', true);
    const reads: Array<readonly [number, number]> = [];
    let armed = false;
    let stop = false;
    const source = sourceOf(bytes, reads, () => {
      stop = armed;
      return undefined;
    });
    const document = loadDocument(source, { sourcePageBytes: PAGE, shouldStop: () => stop });
    const saved = document.save({ mode: 'incremental' });
    for (const read of [() => saved.toBytes(), () => saved.chunks]) {
      reads.length = 0;
      stop = false;
      armed = true;
      const error = refusedBy(read);
      armed = false;
      expect(error).toBeInstanceOf(ResourceLimitError);
      expect(error?.reason).toBe('stopped');
      expect(reads).toStrictEqual([[0, PAGE]]);
    }
  });
});

// A file with a file identifier, so that a full rewrite derives its second one, holding a content stream of 20,000 bytes, a stream whose Length is 5 bytes short of its 12,288 bytes of data, which a full rewrite writes again, and a dictionary of 6,000 bytes, which generating object streams packs, each across pages of the source, and a comment after %%EOF, which a full rewrite leaves out; with a cross-reference stream, also an object stream of two members.
const rewrittenFile = (xref: 'classic' | 'stream'): Uint8Array<ArrayBuffer> => {
  const data = 'w'.repeat(3 * PAGE);
  const { text } = buildPdf([
    {
      xref,
      trailer: '/Root 1 0 R/ID[<00112233445566778899aabbccddeeff><ffeeddccbbaa99887766554433221100>]',
      objects: [
        ...pageObjects([content(0, 20_000, false)]),
        { number: 5, body: `<</Kind/Short/Length ${String(data.length - 5)}>>\nstream\n${data}\nendstream` },
        { number: 6, body: `<</Kind/Long/Pad (${'d'.repeat(6000)})>>` },
        { number: 7, body: '<</Kind/Small>>' },
      ],
      ...(xref === 'stream'
        ? {
            objectStreams: [
              {
                number: 10,
                members: [
                  { number: 11, body: '<</Kind/First>>' },
                  { number: 12, body: '[1 2 3]' },
                ],
              },
            ],
          }
        : null),
    },
  ]);
  return latin1Bytes(`${text}%junk after the end\n`);
};
const fullSaves = [
  { mode: 'full' },
  { mode: 'full', objectStreams: 'generate' },
  { objectStreams: 'generate' },
  { mode: 'full', fileIdentifier: [latin1Bytes('first'), latin1Bytes('second')] },
] as const satisfies Array<SaveOptions>;
const GENERATE = { mode: 'full', objectStreams: 'generate' } as const satisfies SaveOptions;
// Paging of two pages kept and no parsed object, so that a packed save reads its rewritten objects again from the source.
const REREAD = { sourcePageBytes: PAGE, sourceCacheBytes: 2 * PAGE, parsedObjectCacheBytes: 0 } as const satisfies LoadOptions;

// A file of one page and 1,000 small objects, so that a full rewrite checks a gap between each two of the objects it keeps.
const manyObjects = (): Uint8Array<ArrayBuffer> =>
  buildPdf([
    {
      xref: 'classic',
      trailer: '/Root 1 0 R',
      objects: [
        ...pageObjects([content(0, 0, false)]),
        ...Array.from({ length: 1000 }, (_, index) => ({ number: 5 + index, body: `<</N ${String(index)}>>` })),
      ],
    },
  ]).bytes;

// The document with each of its four objects replaced by its own value.
const replaced = (document: LoadedDocument): LoadedDocument => {
  for (const number of [1, 2, 3, 4]) {
    document.set(pdfReference(number, 0), document.get(pdfReference(number, 0)));
  }
  return document;
};

describe('a full rewrite of a document read from a random-access source', () => {
  it.for([
    { xref: 'classic', pageBytes: PAGE },
    { xref: 'classic', pageBytes: PAGE + 1 },
    { xref: 'stream', pageBytes: PAGE },
    { xref: 'stream', pageBytes: PAGE + 1 },
  ] as const)(
    'writes the bytes the same file held in one array writes, charged as the file in segments of the page size, a $xref file at pages of $pageBytes bytes',
    ({ xref, pageBytes }) => {
      const bytes = rewrittenFile(xref);
      for (const edit of Object.values(edits)) {
        for (const options of fullSaves) {
          const paged = loadDocument(sourceOf(bytes), { sourcePageBytes: pageBytes });
          expect(written(paged, edit, options)).toStrictEqual(written(loadDocument(bytes), edit, options));
          const charges = [loadDocument(sourceOf(bytes), { sourcePageBytes: pageBytes }), loadDocument(segmentsOf(bytes, pageBytes))].map(document =>
            charge(document, edit, options),
          );
          expect(charges[0]).toBe(charges[1]);
          expect([loadDocument(sourceOf(bytes), { sourcePageBytes: pageBytes }).save(options).kind, loadDocument(bytes).save(options).kind]).toStrictEqual([
            'streamed',
            'buffered',
          ]);
        }
      }
    },
  );

  it.for(fullSaves)(
    'reads the kept objects again at every read of the result, a page at a time past the page cache, and none for byteLength, saved with %o',
    async options => {
      const bytes = rewrittenFile('stream');
      const reads: Array<readonly [number, number]> = [];
      const document = loadDocument(sourceOf(bytes, reads), REREAD);
      const saved = document.save(options);
      const expected = loadDocument(bytes).save(options).toBytes();
      const catalog = document.get(pdfReference(1, 0));
      reads.length = 0;
      expect([saved.byteLength, reads]).toStrictEqual([expected.length, []]);
      expect(saved.toBytes()).toStrictEqual(expected);
      const first = [...reads];
      expect(first.filter(([offset, length]) => length > PAGE - (offset % PAGE))).toStrictEqual([]);
      expect(total(first)).toBeGreaterThan(0);
      reads.length = 0;
      expect(await streamed(saved.toStream())).toStrictEqual(expected);
      expect(reads).toStrictEqual(first);
      // The cache of two pages still holds the page of the catalog, which reads through the cache would have dropped.
      reads.length = 0;
      expect(document.get(pdfReference(1, 0))).toStrictEqual(catalog);
      expect(reads).toStrictEqual([]);
    },
  );

  it.for(['classic', 'stream'] as const)(
    "counts every byte a packed save of a %s file asks the source for against the document's maxSourceReadBytes, the objects it reads again included, at that count and one byte under it",
    xref => {
      const bytes = rewrittenFile(xref);
      const reads: Array<readonly [number, number]> = [];
      const measured = loadDocument(sourceOf(bytes, reads), REREAD);
      reads.length = 0;
      measured.save(GENERATE);
      const asked = total(reads);
      const preserved = loadDocument(sourceOf(bytes, reads), REREAD);
      reads.length = 0;
      preserved.save({ mode: 'full' });
      // The packed save reads its rewritten objects again, which the save that keeps the layout does not.
      expect(asked).toBeGreaterThan(total(reads));
      const expected = loadDocument(bytes).save(GENERATE).toBytes();
      const load = (maxSourceReadBytes: number): LoadedDocument => loadDocument(sourceOf(bytes, reads), { ...REREAD, maxSourceReadBytes });
      expect(load(asked).save(GENERATE).toBytes()).toStrictEqual(expected);
      reads.length = 0;
      const tight = load(asked - 1);
      expect(total(reads)).toBeLessThan(asked - 1);
      expect(() => tight.save(GENERATE)).toThrow(ResourceLimitError);
      expect(() => load(asked - 1).save(GENERATE)).toThrow(expect.objectContaining({ reason: 'max-source-read-bytes' }));
    },
  );

  it("charges a budget every byte a packed save asks the source for, the objects it reads again included, and refuses the save past the budget's maxSourceReadBytes", () => {
    const bytes = rewrittenFile('stream');
    const reads: Array<readonly [number, number]> = [];
    const document = loadDocument(sourceOf(bytes, reads), REREAD);
    const budget = createBudget([document]);
    reads.length = 0;
    budget.run(() => document.save(GENERATE));
    const asked = total(reads);
    expect(budget.sourceReadBytes.spent).toBe(asked);
    const fits = loadDocument(sourceOf(bytes), REREAD);
    expect(refusedBy(() => createBudget([fits], { maxSourceReadBytes: asked }).run(() => fits.save(GENERATE)))).toBeUndefined();
    const short = loadDocument(sourceOf(bytes), REREAD);
    const refused = refusedBy(() => createBudget([short], { maxSourceReadBytes: asked - 1 }).run(() => short.save(GENERATE)));
    expect(refused?.reason).toBe('max-source-read-bytes');
  });

  it("asks the document's shouldStop after each page a synchronous read of the result reads, and stops before reading the next", () => {
    const bytes = rewrittenFile('classic');
    const reads: Array<readonly [number, number]> = [];
    let armed = false;
    let stop = false;
    const source = sourceOf(bytes, reads, () => {
      stop = armed;
      return undefined;
    });
    const document = loadDocument(source, { sourcePageBytes: PAGE, shouldStop: () => stop });
    for (const options of [{ mode: 'full' }, GENERATE] as const) {
      stop = false;
      const saved = document.save(options);
      for (const read of [() => saved.toBytes(), () => saved.chunks]) {
        reads.length = 0;
        stop = false;
        armed = true;
        const error = refusedBy(read);
        armed = false;
        expect(error).toBeInstanceOf(ResourceLimitError);
        expect(error?.reason).toBe('stopped');
        expect(reads.length).toBe(1);
      }
    }
  });

  it('rewrites a document whose every object was replaced as a streamed save of the bytes the same file held in one array writes', () => {
    const bytes = filePdf([10]);
    for (const options of [{ mode: 'full' }, GENERATE] as const) {
      const saved = replaced(loadDocument(sourceOf(bytes), { sourcePageBytes: PAGE })).save(options);
      const expected = replaced(loadDocument(bytes)).save(options);
      expect([saved.kind, saved.toBytes()]).toStrictEqual(['streamed', expected.toBytes()]);
    }
  });

  it('checks the gaps between the objects it keeps through the page cache rather than reading each again from the source', () => {
    const reads: Array<readonly [number, number]> = [];
    const document = loadDocument(sourceOf(manyObjects(), reads), { sourcePageBytes: PAGE });
    reads.length = 0;
    document.save({ mode: 'full', fileIdentifier: [latin1Bytes('first'), latin1Bytes('second')] });
    // The last 4,096 bytes and the bytes after startxref. The objects whose header runs across a page boundary, such as object 148 at byte 4,092, are parsed from the pages the cache holds, and no gap is read again.
    expect(reads).toStrictEqual([
      [44_165, PAGE],
      [48_239, 22],
    ]);
  });

  it('stops reading the bytes after %%EOF at the first that is not white space, and drops them', () => {
    const bytes = latin1Bytes(`${latin1Text(rewrittenFile('classic'))}${' '.repeat(3 * PAGE)}`);
    const reads: Array<readonly [number, number]> = [];
    const document = loadDocument(sourceOf(bytes, reads), REREAD);
    reads.length = 0;
    const saved = document.save({ mode: 'full', fileIdentifier: [latin1Bytes('first'), latin1Bytes('second')] });
    expect(saved.warnings).toStrictEqual([
      { code: 'junk-dropped', detail: '12309 bytes after the located %%EOF are left out, including any incomplete update or objects there' },
    ]);
    // The search for startxref reads the pages of the white space back from the end. After the 256 bytes that hold %%EOF, the check of the bytes after it stops at the comment there, in a page the cache holds, and reads no page of the white space. The string in object 6 runs across three pages, so the pages of it past the cache are read twice, once as it is counted and once as it is decoded.
    expect(reads).toStrictEqual([
      [47_226, PAGE],
      [45_056, PAGE],
      [40_960, PAGE],
      [36_864, PAGE],
      [32_768, PAGE],
      [38_992, 256],
      [0, PAGE],
      [16_384, PAGE],
      [28_672, PAGE],
      [49_152, 2170],
      [45_056, PAGE],
      [40_960, PAGE],
      [36_864, PAGE],
      [32_768, PAGE],
      [28_672, PAGE],
      [16_384, PAGE],
      [20_480, PAGE],
      [24_576, PAGE],
      [28_672, PAGE],
      [32_768, PAGE],
      [36_864, PAGE],
      [32_768, PAGE],
      [36_864, PAGE],
      [36_864, PAGE],
      [0, PAGE],
      [16_384, PAGE],
      [28_672, PAGE],
      [20_309, 28],
    ]);
  });

  it('reads a value it writes again across pages of the source a page at a time, past the page cache', () => {
    const reads: Array<readonly [number, number]> = [];
    const document = loadDocument(sourceOf(rewrittenFile('stream'), reads), REREAD);
    reads.length = 0;
    document.save(GENERATE);
    expect(reads.filter(([, length]) => length > PAGE)).toStrictEqual([]);
    // The dictionary of object 6 runs from byte 32,659 to byte 38,680, across three pages, and its string is read as it is counted and again as it is decoded, so the two pages of it past the cache are read twice; it is read again as [32_659, PAGE] and [36_755, 1925] once the cache of two pages no longer holds it.
    expect(reads).toStrictEqual([
      [35_035, PAGE],
      [39_089, 42],
      [16_384, PAGE],
      [28_672, PAGE],
      [36_864, 2267],
      [16_384, PAGE],
      [20_480, PAGE],
      [24_576, PAGE],
      [28_672, PAGE],
      [32_768, PAGE],
      [36_864, 2267],
      [32_768, PAGE],
      [36_864, 2267],
      [36_864, 2267],
      [0, PAGE],
      [PAGE, PAGE],
      [16_384, PAGE],
      [28_672, PAGE],
      [20_309, 28],
      [32_768, PAGE],
      [36_864, 2267],
      [32_659, PAGE],
      [36_755, 1925],
      [0, PAGE],
      [15, 44],
      [204, 3892],
      [PAGE, PAGE],
      [8192, PAGE],
      [12_288, PAGE],
      [16_384, 3916],
      [38_719, 109],
      [16_384, PAGE],
      [28_672, PAGE],
      [20_309, 28],
      [20_345, 135],
      [20_480, PAGE],
      [24_576, PAGE],
      [28_672, 3961],
    ]);
  });
});

describe('a refused read of the source', () => {
  const bytes = filePdf([5000, 9000]);
  const paging: LoadOptions = { sourcePageBytes: PAGE, sourceCacheBytes: 2 * PAGE };

  it('throws ResourceLimitError source-read-failed with what was asked for and the thrown value, a ParseError included', () => {
    const thrown = new ParseError('a read of the store failed', 0);
    const source = sourceOf(bytes, [], () => {
      throw thrown;
    });
    expect(() => loadDocument(source, paging)).toThrow(ResourceLimitError);
    expect(() => loadDocument(source, paging)).toThrow(expect.objectContaining({ reason: 'source-read-failed', offset: 0, length: 1024, cause: thrown }));
  });

  it.each<readonly [string, (target: Uint8Array) => number]>([
    ['a count one short', target => target.length - 1],
    ['a count one long', target => target.length + 1],
    ['a count that is not a number', () => Number.NaN],
  ])('throws InvalidArgumentError source-read-result for %s', (_name, result) => {
    const source: RandomAccessSource = {
      byteLength: bytes.length,
      read(offset, target) {
        target.set(bytes.subarray(offset, offset + target.length));
        return result(target);
      },
    };
    expect(() => loadDocument(source, paging)).toThrow(InvalidArgumentError);
    expect(() => loadDocument(source, paging)).toThrow(expect.objectContaining({ reason: 'source-read-result' }));
  });

  it('refuses a read that returns a promise of the count', () => {
    const source = {
      byteLength: bytes.length,
      read: (offset: number, target: Uint8Array): Promise<number> => {
        target.set(bytes.subarray(offset, offset + target.length));
        return Promise.resolve(target.length);
      },
    };
    // @ts-expect-error A read that returns a promise, as an async one does, is refused by the declared type and by the load.
    const load = (): LoadedDocument => loadDocument(source, paging);
    expect(load).toThrow(InvalidArgumentError);
    expect(load).toThrow(expect.objectContaining({ reason: 'source-read-result' }));
  });

  it.each<readonly [string, () => object]>([
    [
      'a revoked proxy',
      () => {
        const { proxy, revoke } = Proxy.revocable({}, {});
        revoke();
        return proxy;
      },
    ],
    [
      'a proxy whose getPrototypeOf throws a ParseError',
      () =>
        new Proxy(
          {},
          {
            getPrototypeOf: () => {
              throw new ParseError('a trap that throws', 0);
            },
          },
        ),
    ],
  ])('refuses a read that returns %s, rather than letting the check of the result throw', (_name, result) => {
    const source = {
      byteLength: bytes.length,
      read: (offset: number, target: Uint8Array): object => {
        target.set(bytes.subarray(offset, offset + target.length));
        return result();
      },
    };
    // @ts-expect-error A read that returns an object is refused by the declared type and by the load.
    const load = (): LoadedDocument => loadDocument(source, paging);
    expect(load).toThrow(InvalidArgumentError);
    expect(load).toThrow(expect.objectContaining({ reason: 'source-read-result' }));
  });

  it('passes a failed read of image data during a render through the image drawing, which would draw a placeholder for damage', () => {
    const image = filePdf([10], imageBody('raw', 300, 300, 3));
    const { start, end } = dataOf(image);
    // Only the image reader reads the pages inside the image data, which hold no object header and no endstream.
    const document = loadDocument(
      sourceOf(image, [], (offset, target) => (offset >= start + PAGE && offset < end - PAGE ? target.length - 1 : undefined)),
      paging,
    );
    expect(() => renderPage(document, 0, SIZE)).toThrow(InvalidArgumentError);
    expect(() => renderPage(document, 0, SIZE)).toThrow(expect.objectContaining({ reason: 'source-read-result' }));
  });

  it.each<readonly [string, (target: Uint8Array) => number, new (...args: never) => Error, string]>([
    [
      'a throw',
      () => {
        throw new Error('the disk is gone');
      },
      ResourceLimitError,
      'source-read-failed',
    ],
    ['a short count', target => target.length - 1, InvalidArgumentError, 'source-read-result'],
  ])(
    "passes %s at a JPEG's page that its rows read again during a render through the image drawing, which would draw the rows decoded before it",
    (_name, fail, type, reason) => {
      // A grey JPEG of 512 by 800 samples whose DC terms alternate about 90 above and below 128, so that its data runs across three pages.
      const targets = Array.from({ length: 64 * 100 }, (_, index) => (index % 2 === 0 ? 90 : -90) + ((index * 37) % 61) - 30);
      const jpeg = dcJpeg({ width: 512, height: 800, differences: targets.map((target, index) => target - (targets[index - 1] ?? 0)) });
      const image = filePdf(
        [10],
        streamBody('/Type/XObject/Subtype/Image/Width 512/Height 800/ColorSpace/DeviceGray/BitsPerComponent 8/Filter/DCTDecode', latin1Text(jpeg)),
      );
      const { start, end } = dataOf(image);
      const second = (Math.floor(start / PAGE) + 1) * PAGE;
      expect(end - second).toBeGreaterThan(PAGE);
      // Only the image reader reads the second page of the image data, which holds no object header and no endstream: once to find the scan's end, and again for the rows.
      let reads = 0;
      const document = loadDocument(
        sourceOf(image, [], (offset, target) => {
          if (offset === second) {
            reads++;
            if (reads === 2) {
              return fail(target);
            }
          }
          return undefined;
        }),
        paging,
      );
      let error: unknown;
      try {
        renderPage(document, 0, SIZE);
      } catch (error_: unknown) {
        error = error_;
      }
      expect(error).toBeInstanceOf(type);
      expect({ reason: error instanceof Error && 'reason' in error ? error.reason : undefined, reads }).toStrictEqual({ reason, reads: 2 });
    },
  );

  it('passes a failed read of Flate image data during a colour conversion through the check of its decoded length, which would report the image as damaged', () => {
    // A DeviceRGB image of 64 columns and 400 rows of noise, whose Flate data spans about 19 pages of the source.
    const dictionary = '/Type/XObject/Subtype/Image/Width 64/Height 400/ColorSpace/DeviceRGB/BitsPerComponent 8/Filter/FlateDecode';
    const image = filePdf([10], streamBody(dictionary, latin1Text(deflateZlib(noise(64 * 3 * 400, 5)))));
    const { start, end } = dataOf(image);
    const thrown = new Error('the disk is gone');
    // Only the image reader reads the pages inside the image data, which hold no object header and no endstream.
    const source = sourceOf(image, [], offset => {
      if (offset >= start + PAGE && offset < end - PAGE) {
        throw thrown;
      }
      return undefined;
    });
    const convert = () =>
      convertToCmyk(loadDocument(source, paging), {
        sourceRgbProfile: srgbBytes,
        outputProfile: fograBytes,
        outputIntent: { outputConditionIdentifier: 'FOGRA28' },
      });
    expect(convert).toThrow(ResourceLimitError);
    expect(convert).toThrow(expect.objectContaining({ reason: 'source-read-failed', cause: thrown }));
  });

  it('passes a refused read during a walk through the reading of how objects are written, which would take them for irregular', () => {
    // Three ExtGState objects on pages 0, 2 and 4 of the source, which the walk reads again once the visit has run, past the cache of two pages.
    const pad = streamBody('', 'x'.repeat(10_000));
    const pdf = buildPdf([
      {
        xref: 'classic',
        trailer: '/Root 1 0 R',
        objects: [
          { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
          { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
          { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 10 10]/Contents 4 0 R/Resources<</ExtGState<</A 6 0 R/B 7 0 R/C 8 0 R>>>>>>' },
          { number: 6, body: '<</CA 1>>' },
          { number: 9, body: pad },
          { number: 7, body: '<</CA 1>>' },
          { number: 10, body: pad },
          { number: 8, body: '<</CA 1>>' },
          { number: 4, body: streamBody('', '/A gs /B gs /C gs 0 0 1 rg 0 0 5 5 re f') },
        ],
      },
    ]).bytes;
    // Once a visit has run, the source answers each read one byte short while `refusing`.
    let refusing = true;
    let visited = false;
    const document = loadDocument(
      sourceOf(pdf, [], (_offset, target) => (refusing && visited ? target.length - 1 : undefined)),
      paging,
    );
    const walk = () => {
      visited = false;
      return walkPaints(document, 0, () => {
        visited = true;
        return undefined;
      });
    };
    expect(walk).toThrow(InvalidArgumentError);
    expect(walk).toThrow(expect.objectContaining({ reason: 'source-read-result' }));
    refusing = false;
    // Read again from a source that answers, every object is regular: none was kept as irregular from the refused reads.
    expect(walk().warnings.filter(warning => warning.code === 'renderers-differ')).toStrictEqual([]);
  });

  it('refuses a read that reads the document it serves, during a render of a page not in the cache', () => {
    let document: LoadedDocument | undefined;
    let reenter = false;
    const source = sourceOf(bytes, [], () => {
      if (reenter && document !== undefined) {
        document.get(pdfReference(1, 0));
      }
      return undefined;
    });
    document = loadDocument(source, paging);
    reenter = true;
    let refusal: unknown;
    try {
      renderPage(document, 1, SIZE);
    } catch (error: unknown) {
      refusal = error;
    }
    expect(refusal).toBeInstanceOf(ResourceLimitError);
    expect(refusal).toMatchObject({ reason: 'source-read-failed' });
    const cause = refusal instanceof ResourceLimitError ? refusal.cause : undefined;
    expect(cause).toBeInstanceOf(InvalidArgumentError);
    expect(cause).toMatchObject({ reason: 'source-read-reentry' });
  });
});

// A file of one page that draws a rectangle, text in an embedded TrueType font whose program runs across two pages of the source, a Flate image, a Flate image whose data ends before its Height, which the render reports, and a form that draws text in the same font. Reading it after the load warns twice: its content stream's Length is short, and the first image's dictionary repeats Decode. With `layout` 'object stream', the font and its descriptor are members of object stream 20, read with a cross-reference stream, whose Flate checksum is wrong, which its decode reports in a warning that names no object.
const reusableFile = (layout: 'objects' | 'object stream' = 'objects'): Uint8Array<ArrayBuffer> => {
  const program = syntheticTrueType({
    name: 'Shapes',
    glyphs: [
      { advance: 500 },
      { advance: 500, box: [40, 0, 460, 700] },
      {
        advance: 600,
        box: [0, 0, 600, 700],
        contours: [
          [
            [0, 0, true],
            [300, 700, false],
            [600, 0, true],
          ],
        ],
      },
    ],
    characters: [
      [0x41, 1],
      [0x42, 2],
    ],
  });
  const drawing = `0.2 0.4 0.6 rg 0 0 5 5 re f BT /F1 8 Tf 1 2 Td (AB) Tj ET q 10 0 0 20 0 0 cm /Im Do Q q 5 0 0 5 0 0 cm /Short Do Q /Fm Do\n%${'p'.repeat(7000)}\n1 0 0 rg 5 15 5 5 re f`;
  const font: Array<TestObject> = [
    {
      number: 5,
      body: '<</Type/Font/Subtype/TrueType/BaseFont/Shapes/Encoding/WinAnsiEncoding/FirstChar 65/LastChar 66/Widths[500 600]/FontDescriptor 6 0 R>>',
    },
    { number: 6, body: '<</Type/FontDescriptor/FontName/Shapes/Flags 32/Flags 32/Ascent 800/Descent -200/MissingWidth 99 0 R/FontFile2 7 0 R>>' },
  ];
  const objects: Array<TestObject> = [
    { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
    { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
    {
      number: 3,
      body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 10 20]/Contents 4 0 R/Resources<</Font<</F1 5 0 R>>/XObject<</Im 8 0 R/Short 9 0 R/Fm 10 0 R>>>>>>',
    },
    { number: 4, body: `<</Length 10>>\nstream\n${drawing}\nendstream` },
    { number: 7, body: streamBody('', latin1Text(program)) },
    {
      number: 8,
      body: streamBody(
        '/Type/XObject/Subtype/Image/Width 100/Height 300/ColorSpace/DeviceGray/BitsPerComponent 8/Filter/FlateDecode/Decode[0 1]/Decode[1 0]',
        latin1Text(deflateZlib(noise(30_000, 3))),
      ),
    },
    {
      number: 9,
      body: streamBody(
        '/Type/XObject/Subtype/Image/Width 50/Height 60/ColorSpace/DeviceGray/BitsPerComponent 8/Filter/FlateDecode',
        latin1Text(deflateZlib(noise(1500, 5))),
      ),
    },
    {
      number: 10,
      body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 10 20]/Resources<</Font<</F1 5 0 R>>>>', `BT /F1 6 Tf 2 12 Td (BA) Tj ET\n%${'f'.repeat(16_000)}`),
    },
  ];
  if (layout === 'objects') {
    return buildPdf([{ xref: 'classic', trailer: '/Root 1 0 R', objects: [...objects.slice(0, 4), ...font, ...objects.slice(4)] }]).bytes;
  }
  const { bytes, text } = buildPdf([{ xref: 'stream', trailer: '/Root 1 0 R', objects, objectStreams: [{ number: 20, members: font, encoding: 'flate' }] }]);
  // The last byte of the Adler-32 checksum that ends the Flate data of object stream 20, changed, so that its decode warns (RFC 1950, 2.2).
  const checksumEnd = text.indexOf('\nendstream', text.indexOf('20 0 obj')) - 1;
  bytes[checksumEnd] = (bytes[checksumEnd] ?? 0) ^ 1;
  return bytes;
};

// A source over `bytes` whose `arm(k)` restarts its count of reads and makes its k-th read from then on throw `thrown`, once; `reads` is the count since the last arm.
const failingOnce = (bytes: Uint8Array, thrown: unknown) => {
  let reads = 0;
  let failing = 0;
  const source: RandomAccessSource = {
    byteLength: bytes.length,
    read(offset, target) {
      reads++;
      if (reads === failing) {
        throw thrown;
      }
      target.set(bytes.subarray(offset, offset + target.length));
      return target.length;
    },
  };
  return {
    source,
    arm: (k: number): void => {
      reads = 0;
      failing = k;
    },
    reads: (): number => reads,
  };
};

const sha256 = async (bytes: Uint8Array<ArrayBuffer>): Promise<string> => hex(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)));

// What a call gives a reader: the bytes it returns, pixels or a saved file, and everything else it returns.
interface Retried {
  readonly bytes: Uint8Array<ArrayBuffer>;
  readonly value: unknown;
}

// Runs one call of the library, such as a save or a read of its result, which a test may make again once it is refused.
type Step = <T>(call: () => T) => T;

const savedRetried = (step: Step, saved: SavedPdf): Retried => ({ bytes: step(() => saved.toBytes()), value: { mode: saved.mode, warnings: saved.warnings } });

// Each use of a document, made of the calls that `step` runs: a save and the read of its result, content stream 4 and descriptor 6 set to what reading them gives and an incremental save, and a placement into a new document, its save and the read of that.
const retriedCalls = {
  renderPage: (document: LoadedDocument, step: Step): Retried => {
    const { rgba, warnings } = step(() => renderPage(document, 0, SIZE));
    return { bytes: new Uint8Array(rgba), value: warnings };
  },
  extractText: (document: LoadedDocument, step: Step): Retried => ({ bytes: new Uint8Array(0), value: step(() => extractText(document, 0)) }),
  'a full save': (document: LoadedDocument, step: Step): Retried =>
    savedRetried(
      step,
      step(() => document.save({ mode: 'full' })),
    ),
  'an incremental save': (document: LoadedDocument, step: Step): Retried => {
    step(() => {
      document.set(pdfReference(4, 0), document.get(pdfReference(4, 0)));
      document.set(pdfReference(6, 0), document.get(pdfReference(6, 0)));
    });
    return savedRetried(
      step,
      step(() => document.save(UPDATE)),
    );
  },
  'placePage copying the data': (document: LoadedDocument, step: Step): Retried => {
    const target = step(() => placedIntoCreated(document, 'copy'));
    return savedRetried(
      step,
      step(() => target.save()),
    );
  },
  'placePage leaving the data in the source': (document: LoadedDocument, step: Step): Retried => {
    const target = step(() => placedIntoCreated(document, 'view'));
    return savedRetried(
      step,
      step(() => target.save()),
    );
  },
};

// A refused call: its reason and cause, and the document's warnings before the call and after the refusal.
interface Refusal {
  readonly reason: string;
  readonly cause: unknown;
  readonly before: ReadonlyArray<LoadWarning>;
  readonly after: ReadonlyArray<LoadWarning>;
}

// Runs each call once and, when it is refused with ResourceLimitError, records the refusal in `refusals` and makes the call again.
const retrying =
  (document: LoadedDocument, refusals: Array<Refusal>): Step =>
  call => {
    const before = document.warnings;
    try {
      return call();
    } catch (error: unknown) {
      if (!(error instanceof ResourceLimitError)) {
        throw error;
      }
      refusals.push({ reason: error.reason, cause: error.cause, before, after: document.warnings });
      return call();
    }
  };

const once: Step = call => call();

// What a use of a document gives, recorded: the reads it makes of a source, the SHA-256 digests of the bytes and of the rest of what it returns, and each warning of the document after it as its code and object number.
interface Pinned {
  readonly reads: number;
  readonly bytes: string;
  readonly value: string;
  readonly documentWarnings: ReadonlyArray<string>;
}

// Makes `use` on `bytes` loaded with `options` from a source whose k-th read throws once, for every k up to the reads the use makes and one past them, each call refused made again, checks what it gives against `use` on the file loaded from one array, and returns what that gives as Pinned records it. `prepare` runs on each document after its load and before the source counts reads.
const retried = async (
  bytes: Uint8Array,
  options: LoadOptions,
  use: (document: LoadedDocument, step: Step) => Retried,
  prepare: (document: LoadedDocument) => void = () => undefined,
): Promise<Pinned> => {
  const fresh = loadDocument(bytes, options);
  prepare(fresh);
  const expected = { result: use(fresh, once), warnings: fresh.warnings };
  const thrown = new Error('the store is unreachable');
  const counted = failingOnce(bytes, thrown);
  const measured = loadDocument(counted.source, options);
  prepare(measured);
  counted.arm(0);
  expect({ result: use(measured, once), warnings: measured.warnings }).toStrictEqual(expected);
  const reads = counted.reads();
  const record = {
    reads,
    bytes: await sha256(expected.result.bytes),
    value: await sha256(latin1Bytes(JSON.stringify(expected.result.value))),
    documentWarnings: expected.warnings.map(({ code, objectNumber }) => `${code} ${String(objectNumber)}`),
  };
  for (let k = 1; k <= reads + 1; k++) {
    const failing = failingOnce(bytes, thrown);
    const document = loadDocument(failing.source, options);
    prepare(document);
    failing.arm(k);
    const refusals: Array<Refusal> = [];
    const result = use(document, retrying(document, refusals));
    expect({ k, refusals: refusals.map(({ reason, cause }) => ({ reason, cause })) }).toStrictEqual({
      k,
      refusals: k <= reads ? [{ reason: 'source-read-failed', cause: thrown }] : [],
    });
    for (const { before, after } of refusals) {
      expect({ k, after }).toStrictEqual({ k, after: before });
    }
    expect({ k, result }).toStrictEqual({ k, result: expected.result });
    expect({ k, warnings: document.warnings }).toStrictEqual({ k, warnings: expected.warnings });
  }
  return record;
};

// Extracts the text of the first page, as a call before the one a test refuses.
const textFirst = (document: LoadedDocument): void => {
  extractText(document, 0);
};

describe('a call refused by a failed read of the source', () => {
  const paging: LoadOptions = { sourcePageBytes: PAGE, sourceCacheBytes: 2 * PAGE };

  // The call's result and the document's warnings after it, with the bytes and the rest of the result as SHA-256 digests and each warning as its code and object number, recorded from a call on the file loaded from one array.
  const recorded = {
    renderPage: {
      reads: 21,
      bytes: 'b0034c2c326b9e1eafb7c53817a0fff1dd91a670cebb212025619f365c0a3df2',
      value: '22183b750d21dca3e8f13f4adb42d0fbe440cd59e755ece4816e8c103e470221',
      documentWarnings: ['stream-length-recovered 4', 'duplicate-key 6', 'dangling-reference 99', 'duplicate-key 8'],
    },
    extractText: {
      reads: 11,
      bytes: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
      value: '3148d80e257af88094380bdde10c18fb819e6246f8d553cd5bdafaf136dafe86',
      documentWarnings: ['stream-length-recovered 4', 'duplicate-key 6', 'dangling-reference 99', 'duplicate-key 8'],
    },
    'a full save': {
      reads: 35,
      bytes: 'dccf736db2f69c85973008a56b06deffc9c8e2eca33a673c61cfe88560c2de46',
      value: '1bc7d66128713d89944f4b7a91a1e901f1a3510e514f0807c6536aa8fac91df3',
      documentWarnings: ['stream-length-recovered 4', 'duplicate-key 6', 'duplicate-key 8', 'stream-length-recovered 4', 'duplicate-key 6', 'duplicate-key 8'],
    },
    'an incremental save': {
      reads: 21,
      bytes: 'df014d3636576381b980a92c9d2656ee8779d5f9c0eb60a6b1e6f75396ea745f',
      value: '0acb17cb3c1bf3060aea8346f18f5fcc70c865e76447b55ddce906fd583bd55b',
      documentWarnings: ['stream-length-recovered 4', 'duplicate-key 6'],
    },
    'placePage copying the data': {
      reads: 26,
      bytes: 'c506dc1d83a62326777919ba82d5ffed17d71e89344835e51e33e68ed4511360',
      value: '1bc7d66128713d89944f4b7a91a1e901f1a3510e514f0807c6536aa8fac91df3',
      documentWarnings: ['stream-length-recovered 4', 'duplicate-key 6', 'duplicate-key 8', 'stream-length-recovered 4'],
    },
    'placePage leaving the data in the source': {
      reads: 26,
      bytes: 'c506dc1d83a62326777919ba82d5ffed17d71e89344835e51e33e68ed4511360',
      value: '1bc7d66128713d89944f4b7a91a1e901f1a3510e514f0807c6536aa8fac91df3',
      documentWarnings: ['stream-length-recovered 4', 'duplicate-key 6', 'duplicate-key 8', 'stream-length-recovered 4'],
    },
  } satisfies Record<keyof typeof retriedCalls, Pinned>;

  const uses = [
    'renderPage',
    'extractText',
    'a full save',
    'an incremental save',
    'placePage copying the data',
    'placePage leaving the data in the source',
  ] as const satisfies Array<keyof typeof retriedCalls>;

  it.for(uses)(
    'gives, with the call its k-th read refused made again, for every k up to the reads it makes, what %s gives on a fresh document, and leaves the warnings as they were after the refusal and as a fresh document has them after the use',
    async key => {
      expect(await retried(reusableFile(), paging, retriedCalls[key])).toStrictEqual(recorded[key]);
    },
  );

  const spareAfterText: LoadOptions = { ...paging, maxPinnedObjectStreamBytes: 0, parsedObjectCacheBytes: 2000 };

  // The uses that read the font and its descriptor, members of object stream 20, which the store keeps decoded among the pinned streams, or at a maxPinnedObjectStreamBytes of 0 in the spare pool.
  const inStream = {
    'pinned renderPage': {
      options: paging,
      use: retriedCalls.renderPage,
      pinned: {
        reads: 23,
        bytes: 'b0034c2c326b9e1eafb7c53817a0fff1dd91a670cebb212025619f365c0a3df2',
        value: '22183b750d21dca3e8f13f4adb42d0fbe440cd59e755ece4816e8c103e470221',
        documentWarnings: ['stream-length-recovered 4', 'flate-checksum-mismatch undefined', 'duplicate-key 6', 'dangling-reference 99', 'duplicate-key 8'],
      },
    },
    'pinned extractText': {
      options: paging,
      use: retriedCalls.extractText,
      pinned: {
        reads: 13,
        bytes: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
        value: '3148d80e257af88094380bdde10c18fb819e6246f8d553cd5bdafaf136dafe86',
        documentWarnings: ['stream-length-recovered 4', 'flate-checksum-mismatch undefined', 'duplicate-key 6', 'dangling-reference 99', 'duplicate-key 8'],
      },
    },
    'spare renderPage': {
      options: { ...paging, maxPinnedObjectStreamBytes: 0 },
      use: retriedCalls.renderPage,
      pinned: {
        reads: 23,
        bytes: 'b0034c2c326b9e1eafb7c53817a0fff1dd91a670cebb212025619f365c0a3df2',
        value: '22183b750d21dca3e8f13f4adb42d0fbe440cd59e755ece4816e8c103e470221',
        documentWarnings: ['stream-length-recovered 4', 'flate-checksum-mismatch undefined', 'duplicate-key 6', 'dangling-reference 99', 'duplicate-key 8'],
      },
    },
    'spare extractText': {
      options: { ...paging, maxPinnedObjectStreamBytes: 0 },
      use: retriedCalls.extractText,
      pinned: {
        reads: 13,
        bytes: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
        value: '3148d80e257af88094380bdde10c18fb819e6246f8d553cd5bdafaf136dafe86',
        documentWarnings: ['stream-length-recovered 4', 'flate-checksum-mismatch undefined', 'duplicate-key 6', 'dangling-reference 99', 'duplicate-key 8'],
      },
    },
    // A first extractText decodes object stream 20 into the spare pool and reports its checksum; the cache of 2,000 bytes then holds none of its members, so the call refused reads the stream from the spare pool.
    'spare renderPage after extractText': {
      options: spareAfterText,
      use: retriedCalls.renderPage,
      prepare: textFirst,
      pinned: {
        reads: 24,
        bytes: 'b0034c2c326b9e1eafb7c53817a0fff1dd91a670cebb212025619f365c0a3df2',
        value: '22183b750d21dca3e8f13f4adb42d0fbe440cd59e755ece4816e8c103e470221',
        documentWarnings: [
          'stream-length-recovered 4',
          'flate-checksum-mismatch undefined',
          'duplicate-key 6',
          'dangling-reference 99',
          'duplicate-key 8',
          'stream-length-recovered 4',
          'duplicate-key 6',
          'duplicate-key 8',
        ],
      },
    },
    'spare extractText after extractText': {
      options: spareAfterText,
      use: retriedCalls.extractText,
      prepare: textFirst,
      pinned: {
        reads: 13,
        bytes: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
        value: '3148d80e257af88094380bdde10c18fb819e6246f8d553cd5bdafaf136dafe86',
        documentWarnings: [
          'stream-length-recovered 4',
          'flate-checksum-mismatch undefined',
          'duplicate-key 6',
          'dangling-reference 99',
          'duplicate-key 8',
          'stream-length-recovered 4',
          'duplicate-key 6',
          'duplicate-key 8',
        ],
      },
    },
  } satisfies Record<
    string,
    { options: LoadOptions; use: (document: LoadedDocument, step: Step) => Retried; prepare?: (document: LoadedDocument) => void; pinned: Pinned }
  >;

  it.for(Object.entries(inStream).map(([name, entry]) => ({ name, prepare: undefined, ...entry })))(
    'gives, with the call its k-th read refused made again, what $name gives on a fresh document whose font lies in an object stream, and leaves the warnings as a fresh document has them',
    async ({ options, use, prepare, pinned }) => {
      expect(await retried(reusableFile('object stream'), options, use, prepare)).toStrictEqual(pinned);
    },
  );

  // The page's TrimBox, object 7, is a member of object stream 20, whose checksum does not match, and names object 8, which holds its last number: its read reports the checksum, and every read of the source after it, the last that of object 8, can still be refused.
  it.each([
    { caches: 'the default caches', options: {}, held: false },
    { caches: 'the default caches in a budget', options: {}, held: true },
    { caches: 'no caches', options: { maxPinnedObjectStreamBytes: 0, parsedObjectCacheBytes: 0 }, held: false },
    { caches: 'no caches in a budget', options: { maxPinnedObjectStreamBytes: 0, parsedObjectCacheBytes: 0 }, held: true },
  ])('reports the damage of an object stream in the call made again after a refused one, with $caches', async ({ options, held }) => {
    const { bytes, text } = buildPdf([
      {
        xref: 'stream',
        trailer: '/Root 1 0 R',
        objects: [
          { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
          { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
          { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 10 20]/Resources<<>>/TrimBox 7 0 R>>' },
          { number: 5, body: streamBody('', ' '.repeat(2 * PAGE)) },
          { number: 8, body: '19' },
          { number: 9, body: streamBody('', ' '.repeat(2 * PAGE)) },
        ],
        objectStreams: [{ number: 20, members: [{ number: 7, body: '[1 2 9 8 0 R]' }], encoding: 'flate' }],
      },
    ]);
    const checksumEnd = text.indexOf('\nendstream', text.indexOf('20 0 obj')) - 1;
    bytes[checksumEnd] = (bytes[checksumEnd] ?? 0) ^ 1;
    const { reads, documentWarnings } = await retried(bytes, { ...paging, ...options }, (document, step) => {
      const read = (): Retried => ({ bytes: new Uint8Array(0), value: step(() => document.page(0).box('TrimBox')) });
      return held ? createBudget([document], { maxProcessedBytes: 1_000_000 }).run(read) : read();
    });
    expect([reads > 1, documentWarnings]).toStrictEqual([true, ['flate-checksum-mismatch undefined']]);
  });

  it('reports again, in the call made again, the warning of an object the document kept before the call and the refused attempt pushed out of the cache of parsed objects', () => {
    // A cache of 40,000 bytes keeps content stream 4 from a get before the render, and the first image, read late in the render, pushes it out.
    const options: LoadOptions = { ...paging, parsedObjectCacheBytes: 40_000 };
    const thrown = new Error('the store is unreachable');
    const counted = failingOnce(reusableFile(), thrown);
    const fresh = loadDocument(counted.source, options);
    fresh.get(pdfReference(4, 0));
    counted.arm(0);
    const expected = renderPage(fresh, 0, SIZE);
    const failing = failingOnce(reusableFile(), thrown);
    const document = loadDocument(failing.source, options);
    document.get(pdfReference(4, 0));
    failing.arm(counted.reads());
    const refusal = (() => {
      try {
        renderPage(document, 0, SIZE);
      } catch (error: unknown) {
        return error;
      }
      return undefined;
    })();
    expect(refusal).toBeInstanceOf(ResourceLimitError);
    expect(refusal).toStrictEqual(expect.objectContaining({ reason: 'source-read-failed', cause: thrown }));
    expect(document.warnings.map(({ code, objectNumber }) => `${code} ${String(objectNumber)}`)).toStrictEqual(['stream-length-recovered 4']);
    expect(renderPage(document, 0, SIZE)).toStrictEqual(expected);
    expect(fresh.warnings.map(({ code, objectNumber }) => `${code} ${String(objectNumber)}`)).toStrictEqual([
      'stream-length-recovered 4',
      'duplicate-key 6',
      'dangling-reference 99',
      'duplicate-key 8',
    ]);
    expect(document.warnings.map(({ code, objectNumber }) => `${code} ${String(objectNumber)}`)).toStrictEqual([
      'stream-length-recovered 4',
      'stream-length-recovered 4',
      'duplicate-key 6',
      'dangling-reference 99',
      'duplicate-key 8',
    ]);
  });
});

// A file whose catalog's Metadata, object 3, is an unfiltered stream of `length` spaces, read from a source that holds only the bytes around that data, with the cross-reference table after it (ISO 32000-1:2008, 7.5.4); `reads` records each read as its offset and length.
const longStreamFile = (length: number, reads: Array<readonly [number, number]> = []) => {
  let objects = '%PDF-1.7\n';
  const offsets: Array<number> = [];
  for (const body of ['<</Type/Catalog/Pages 2 0 R/Metadata 3 0 R>>', '<</Type/Pages/Kids[]/Count 0>>']) {
    offsets.push(objects.length);
    objects += `${String(offsets.length)} 0 obj\n${body}\nendobj\n`;
  }
  offsets.push(objects.length);
  const front = latin1Bytes(`${objects}3 0 obj\n<</Type/Metadata/Subtype/XML/Length ${String(length)}>>\nstream\n`);
  const start = front.length;
  const end = start + length;
  const afterData = '\nendstream\nendobj\n';
  const rows = offsets.map(offset => `${String(offset).padStart(10, '0')} 00000 n \n`).join('');
  const back = latin1Bytes(
    `${afterData}xref\n0 4\n0000000000 65535 f \n${rows}trailer\n<</Size 4/Root 1 0 R>>\nstartxref\n${String(end + afterData.length)}\n%%EOF\n`,
  );
  const source: RandomAccessSource = {
    byteLength: end + back.length,
    read(offset, target) {
      reads.push([offset, target.length]);
      target.fill(0x20);
      if (offset < start) {
        target.set(front.subarray(offset, offset + target.length));
      }
      const from = Math.max(offset, end);
      if (from < offset + target.length) {
        target.set(back.subarray(from - end, offset + target.length - end), from - offset);
      }
      return target.length;
    },
  };
  return { source, start };
};

// A file whose object 4, a dictionary, starts in the first page and ends in the next, `length` bytes from its first byte through the line feed after its endobj, which ends that keyword; damaged, its startxref names no cross-reference table, so a load reconstructs it.
const straddling = (length: number, damaged: boolean) => {
  const built = buildPdf([
    {
      xref: 'classic',
      trailer: '/Root 1 0 R',
      objects: [
        { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
        { number: 2, body: '<</Type/Pages/Kids[]/Count 0>>' },
        // `4 0 obj\n<</Pad (`, `)>>` and `\nendobj\n` take 27 bytes.
        { number: 4, body: `<</Pad (${'x'.repeat(length - 27)})>>` },
      ],
    },
  ]);
  const bytes = latin1Bytes(damaged ? built.text.replace(/startxref\s+\d+/u, 'startxref 7') : built.text);
  return { bytes, start: built.offsets.get(4) ?? 0 };
};

// A damaged file, its startxref naming no cross-reference table, whose object 4 is a stream with Length `declared` and the data `data`, followed by twenty objects of about 1 KB, so that a load reconstructs it and its stream starts in the first page.
const lengthOverData = (declared: number, data: string) => {
  const objects: Array<TestObject> = [
    { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
    { number: 2, body: '<</Type/Pages/Kids[]/Count 0>>' },
    { number: 4, body: `<</Length ${String(declared)}>>\nstream\n${data}\nendstream` },
  ];
  for (let number = 5; number < 25; number++) {
    objects.push({ number, body: `(${'p'.repeat(1000)})` });
  }
  const built = buildPdf([{ xref: 'classic', trailer: '/Root 1 0 R', objects }]);
  return { bytes: latin1Bytes(built.text.replace(/startxref\s+\d+/u, 'startxref 7')), start: built.offsets.get(4) ?? 0 };
};

// A file whose classic cross-reference section runs from the keyword xref at `start` through the `>>` of its trailer dictionary, `length` bytes across three pages.
const longSection = () => {
  const objects: Array<TestObject> = [
    { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
    { number: 2, body: '<</Type/Pages/Kids[]/Count 0>>' },
  ];
  for (let number = 3; number <= 601; number++) {
    objects.push({ number, body: 'null' });
  }
  const { text } = buildPdf([{ xref: 'classic', trailer: '/Root 1 0 R', objects }]);
  const start = Number(/startxref\s+(\d+)/u.exec(text)?.[1]);
  return { bytes: latin1Bytes(text), start, length: text.indexOf('>>', text.indexOf('trailer', start)) + 2 - start };
};

// Objects 1 to 601 of a document, which `longSection` gives.
const firstObjects = (document: LoadedDocument) => Array.from({ length: 601 }, (_, index) => document.get(pdfReference(index + 1, 0)));

// The processed bytes a load and a read of object 4 charge.
const loadAndReadCharge = (load: (maxProcessedBytes: number) => LoadedDocument): number =>
  loadCharge(maxProcessedBytes => {
    const document = load(maxProcessedBytes);
    document.get(pdfReference(4, 0));
    return document;
  });

describe('a read of the source too long to hold', () => {
  // 2^50 bytes, past the length of any ArrayBuffer an engine allocates, so the array for a read of all of it cannot be created (ECMA-262 16th edition (ES2025), 6.2.9.1).
  const HUGE = 2 ** 50;
  const room: LoadOptions = { sourcePageBytes: PAGE, maxProcessedBytes: 2 ** 52, maxDecodedBytes: 2 ** 52, maxImageBytes: 2 ** 52 };

  it('throws ResourceLimitError source-read-allocation-failed with what was asked for, before asking the source', () => {
    const reads: Array<readonly [number, number]> = [];
    const { source, start } = longStreamFile(HUGE, reads);
    const document = loadDocument(source, room);
    let refusal: unknown;
    try {
      document.decodeStream(pdfReference(3, 0));
    } catch (error: unknown) {
      refusal = error;
    }
    expect(refusal).toBeInstanceOf(ResourceLimitError);
    expect(refusal).toMatchObject({ reason: 'source-read-allocation-failed', offset: start, length: HUGE });
    expect(refusal instanceof ResourceLimitError ? refusal.cause : undefined).toBeInstanceOf(RangeError);
    expect(reads.filter(([, length]) => length > PAGE)).toStrictEqual([]);
  });

  it.each<readonly [string, number | undefined]>([
    ['source-read-allocation-failed', undefined],
    ['max-read-bytes', 2 ** 20],
  ])('passes the refusal %s through readMetadata, which would report a stream it cannot decode', (reason, maxReadBytes) => {
    const { source } = longStreamFile(HUGE);
    const document = loadDocument(maxReadBytes === undefined ? source : { ...source, maxReadBytes }, room);
    // The catalog scope reads the document packet and scans no bytes of the file.
    const read = () => readMetadata(document, { scope: 'catalog' });
    expect(read).toThrow(ResourceLimitError);
    expect(read).toThrow(expect.objectContaining({ reason }));
  });

  it("refuses a read longer than the source's maxReadBytes with ResourceLimitError max-read-bytes, before allocating its array", () => {
    const reads: Array<readonly [number, number]> = [];
    const { source, start } = longStreamFile(HUGE, reads);
    const document = loadDocument({ ...source, maxReadBytes: 2 ** 20 }, room);
    const decode = () => document.decodeStream(pdfReference(3, 0));
    expect(decode).toThrow(ResourceLimitError);
    expect(decode).toThrow(expect.objectContaining({ reason: 'max-read-bytes', offset: start, length: HUGE }));
    expect(reads.filter(([, length]) => length > PAGE)).toStrictEqual([]);
  });

  // The limit at the limit and one past it: decodeStream reads the data, 10,000 bytes across three pages, whole.
  const decodeLong = (maxReadBytes: number, reads: Array<readonly [number, number]>): Uint8Array =>
    loadDocument({ ...longStreamFile(10_000, reads).source, maxReadBytes }, { sourcePageBytes: PAGE }).decodeStream(pdfReference(3, 0)).data;

  it('reads the data of a stream whole when it is as long as maxReadBytes', () => {
    const reads: Array<readonly [number, number]> = [];
    expect(decodeLong(10_000, reads)).toStrictEqual(new Uint8Array(10_000).fill(0x20));
    expect(reads).toContainEqual([longStreamFile(10_000).start, 10_000]);
  });

  it('refuses the data of a stream read whole when it is one byte longer than maxReadBytes', () => {
    const reads: Array<readonly [number, number]> = [];
    const decode = () => decodeLong(9999, reads);
    expect(decode).toThrow(ResourceLimitError);
    expect(decode).toThrow(expect.objectContaining({ reason: 'max-read-bytes', offset: longStreamFile(10_000).start, length: 10_000 }));
    expect(reads.filter(([, length]) => length > 9999)).toStrictEqual([]);
  });

  // A parse that runs out of the page it starts in lexes on through the source a page at a time (ISO 32000-1:2008, 7.2: tokens end at white space and delimiters, not at a page), so an object as long as a page and one a byte longer, across a page boundary, are read in reads of at most a page and charged as the same file in one array, each byte once, whatever maxReadBytes says.
  it.for([
    { length: PAGE, damaged: false },
    { length: PAGE, damaged: true },
    { length: PAGE + 1, damaged: false },
    { length: PAGE + 1, damaged: true },
  ])(
    'reads an object of $length bytes across a page boundary, damaged: $damaged, in reads of at most a page and charged as in one array',
    ({ length, damaged }) => {
      const { bytes, start } = straddling(length, damaged);
      expect([start > 0, start < PAGE / 2, start + length > PAGE]).toStrictEqual([true, true, true]);
      const reads: Array<readonly [number, number]> = [];
      const object = loadDocument({ ...sourceOf(bytes, reads), maxReadBytes: PAGE }, { sourcePageBytes: PAGE }).get(pdfReference(4, 0));
      expect(object).toStrictEqual(loadDocument(bytes).get(pdfReference(4, 0)));
      expect(reads.filter(([, read]) => read > PAGE)).toStrictEqual([]);
      const whole = loadAndReadCharge(maxProcessedBytes => loadDocument(bytes, { maxProcessedBytes }));
      expect([
        loadAndReadCharge(maxProcessedBytes => loadDocument(sourceOf(bytes), { maxProcessedBytes, sourcePageBytes: PAGE })),
        loadAndReadCharge(maxProcessedBytes => loadDocument(segmentsOf(bytes, PAGE), { maxProcessedBytes })),
      ]).toStrictEqual([whole, whole]);
    },
  );

  // A reconstruction reads the declared end of the data through the source, so a Length that points past maxReadBytes makes it search for endstream rather than ask for a window that long (ISO 32000-1:2008, 7.3.8.2, Table 5, Length).
  it('reconstructs a short stream whose Length points past maxReadBytes as without the bound', () => {
    const { bytes, start } = lengthOverData(5000, 'hello');
    expect(start + 5000).toBeGreaterThan(PAGE);
    const reads: Array<readonly [number, number]> = [];
    const document = loadDocument({ ...sourceOf(bytes, reads), maxReadBytes: PAGE }, { sourcePageBytes: PAGE });
    expect(document.get(pdfReference(4, 0))).toStrictEqual(loadDocument(sourceOf(bytes), { sourcePageBytes: PAGE }).get(pdfReference(4, 0)));
    expect(latin1Text(document.decodeStream(pdfReference(4, 0)).data)).toBe('hello');
    expect(reads.filter(([, length]) => length > PAGE)).toStrictEqual([]);
  });

  // A reconstruction searches for the endstream of a stream whose Length does not hold through the source, so its data never has to fit in one read.
  it('reconstructs a stream whose Length is short but whose endstream lies past maxReadBytes as without the bound', () => {
    const { bytes } = lengthOverData(5, 'x'.repeat(PAGE));
    const reads: Array<readonly [number, number]> = [];
    const document = loadDocument({ ...sourceOf(bytes, reads), maxReadBytes: PAGE }, { sourcePageBytes: PAGE });
    expect(document.get(pdfReference(4, 0))).toStrictEqual(loadDocument(sourceOf(bytes), { sourcePageBytes: PAGE }).get(pdfReference(4, 0)));
    expect(latin1Text(document.decodeStream(pdfReference(4, 0)).data)).toBe('x'.repeat(PAGE));
    expect(reads.filter(([, length]) => length > PAGE)).toStrictEqual([]);
  });

  it('loads a file whose classic cross-reference section runs across three pages in reads of at most a page, whatever maxReadBytes says', () => {
    const { bytes, length } = longSection();
    expect(length).toBeGreaterThan(2 * PAGE);
    const reads: Array<readonly [number, number]> = [];
    const paged = loadDocument({ ...sourceOf(bytes, reads), maxReadBytes: PAGE }, { sourcePageBytes: PAGE });
    expect(reads.filter(([, read]) => read > PAGE)).toStrictEqual([]);
    const whole = loadDocument(bytes);
    expect([paged.pageCount, firstObjects(paged)]).toStrictEqual([whole.pageCount, firstObjects(whole)]);
  });

  // A save reads the original trailer and the original value of an object it writes again from the source (ISO 32000-1:2008, 7.5.6), a page at a time, so syntax a load read past maxReadBytes saves too.
  const originalSyntaxSaves = {
    incrementally: { mode: 'incremental' },
    'as a full rewrite': { mode: 'full' },
    'with generated object streams': GENERATE,
  } as const satisfies Record<string, SaveOptions>;
  it.for(
    [
      {
        // A classic trailer longer than a page, saved after setting a small object.
        shape: 'a trailer longer than a page',
        pad: PAGE + 1000,
        length: 30,
        edit: (document: LoadedDocument) => {
          document.set(pdfReference(4, 0), { kind: 'null' });
        },
        // A full rewrite writes the trailer from its parsed entries, not from its original syntax.
        saves: ['incrementally'] as const,
      },
      {
        // An object whose value of a page and one byte crosses a page boundary, set to the value it holds.
        shape: 'an object set across a page boundary',
        pad: 1,
        length: PAGE + 17,
        edit: (document: LoadedDocument) => {
          document.set(pdfReference(4, 0), document.get(pdfReference(4, 0)));
        },
        saves: ['incrementally', 'as a full rewrite', 'with generated object streams'] as const,
      },
      {
        // The same object left as it is while another object is set.
        shape: 'an object kept across a page boundary',
        pad: 1,
        length: PAGE + 17,
        edit: (document: LoadedDocument) => {
          document.set(pdfReference(2, 0), document.get(pdfReference(2, 0)));
        },
        // Only packing it into an object stream writes its original syntax again rather than leaving it in the source.
        saves: ['with generated object streams'] as const,
      },
    ].flatMap(({ saves, ...shape }) => saves.map(save => ({ ...shape, save }))),
  )('saves $shape $save in reads of at most a page, writing what the same file in one array writes', ({ pad, length, edit, save }) => {
    const options = originalSyntaxSaves[save];
    const { bytes } = buildPdf([
      {
        xref: 'classic',
        trailer: `/Root 1 0 R/Pad (${'t'.repeat(pad)})`,
        objects: [
          { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
          { number: 2, body: '<</Type/Pages/Kids[]/Count 0>>' },
          // `4 0 obj\n<</Pad (`, `)>>` and `\nendobj\n` take 27 bytes, of which the value holds 11.
          { number: 4, body: `<</Pad (${'x'.repeat(length - 27)})>>` },
        ],
      },
    ]);
    const reads: Array<readonly [number, number]> = [];
    const paged = loadDocument({ ...sourceOf(bytes, reads), maxReadBytes: PAGE }, { sourcePageBytes: PAGE });
    const saved = written(paged, edit, options);
    expect(saved).toStrictEqual(written(loadDocument(bytes), edit, options));
    expect(reads.filter(([, read]) => read > PAGE)).toStrictEqual([]);
    const reloaded = loadDocument(saved.bytes);
    expect([reloaded.get(pdfReference(4, 0)), reloaded.structure.trailer.get(pdfName('Pad').bytes)]).toStrictEqual([
      paged.get(pdfReference(4, 0)),
      { kind: 'string', bytes: latin1Bytes('t'.repeat(pad)), encoding: 'literal' },
    ]);
  });

  it("keeps a RangeError the source's read throws as source-read-failed, its cause", () => {
    const { source, start } = longStreamFile(10_000);
    const thrown = new RangeError('the store refuses the range');
    // The source throws for the one read longer than a page, of the stream's data.
    const failing: RandomAccessSource = {
      byteLength: source.byteLength,
      read(offset, target) {
        if (target.length > PAGE) {
          throw thrown;
        }
        return source.read(offset, target);
      },
    };
    const decode = () => loadDocument(failing, { sourcePageBytes: PAGE }).decodeStream(pdfReference(3, 0));
    expect(decode).toThrow(ResourceLimitError);
    expect(decode).toThrow(expect.objectContaining({ reason: 'source-read-failed', offset: start, length: 10_000, cause: thrown }));
  });
});

describe('the bytes an operation asks the source for', () => {
  // A page that selects eight ExtGStates, objects 5 to 12, each about a page of the source long, that no parsed-object cache keeps and that a cache of two pages drops before they are read again.
  const states = Array.from({ length: 8 }, (_, index) => 5 + index);
  const bytes = buildPdf([
    {
      xref: 'classic',
      objects: [
        { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
        { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
        {
          number: 3,
          body: `<</Type/Page/Parent 2 0 R/MediaBox[0 0 10 20]/Contents 4 0 R/Resources<</ExtGState<<${states.map(number => `/G${String(number)} ${String(number)} 0 R`).join('')}>>>>>>`,
        },
        { number: 4, body: streamBody('', `${states.map(number => `/G${String(number)} gs`).join(' ')} 0 0 5 5 re f`) },
        ...states.map(number => ({ number, body: `<</Type/ExtGState/CA 1/Pad(${'x'.repeat(PAGE - 48)})>>` })),
      ],
      trailer: '/Root 1 0 R',
    },
  ]).bytes;
  const paging: LoadOptions = { sourcePageBytes: PAGE, sourceCacheBytes: 2 * PAGE, parsedObjectCacheBytes: 0 };
  // Every state read in turn three times, each read parsing its object again from a page the cache dropped.
  const roundRobin = (document: LoadedDocument): void => {
    for (let pass = 0; pass < 3; pass++) {
      for (const number of states) {
        document.get(pdfReference(number, 0));
      }
    }
  };
  // A document loaded from a source that records its reads, the load's reads cleared.
  const loaded = (options: LoadOptions = {}) => {
    const reads: Array<readonly [number, number]> = [];
    const document = loadDocument(sourceOf(bytes, reads), { ...paging, ...options });
    reads.length = 0;
    return { document, reads };
  };

  // Two documents loaded from sources of the same file that record their reads in one list, the loads' reads cleared.
  const pair = () => {
    const reads: Array<readonly [number, number]> = [];
    const [a, b] = [loadDocument(sourceOf(bytes, reads), paging), loadDocument(sourceOf(bytes, reads), paging)];
    reads.length = 0;
    return { a, b, reads };
  };

  it('charges a budget every byte its entry asks the source for, pages the cache dropped and read again included, and the processed bytes the segment array charges', () => {
    const { document, reads } = loaded();
    const budget = createBudget([document]);
    budget.run(() => {
      roundRobin(document);
    });
    // Each of the 24 reads of a state parses its object again from the source, which the cache of two pages no longer holds.
    expect([reads.length, total(reads)]).toStrictEqual([47, 182_399]);
    expect(budget.sourceReadBytes).toStrictEqual({ limit: Number.POSITIVE_INFINITY, spent: 182_399, remaining: Number.POSITIVE_INFINITY });
    const segmented = loadDocument(segmentsOf(bytes, PAGE), { parsedObjectCacheBytes: 0 });
    const held = createBudget([segmented]);
    held.run(() => {
      roundRobin(segmented);
    });
    expect([budget.processedBytes.spent, held.sourceReadBytes.spent]).toStrictEqual([held.processedBytes.spent, 0]);
  });

  it("refuses the read past a budget's maxSourceReadBytes before asking the source for it, and runs an entry that reads exactly that", () => {
    const fits = loaded();
    const budget = createBudget([fits.document], { maxSourceReadBytes: 182_399 });
    budget.run(() => {
      roundRobin(fits.document);
    });
    expect(budget.sourceReadBytes).toStrictEqual({ limit: 182_399, spent: 182_399, remaining: 0 });
    const refused = loaded();
    const tight = createBudget([refused.document], { maxSourceReadBytes: 182_398 });
    const run = (): void => {
      tight.run(() => {
        roundRobin(refused.document);
      });
    };
    expect(run).toThrow(ResourceLimitError);
    expect(refused.reads).toStrictEqual(fits.reads.slice(0, -1));
    expect(run).toThrow(expect.objectContaining({ reason: 'max-source-read-bytes' }));
  });

  it("bounds each call, loading included, by the document's maxSourceReadBytes, and gives each call the whole allowance", () => {
    const loadReads: Array<readonly [number, number]> = [];
    loadDocument(sourceOf(bytes, loadReads), paging);
    const { document, reads } = loaded();
    renderPage(document, 0, SIZE);
    const renderBytes = total(reads);
    // The render reads the content and the eight states, more than the load reads.
    expect([total(loadReads), renderBytes]).toStrictEqual([43_456, 62_236]);
    const load = (maxSourceReadBytes: number) => (): LoadedDocument => loadDocument(sourceOf(bytes), { ...paging, maxSourceReadBytes });
    expect(load(43_455)).toThrow(ResourceLimitError);
    expect(load(43_455)).toThrow(expect.objectContaining({ reason: 'max-source-read-bytes' }));
    expect(load(43_456)().pageCount).toBe(1);
    const bounded = load(renderBytes)();
    // Each render reads its pages again, which the cache dropped, under an allowance of its own.
    expect(renderPage(bounded, 0, SIZE).rgba).toStrictEqual(renderPage(document, 0, SIZE).rgba);
    expect(renderPage(bounded, 0, SIZE).rgba).toStrictEqual(renderPage(document, 0, SIZE).rgba);
    const tight = load(renderBytes - 1)();
    expect(() => renderPage(tight, 0, SIZE)).toThrow(ResourceLimitError);
    expect(() => renderPage(tight, 0, SIZE)).toThrow(expect.objectContaining({ reason: 'max-source-read-bytes' }));
  });

  it("shares a budget's allowance across its entries, capped at the documents' own, and runs a later entry that reads nothing", () => {
    const own = loaded({ maxSourceReadBytes: 62_236 });
    expect(createBudget([own.document], { maxSourceReadBytes: 1_000_000 }).sourceReadBytes.limit).toBe(62_236);
    const { document } = loaded();
    const budget = createBudget([document], { maxSourceReadBytes: 2 * 62_236 - 1 });
    budget.run(() => renderPage(document, 0, SIZE));
    expect(budget.sourceReadBytes.spent).toBe(62_236);
    const again = (): void => {
      budget.run(() => renderPage(document, 0, SIZE));
    };
    expect(again).toThrow(ResourceLimitError);
    expect(again).toThrow(expect.objectContaining({ reason: 'max-source-read-bytes' }));
    expect(budget.run(() => document.pageCount)).toBe(1);
  });

  it('charges an entry made inside an entry of another budget against both allowances', () => {
    const fits = loaded();
    roundRobin(fits.document);
    expect(total(fits.reads)).toBe(182_399);
    const { document, reads } = loaded();
    const outer = createBudget([document], { maxSourceReadBytes: 182_398 });
    const inner = createBudget([document]);
    const run = (): void => {
      outer.run(() => {
        inner.run(() => {
          roundRobin(document);
        });
      });
    };
    expect(run).toThrow(ResourceLimitError);
    expect(reads).toStrictEqual(fits.reads.slice(0, -1));
    expect(run).toThrow(expect.objectContaining({ reason: 'max-source-read-bytes' }));
  });

  it('charges compareDocuments on a listed and an unlisted document to the budget, both sources read included', () => {
    const measured = pair();
    const budget = createBudget([measured.a]);
    budget.run(() => compareDocuments(measured.a, measured.b));
    expect(budget.sourceReadBytes.spent).toBe(total(measured.reads));
    const tight = pair();
    const thrown = refusedBy(() => createBudget([tight.a], { maxSourceReadBytes: total(measured.reads) - 1 }).run(() => compareDocuments(tight.a, tight.b)));
    expect(thrown).toBeInstanceOf(ResourceLimitError);
    expect(thrown).toMatchObject({ reason: 'max-source-read-bytes' });
    expect(tight.reads).toStrictEqual(measured.reads.slice(0, -1));
  });

  // Each document's own allowance on either side, so that taking one side's, or the larger, refuses nothing.
  it.each(['a', 'b'] as const)(
    "bounds compareDocuments outside a budget by the smaller of the documents' maxSourceReadBytes, the smaller on %s",
    smallerSide => {
      const measured = pair();
      const comparison = compareDocuments(measured.a, measured.b);
      const spent = total(measured.reads);
      // The comparison reads more than a load, so neither load is refused at these allowances.
      expect(spent).toBeGreaterThan(43_456);
      // Two documents whose allowances are `smaller` on one side and twice what the comparison reads on the other, the loads' reads cleared.
      const bounded = (smaller: number) => {
        const reads: Array<readonly [number, number]> = [];
        const allowance = (side: 'a' | 'b'): LoadOptions => ({ ...paging, maxSourceReadBytes: side === smallerSide ? smaller : 2 * spent });
        const [a, b] = [loadDocument(sourceOf(bytes, reads), allowance('a')), loadDocument(sourceOf(bytes, reads), allowance('b'))];
        reads.length = 0;
        return { compare: () => compareDocuments(a, b), reads };
      };
      expect(bounded(spent).compare()).toStrictEqual(comparison);
      const tight = bounded(spent - 1);
      const thrown = refusedBy(tight.compare);
      expect(thrown).toBeInstanceOf(ResourceLimitError);
      expect(thrown).toMatchObject({ reason: 'max-source-read-bytes' });
      expect(tight.reads).toStrictEqual(measured.reads.slice(0, -1));
    },
  );

  it("charges the rows of an image a generator reads inside a budget's entry to the budget", () => {
    // 30,000 bytes of raw rows, each byte of which the generator asks the source for once.
    const image = filePdf([10], imageBody('raw', 300, 300, 3));
    const imagePaging: LoadOptions = { sourcePageBytes: PAGE, sourceCacheBytes: 2 * PAGE };
    // A generator of the image's rows on a document freshly loaded, with the reads that loading and making it made cleared.
    const open = (reads: Array<readonly [number, number]> = []) => {
      const document = loadDocument(sourceOf(image, reads), imagePaging);
      const rows = document.imageRows(pdfReference(5, 0));
      reads.length = 0;
      return { document, rows, reads };
    };
    const measured = open();
    expect(Array.from(measured.rows)).toHaveLength(300);
    const spent = total(measured.reads);
    expect(spent).toBe(30_000);
    const fits = open();
    const budget = createBudget([fits.document], { maxSourceReadBytes: spent });
    expect(budget.run(() => Array.from(fits.rows).length)).toBe(300);
    expect(budget.sourceReadBytes.spent).toBe(spent);
    const tight = open();
    const thrown = refusedBy(() => createBudget([tight.document], { maxSourceReadBytes: spent - 1 }).run(() => Array.from(tight.rows).length));
    expect(thrown).toBeInstanceOf(ResourceLimitError);
    expect(thrown).toMatchObject({ reason: 'max-source-read-bytes' });
    expect(tight.reads).toStrictEqual(measured.reads.slice(0, -1));
  });

  it('passes a read past the allowance during a walk through the reading of how objects are written, which would take them for irregular', () => {
    // Three ExtGState objects on pages 0, 2 and 4 of the source, which the walk reads again once the visit has run, past the cache of two pages.
    const pad = streamBody('', 'x'.repeat(10_000));
    const pdf = buildPdf([
      {
        xref: 'classic',
        trailer: '/Root 1 0 R',
        objects: [
          { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
          { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
          { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 10 10]/Contents 4 0 R/Resources<</ExtGState<</A 6 0 R/B 7 0 R/C 8 0 R>>>>>>' },
          { number: 6, body: '<</CA 1>>' },
          { number: 9, body: pad },
          { number: 7, body: '<</CA 1>>' },
          { number: 10, body: pad },
          { number: 8, body: '<</CA 1>>' },
          { number: 4, body: streamBody('', '/A gs /B gs /C gs 0 0 1 rg 0 0 5 5 re f') },
        ],
      },
    ]).bytes;
    const walkPaging: LoadOptions = { sourcePageBytes: PAGE, sourceCacheBytes: 2 * PAGE };
    // The bytes a walk asks the source for before its visit first runs.
    const reads: Array<readonly [number, number]> = [];
    const measured = loadDocument(sourceOf(pdf, reads), walkPaging);
    reads.length = 0;
    let before: number | undefined;
    walkPaints(measured, 0, () => {
      before ??= total(reads);
      return undefined;
    });
    expect([before, total(reads)]).toStrictEqual([16_733, 29_021]);
    const document = loadDocument(sourceOf(pdf), walkPaging);
    let thrown: unknown;
    try {
      createBudget([document], { maxSourceReadBytes: before ?? 0 }).run(() => walkPaints(document, 0, () => undefined));
    } catch (error: unknown) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(ResourceLimitError);
    expect(thrown).toMatchObject({ reason: 'max-source-read-bytes' });
    // Read again under an allowance that holds every read, every object is regular: none was kept as irregular from the refused reads.
    expect(
      createBudget([document])
        .run(() => walkPaints(document, 0, () => undefined))
        .warnings.filter(warning => warning.code === 'renderers-differ'),
    ).toStrictEqual([]);
  });
});

describe('decoding a filtered stream from the source', () => {
  const STREAM = pdfReference(4, 0);
  // The data of object 4 runs across six pages, its last page holding only spaces and endstream.
  const LENGTH = 6 * PAGE;

  // A file of one page whose content stream, object 4, holds LENGTH bytes through `filter`: `encode(first)` and then spaces, where `first` is the length of the data's first span, from its start to the end of its page.
  const filteredFile = (filter: string, encode: (first: number) => Uint8Array) => {
    const build = (data: Uint8Array) =>
      buildPdf([
        {
          xref: 'classic',
          trailer: '/Root 1 0 R',
          objects: [
            { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
            { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
            { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 10 20]/Contents 4 0 R/Resources<<>>>>' },
            { number: 4, body: streamBody(`/Filter/${filter}`, latin1Text(data)) },
          ],
        },
      ]);
    const [start] = streamDataOf(build(new Uint8Array(LENGTH)), 4);
    const data = new Uint8Array(LENGTH).fill(0x20);
    data.set(encode(PAGE - (start % PAGE)));
    // Each span of the data as a read of the source asks for it, the first from the data's start to the end of its page and each other a page or what is left of the data.
    const spans = Array.from({ length: 7 }, (_, index) => {
      const offset = index === 0 ? start : (Math.floor(start / PAGE) + index) * PAGE;
      return [offset, Math.min(PAGE * (Math.floor(offset / PAGE) + 1), start + LENGTH) - offset];
    });
    return { bytes: build(data).bytes, start, spans };
  };

  // The decoded data of object 4, and the reads of the source a decode makes after a read of the object without its data has parsed it.
  const decodeFrom = (bytes: Uint8Array) => {
    const reads: Array<readonly [number, number]> = [];
    const document = loadDocument(sourceOf(bytes, reads), { sourcePageBytes: PAGE });
    document.read(STREAM, { streamData: 'omit' });
    reads.length = 0;
    return { data: document.decodeStream(STREAM).data, reads };
  };

  // Each filter with data of `length` bytes of noise encoded through it. ASCIIHexDecode, ASCII85Decode and LZWDecode read their data a span at a time, and FlateDecode and RunLengthDecode through a cursor that reads the span after the one it reads.
  const encodings: ReadonlyArray<readonly [string, (payload: Uint8Array) => Uint8Array, number]> = [
    ['ASCIIHexDecode', payload => latin1Bytes(`${hex(payload)}>`), 2],
    ['ASCII85Decode', encodeAscii85, 2],
    ['LZWDecode', lzwLiterals, 2],
    ['FlateDecode', deflateZlib, 3],
    ['RunLengthDecode', literalRuns, 3],
  ];

  it.each(encodings)(
    'decodes %s data from the source a page at a time, reading no page after the one where its data ends but the one a cursor reads ahead',
    (filter, encode, read) => {
      let payload = new Uint8Array();
      const { bytes, spans } = filteredFile(filter, first => {
        // The encoded data ends about half a page into its second span, whatever the encoding's overhead.
        for (let length = 64; ; length += 64) {
          payload = noise(length, 7);
          const encoded = encode(payload);
          if (encoded.length > first + PAGE / 2) {
            return encoded;
          }
        }
      });
      expect(decodeFrom(bytes)).toStrictEqual({ data: payload, reads: spans.slice(0, read) });
      expect(loadDocument(segmentsOf(bytes, PAGE)).decodeStream(STREAM).data).toStrictEqual(payload);
    },
  );

  // The limit at the limit and one past it: an end of data in the last byte of a span and in the first byte of the next.
  it.each<readonly [string, number, number]>([
    ['the last byte of the second span', -1, 2],
    ['the first byte of the third span', 0, 3],
  ])('reads ASCIIHexDecode data whose end-of-data marker is %s through the span that holds it', (_name, shift, read) => {
    const payload = noise(32, 9);
    const { bytes, spans } = filteredFile('ASCIIHexDecode', first => latin1Bytes(`${' '.repeat(first + PAGE + shift - 64)}${hex(payload)}>`));
    expect(decodeFrom(bytes)).toStrictEqual({ data: payload, reads: spans.slice(0, read) });
  });

  it.each<readonly [string, number, number]>([
    ['the last byte of the second span', -1, 3],
    ['the first byte of the third span', 0, 4],
  ])('reads RunLengthDecode data whose end-of-data byte is %s through the span after the one that holds it', (_name, shift, read) => {
    let payload = new Uint8Array();
    const { bytes, spans } = filteredFile('RunLengthDecode', first => {
      // Runs of 2 bytes, each repeating one byte twice, after a literal run of 1 or 2 bytes, so that the EOD byte lands where asked.
      const length = first + PAGE + shift;
      const lead = length % 2 === 0 ? [0, 0x41] : [1, 0x41, 0x42];
      const runs = Array.from({ length: (length - lead.length) / 2 }, (_, index) => [255, index % 256]).flat();
      payload = Uint8Array.from([...lead.slice(1), ...runs.flatMap((value, index) => (index % 2 === 1 ? [value, value] : []))]);
      return Uint8Array.from([...lead, ...runs, 128]);
    });
    expect(decodeFrom(bytes)).toStrictEqual({ data: payload, reads: spans.slice(0, read) });
  });

  it('reads none of the pages after the one where the output passes maxDecodedBytes', () => {
    const { bytes, spans } = filteredFile('ASCIIHexDecode', () => latin1Bytes(`${hex(noise(2 * PAGE, 11))}>`));
    const reads: Array<readonly [number, number]> = [];
    const document = loadDocument(sourceOf(bytes, reads), { sourcePageBytes: PAGE });
    document.read(STREAM, { streamData: 'omit' });
    reads.length = 0;
    // The first span of two hexadecimal digits a byte decodes to fewer than PAGE / 2 bytes, so a limit of PAGE / 2 is passed in the second.
    const decode = () => document.decodeStream(STREAM, { maxDecodedBytes: PAGE / 2 });
    expect(decode).toThrow(ResourceLimitError);
    expect(decode).toThrow(expect.objectContaining({ reason: 'max-decoded-bytes' }));
    expect(reads).toStrictEqual([...spans.slice(0, 2), ...spans.slice(0, 2)]);
  });

  it.each(encodings)('refuses %s output past the room a read of the source left, when the read charges the same budget', (filter, encode) => {
    const { bytes, spans } = filteredFile(filter, () => encode(noise(2 * PAGE, 13)));
    const spent = (document: LoadedDocument) => {
      const budget = createBudget([document]);
      budget.run(() => document.decodeStream(STREAM));
      return budget.processedBytes.spent;
    };
    const paged = loadDocument(sourceOf(bytes), { sourcePageBytes: PAGE });
    paged.read(STREAM, { streamData: 'omit' });
    // The limit leaves the decode from the source half a page less than it charges once a decode of the same file in memory has charged the budget, which the source's read of the second span of the data makes.
    const limit = spent(paged) + spent(loadDocument(bytes)) - PAGE / 2;
    const other = loadDocument(bytes);
    let armed = false;
    const document = loadDocument(
      sourceOf(bytes, [], offset => {
        if (armed && offset === spans[1]?.[0]) {
          armed = false;
          other.decodeStream(STREAM);
        }
        return undefined;
      }),
      { sourcePageBytes: PAGE },
    );
    document.read(STREAM, { streamData: 'omit' });
    const budget = createBudget([document, other], { maxProcessedBytes: limit });
    armed = true;
    const refusal = refusedBy(() => budget.run(() => document.decodeStream(STREAM)));
    expect(refusal).toBeInstanceOf(ResourceLimitError);
    expect({ reason: refusal?.reason, armed, spent: budget.processedBytes.spent }).toStrictEqual({
      reason: 'max-processed-bytes',
      armed: false,
      spent: limit + 1,
    });
  });

  it('renders a page whose content stream ends early as the segment array does, reading only the span of its data that holds its end', () => {
    const operations = '0 0 1 rg 0 0 5 5 re f 1 0 0 rg 5 15 5 5 re f';
    const { bytes, start, spans } = filteredFile('ASCIIHexDecode', () => latin1Bytes(`${hex(latin1Bytes(operations))}>`));
    const reads: Array<readonly [number, number]> = [];
    const paged = loadDocument(sourceOf(bytes, reads), { sourcePageBytes: PAGE });
    paged.read(STREAM, { streamData: 'omit' });
    reads.length = 0;
    const pixels = Array.from(renderPage(paged, 0, SIZE).rgba);
    expect(pixels).toStrictEqual(Array.from(renderPage(loadDocument(segmentsOf(bytes, PAGE)), 0, SIZE).rgba));
    // The encoded content ends in the first span, and none of the pages of spaces after it is read.
    expect(reads.filter(([offset]) => offset >= start && offset < start + LENGTH)).toStrictEqual(spans.slice(0, 1));
  });
});

// A file of one page whose Contents are the unfiltered streams from object 4 on, one for each of `contents`, and whose resources name object 9, a form holding `form`, as /Fm.
const contentFile = (contents: ReadonlyArray<string>, form = '') => {
  const numbers = contents.map((_, index) => 4 + index);
  const built = buildPdf([
    {
      xref: 'classic',
      trailer: '/Root 1 0 R',
      objects: [
        { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
        { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
        {
          number: 3,
          body: `<</Type/Page/Parent 2 0 R/MediaBox[0 0 10 20]/Contents[${numbers.map(number => `${String(number)} 0 R`).join(' ')}]/Resources<</XObject<</Fm 9 0 R>>>>>>`,
        },
        ...contents.map((data, index) => ({ number: 4 + index, body: streamBody('', data) })),
        { number: 9, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 10 20]', form) },
      ],
    },
  ]);
  // Each span of the data of stream `number` as a read of the source asks for it, the first from the data's start to the end of its page and each other a page or what is left of the data.
  const spansOf = (number: number): Array<readonly [number, number]> => {
    const [start, length] = streamDataOf(built, number);
    const spans: Array<readonly [number, number]> = [];
    for (let offset = start; offset < start + length; offset = (Math.floor(offset / PAGE) + 1) * PAGE) {
      spans.push([offset, Math.min((Math.floor(offset / PAGE) + 1) * PAGE, start + length) - offset]);
    }
    return spans;
  };
  return { bytes: built.bytes, spansOf };
};

// A document loaded from a source over `bytes` that records its reads in `reads`, its streams' dictionaries already parsed, and the reads cleared.
const pagedFrom = (bytes: Uint8Array, reads: Array<readonly [number, number]>, options: LoadOptions = {}): LoadedDocument => {
  const document = loadDocument(sourceOf(bytes, reads), { sourcePageBytes: PAGE, ...options });
  for (const number of [4, 5, 9]) {
    document.read(pdfReference(number, 0), { streamData: 'omit' });
  }
  reads.length = 0;
  return document;
};

// The reads that fall in the data whose spans are `spans`.
const readsIn = (reads: ReadonlyArray<readonly [number, number]>, spans: ReadonlyArray<readonly [number, number]>) => {
  const start = spans[0]?.[0] ?? 0;
  const end = start + total(spans);
  return reads.filter(([offset]) => offset >= start && offset < end);
};

// The pixels and warnings of the first page of `document` rendered.
const rendered = (document: LoadedDocument) => {
  const { rgba, warnings } = renderPage(document, 0, SIZE);
  return { rgba: Array.from(rgba), warnings };
};

describe('lexing an unfiltered content stream from the source', () => {
  // Content of about four pages: in each page's worth a rectangle of its own colour and place, then `q Q` pairs to fill it, so that tokens run across the source's pages.
  const FOUR_PAGES = Array.from({ length: 4 }, (_, index) => {
    const head = `${String(index / 3)} 0 ${String(1 - index / 3)} rg ${String(2 * index)} 0 2 20 re f\n`;
    return head + 'q Q '.repeat(Math.floor((PAGE - head.length) / 4));
  }).join('');

  it('renders a content stream of four pages as the segment array does', () => {
    const { bytes, spansOf } = contentFile([FOUR_PAGES]);
    expect(spansOf(4)).toHaveLength(5);
    const paged = rendered(pagedFrom(bytes, []));
    expect(paged).toStrictEqual(rendered(loadDocument(segmentsOf(bytes, PAGE))));
    expect(paged.warnings).toStrictEqual([]);
  });

  it.each<readonly [string, ReadonlyArray<string>, string, number]>([
    ['a content stream', [FOUR_PAGES], '', 4],
    ['a form', ['/Fm Do'], FOUR_PAGES, 9],
  ])('reads no page of %s after the one where maxOperations ends the render', (_name, contents, form, number) => {
    const { bytes, spansOf } = contentFile(contents, form);
    const reads: Array<readonly [number, number]> = [];
    const document = pagedFrom(bytes, reads);
    expect(refusedBy(() => renderPage(document, 0, { ...SIZE, maxOperations: 64 }))?.reason).toBe('max-operations');
    expect(readsIn(reads, spansOf(number))).toStrictEqual(spansOf(number).slice(0, 1));
  });

  it.each<readonly [string, (last: number) => string, number]>([
    ['in its last page', () => '\n%c', 1],
    ['in the page before its last', last => `\n%${'c'.repeat(PAGE - last + 100)}`, 2],
  ])(
    'reads a content stream that ends in a comment line starting %s backwards from its last page only to the line, before the walk reads it',
    (_name, comment, back) => {
      const other = '0 0 1 rg 0 0 5 5 re f';
      // The length of the last span of the data when the comment line holds only its percent sign.
      const last =
        contentFile([`${FOUR_PAGES}\n%`, other])
          .spansOf(4)
          .at(-1)?.[1] ?? 0;
      const { bytes, spansOf } = contentFile([FOUR_PAGES + comment(last), other]);
      const spans = spansOf(4);
      // The percent sign lies in the span `back` from the end.
      const percent = (spans[0]?.[0] ?? 0) + FOUR_PAGES.length + 1;
      const holding = spans.at(-back) ?? [0, 0];
      expect([spans.length, percent >= holding[0] && percent < holding[0] + holding[1]]).toStrictEqual([5 + back - 1, true]);
      const reads: Array<readonly [number, number]> = [];
      const walk = walkPaints(pagedFrom(bytes, reads), 0, () => undefined);
      expect(walk.warnings).toContainEqual(
        expect.objectContaining({ code: 'renderers-differ', detail: 'content stream 0 ends in a comment that renderers carry into the next' }),
      );
      expect(readsIn(reads, spans)).toStrictEqual([...spans.slice(-back).toReversed(), ...spans]);
    },
  );

  it('renders a content stream of exactly maxDecodedBytes, and refuses one a byte longer by the limit on a stream before reading any of its data', () => {
    const { bytes, spansOf } = contentFile([FOUR_PAGES]);
    const reads: Array<readonly [number, number]> = [];
    expect(renderPage(pagedFrom(bytes, reads, { maxDecodedBytes: FOUR_PAGES.length }), 0, SIZE).warnings).toStrictEqual([]);
    const document = pagedFrom(bytes, reads, { maxDecodedBytes: FOUR_PAGES.length - 1 });
    expect(refusedBy(() => renderPage(document, 0, SIZE))?.reason).toBe('max-decoded-bytes');
    expect(readsIn(reads, spansOf(4))).toStrictEqual([]);
  });

  it('renders content streams that sum to exactly maxDecodedBytes, and refuses them a byte past it by the limit on the page before reading any of their data', () => {
    // A second stream of about two pages and a length of its own, so that each stream alone stays under the limit that their sum passes.
    const second = `0 1 0 rg 1 10 2 5 re f\n${'q Q '.repeat(1500)}`;
    const { bytes, spansOf } = contentFile([FOUR_PAGES, second]);
    expect([spansOf(4).length, spansOf(5).length]).toStrictEqual([5, 2]);
    const sum = FOUR_PAGES.length + second.length;
    const reads: Array<readonly [number, number]> = [];
    expect(renderPage(pagedFrom(bytes, reads, { maxDecodedBytes: sum }), 0, SIZE).warnings).toStrictEqual([]);
    const document = pagedFrom(bytes, reads, { maxDecodedBytes: sum - 1 });
    expect(refusedBy(() => renderPage(document, 0, SIZE))?.reason).toBe('max-decoded-bytes');
    expect([readsIn(reads, spansOf(4)), readsIn(reads, spansOf(5))]).toStrictEqual([[], []]);
  });
});

describe('the options and the source', () => {
  const bytes = filePdf([10]);

  // Each limit at the limit and one past it: a page of at least 4,096 bytes, and a cache of at least two pages, the default page being 1 MiB.
  it.each<readonly [LoadOptions]>([[{ sourcePageBytes: 4096 }], [{ sourcePageBytes: 4096, sourceCacheBytes: 8192 }], [{ sourceCacheBytes: 2 * 1024 * 1024 }]])(
    'accepts the paging options %o',
    options => {
      expect(loadDocument(sourceOf(bytes), options).pageCount).toBe(1);
    },
  );

  it.each<readonly [LoadOptions]>([
    [{ sourcePageBytes: 4095 }],
    [{ sourcePageBytes: 4096.5 }],
    [{ sourcePageBytes: 4096, sourceCacheBytes: 8191 }],
    [{ sourcePageBytes: 2 ** 53, sourceCacheBytes: 2 ** 54 }],
    [{ sourceCacheBytes: 2 * 1024 * 1024 - 1 }],
  ])('refuses the paging options %o', options => {
    expect(() => loadDocument(sourceOf(bytes), options)).toThrow(InvalidArgumentError);
    expect(() => loadDocument(sourceOf(bytes), options)).toThrow(expect.objectContaining({ reason: 'source-paging' }));
  });

  it('ignores the paging options for bytes held in memory', () => {
    expect([loadDocument(bytes, { sourcePageBytes: 1 }).pageCount, loadDocument([bytes], { sourceCacheBytes: -1 }).pageCount]).toStrictEqual([1, 1]);
  });

  it.each<readonly [string, unknown]>([
    ['a negative byteLength', { byteLength: -1, read: () => 0 }],
    ['a fractional byteLength', { byteLength: 1.5, read: () => 0 }],
    ['a byteLength past the safe integers', { byteLength: 2 ** 53, read: () => 0 }],
    ['no byteLength', { read: () => 0 }],
    ['a read that is not a function', { byteLength: 10, read: 1 }],
  ])('refuses a source with %s', (_name, source) => {
    // @ts-expect-error The value is not a RandomAccessSource, which the declared type refuses and the load refuses too.
    const load = (): LoadedDocument => loadDocument(source);
    expect(load).toThrow(InvalidArgumentError);
    expect(load).toThrow(expect.objectContaining({ reason: 'random-access-source' }));
  });

  // The limit at the limit and one past it: at least one page, the default page being 1 MiB.
  it.each<readonly [number, LoadOptions]>([
    [4096, { sourcePageBytes: 4096 }],
    [1024 * 1024, {}],
    [2 ** 53 - 1, {}],
  ])('accepts a maxReadBytes of %i with the paging options %o', (maxReadBytes, options) => {
    expect(loadDocument({ ...sourceOf(bytes), maxReadBytes }, options).pageCount).toBe(1);
  });

  it.each<readonly [unknown, LoadOptions]>([
    [4095, { sourcePageBytes: 4096 }],
    [1024 * 1024 - 1, {}],
    [8192.5, { sourcePageBytes: 4096 }],
    [Number.POSITIVE_INFINITY, {}],
    [Number.NaN, {}],
    ['8192', { sourcePageBytes: 4096 }],
  ])('refuses a maxReadBytes of %o with the paging options %o', (maxReadBytes, options) => {
    const source = { ...sourceOf(bytes), maxReadBytes };
    // @ts-expect-error A maxReadBytes that is not a number is refused by the declared type and by the load.
    const load = (): LoadedDocument => loadDocument(source, options);
    expect(load).toThrow(InvalidArgumentError);
    expect(load).toThrow(expect.objectContaining({ reason: 'random-access-source', argument: 'input.maxReadBytes' }));
  });

  it('reads a maxSourceReadBytes of null as left out, unbounded, and one of 0 as refusing every read', () => {
    // @ts-expect-error A null is outside the declared type, which an untyped caller can still pass.
    const unbounded = loadDocument(sourceOf(bytes), { maxSourceReadBytes: null });
    expect(renderPage(unbounded, 0, SIZE).rgba).toStrictEqual(renderPage(loadDocument(sourceOf(bytes)), 0, SIZE).rgba);
    const refused = (): LoadedDocument => loadDocument(sourceOf(bytes), { maxSourceReadBytes: 0 });
    expect(refused).toThrow(ResourceLimitError);
    expect(refused).toThrow(expect.objectContaining({ reason: 'max-source-read-bytes' }));
  });

  it('reads an empty source as a file with no header', () => {
    expect(() => loadDocument({ byteLength: 0, read: () => 0 })).toThrow(ParseError);
  });
});

describe('properties', () => {
  // Where a page boundary falls: in the header of an object, in its obj keyword, or in the trailer keyword.
  const cut = fc.constantFrom('header', 'obj', 'trailer');

  it('renders, warns and charges as the segment array of the same page size, intact, damaged, packed or with little cache, with tokens split across pages', async () => {
    await fc.assert(
      fc.property(
        fc.array(fc.integer({ min: 0, max: 9000 }), { minLength: 1, maxLength: 3 }),
        fc.option(fc.constantFrom<ImageEncoding>('raw', 'flate', 'hex-flate'), { nil: undefined }),
        fc.boolean(),
        fc.constantFrom(0, 3000, 24_000, 8 * 1024 * 1024),
        cut,
        fc.integer({ min: 0, max: 12 }),
        fc.boolean(),
        (pads, encoding, damaged, parsedObjectCacheBytes, where, back, packed) => {
          const image = encoding === undefined ? undefined : imageBody(encoding, 70, 70, pads.length);
          const objects = pageObjects(
            pads.map((pad, index) => content(index, pad + 4200, image !== undefined)),
            image,
          );
          // Packed, the page tree root is a member of an unfiltered object stream, whose data a decode borrows as it borrows a view of a segment.
          const built = buildPdf([
            packed
              ? {
                  xref: 'stream',
                  trailer: '/Root 1 0 R',
                  objects: objects.filter(({ number }) => number !== 2),
                  objectStreams: [{ number: 40, members: objects.filter(({ number }) => number === 2) }],
                }
              : { xref: 'classic', trailer: '/Root 1 0 R', objects },
          ]);
          const text = damaged ? built.text.replace(/startxref\s+\d+/u, 'startxref 5') : built.text;
          const bytes = latin1Bytes(text);
          const last = Math.max(...built.offsets.values());
          const target = where === 'trailer' ? text.lastIndexOf('trailer') : where === 'obj' ? text.indexOf(' obj', last) + 1 : last;
          const pageBytes = Math.max(PAGE, target + 3 - back);
          const options: LoadOptions = { parsedObjectCacheBytes, sourcePageBytes: pageBytes, sourceCacheBytes: 2 * pageBytes };
          const paged = loadDocument(sourceOf(bytes), options);
          const segmented = loadDocument(segmentsOf(bytes, pageBytes), { parsedObjectCacheBytes });
          expect(outcome(paged)).toStrictEqual(outcome(segmented));
          expect(loadCharge(maxProcessedBytes => loadDocument(sourceOf(bytes), { ...options, maxProcessedBytes }))).toBe(
            loadCharge(maxProcessedBytes => loadDocument(segmentsOf(bytes, pageBytes), { parsedObjectCacheBytes, maxProcessedBytes })),
          );
        },
      ),
    );
  });
});
