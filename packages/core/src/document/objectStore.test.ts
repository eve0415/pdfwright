import type { PdfObject } from '../object/pdfObject.ts';
import type { LoadWarning } from '../parse/loadWarning.ts';
import type { TestObject, TestPdf } from '../testing/pdfBuilder.ts';
import type { XrefEntry } from '../testing/xrefEntries.ts';
import type { DecodedObjectStream } from '../xref/objectStream.ts';
import type { LoadOptions, SourceRead } from './loadDocument.ts';

import * as fc from 'fast-check';
import { describe, expect, it, vi } from 'vitest';

import { isUint8Array } from '../bytes/isUint8Array.ts';
import { GenerationMismatchError } from '../error/generationMismatchError.ts';
import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { ParseError } from '../error/parseError.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { UnsupportedFeatureError } from '../error/unsupportedFeatureError.ts';
import { PdfDictionaryEntries, pdfReference } from '../object/pdfObject.ts';
import { heldContiguousBytes, streamBytesFromSpans, streamDescriptorBytes } from '../object/streamBytes.ts';
import { currentMeter, withOperation } from '../operation/operation.ts';
import { ByteSource } from '../parse/byteSource.ts';
import { BLOCK_BYTES, EndstreamIndex } from '../parse/endstreamIndex.ts';
import { DEFAULT_MAX_TOKEN_BYTES } from '../parse/lexer.ts';
import { DEFAULT_MAX_OBJECT_VALUES } from '../parse/parseObject.ts';
import { renderPage } from '../render/renderPage.ts';
import { originalValue } from '../save/originalValue.ts';
import { inOperation, inOperationOf } from '../testing/inOperation.ts';
import { buildPdf, latin1Bytes, streamBody } from '../testing/pdfBuilder.ts';
import { searchedBytes } from '../testing/searchedBytes.ts';
import { indexOfEntries } from '../testing/xrefEntries.ts';
import { ObjectIndex } from '../xref/objectIndex.ts';
import { readSectionChain as readSectionChainRaw, searchOrder } from '../xref/sectionChain.ts';

import { createBudget } from './budget.ts';
import { EditedObjects } from './editedObjects.ts';
import { loadDocument } from './loadDocument.ts';
import { heapEstimate, ObjectStore as ObjectStoreOutsideOperation, syntaxLength } from './objectStore.ts';

const readSectionChain = inOperationOf(readSectionChainRaw);

interface Store {
  store: ObjectStore;
  warnings: Array<LoadWarning>;
}

interface StoreOptions {
  readonly generationMismatch?: 'error' | 'null';
  readonly parsedObjectCacheBytes?: number;
  readonly maxPinnedObjectStreamBytes?: number;
  readonly source?: ByteSource;
}

const contextOf = (source: ByteSource, warnings: Array<LoadWarning>, options: StoreOptions = {}) => ({
  endstreams: new EndstreamIndex(source),
  warn: (warning: LoadWarning): void => {
    warnings.push(warning);
  },
  maxTokenBytes: DEFAULT_MAX_TOKEN_BYTES,
  maxObjectBytes: Number.POSITIVE_INFINITY,
  names: new Map<string, Uint8Array>(),
  maxNesting: 256,
  maxObjectValues: DEFAULT_MAX_OBJECT_VALUES,
  maxDecodedBytes: 1_048_576,
  maxObjectStreamMembers: 1000,
  generationMismatch: options.generationMismatch ?? 'error',
  parsedObjectCacheBytes: options.parsedObjectCacheBytes ?? 1_048_576,
  maxPinnedObjectStreamBytes: options.maxPinnedObjectStreamBytes ?? Number.MAX_SAFE_INTEGER,
});

const storeFrom = (bytes: Uint8Array, startxref: number, options: StoreOptions = {}): Store => {
  const source = options.source ?? new ByteSource(bytes);
  const warnings: Array<LoadWarning> = [];
  const context = contextOf(source, warnings, options);
  const chain = readSectionChain(source, { startxref, shift: 0 }, context);
  return { store: new ObjectStore(source, ObjectIndex.fromSections(searchOrder(chain)), context), warnings };
};

// A store over hand-made cross-reference entries, for entries no well-formed file has.
const storeOfEntries = (bytes: Uint8Array, entries: ReadonlyArray<XrefEntry>, options: StoreOptions = {}): Store => {
  const warnings: Array<LoadWarning> = [];
  const source = new ByteSource(bytes);
  return { store: new ObjectStore(source, indexOfEntries(entries), contextOf(source, warnings, options)), warnings };
};

// The cross-reference entry of member `index` of object stream `location`.
const compressed = (objectNumber: number, location: number, index: number): XrefEntry => ({ objectNumber, type: 'compressed', location, generation: index });

const storeOf = (objects: ReadonlyArray<TestObject>, options: StoreOptions = {}): Store => {
  const pdf = buildPdf([{ xref: 'classic', objects }]);
  return storeFrom(pdf.bytes, pdf.sections.at(-1) ?? 0, options);
};

const lastSection = (sections: ReadonlyArray<number>): number => sections.at(-1) ?? 0;

const data = (value: PdfObject): string => (value.kind === 'stream' ? new TextDecoder().decode(heldContiguousBytes(value.data)) : '');

// Object 1's Length names generation 1 of object 3, a member of object stream 5, and object 2's names generation 1 of object 4, an object of the file; each holds 11, the length of the data.
const lengthsOfAnotherGeneration = (generationMismatch: 'error' | 'null'): Store => {
  const pdf = buildPdf([
    {
      xref: 'stream',
      objects: [
        { number: 1, body: '<</Length 3 1 R>>\nstream\nhello world\nendstream' },
        { number: 2, body: '<</Length 4 1 R>>\nstream\nhello world\nendstream' },
        { number: 4, body: '11' },
      ],
      objectStreams: [{ number: 5, members: [{ number: 3, body: '11' }] }],
    },
  ]);
  return storeFrom(pdf.bytes, lastSection(pdf.sections), { generationMismatch });
};

// An ObjectStore whose reads run inside an operation, as they do when a loaded document makes them.
class ObjectStore extends ObjectStoreOutsideOperation {
  override parse(...args: Parameters<ObjectStoreOutsideOperation['parse']>): ReturnType<ObjectStoreOutsideOperation['parse']> {
    return inOperation(() => super.parse(...args));
  }

  override resolve(...args: Parameters<ObjectStoreOutsideOperation['resolve']>): ReturnType<ObjectStoreOutsideOperation['resolve']> {
    return inOperation(() => super.resolve(...args));
  }

  override spelling(...args: Parameters<ObjectStoreOutsideOperation['spelling']>): ReturnType<ObjectStoreOutsideOperation['spelling']> {
    return inOperation(() => super.spelling(...args));
  }
}

const literal = (text: string): PdfObject => ({ kind: 'string', bytes: new TextEncoder().encode(text), encoding: 'literal' });

// Object streams 10 to 14 whose DecodeParms is object 7, a null, which every decode resolves once.
// Stream 10 + k holds objects 20 + 2k and 21 + 2k, four-byte strings such as `(a1)`; object 1 is an in-file string. With `encoding: 'flate'` the streams are compressed, so their decoded data is not a view of the file.
// `padding` spaces after each member of stream 10, or of every stream with `paddedStreams: 'all'`, make the decoded data larger without changing the members' spans.
// With `parameters: 'columns'` object 7 is the integer 1 and the DecodeParms a dictionary whose Columns is object 7, which a decode of a filtered stream resolves once.
const fiveStreams = (encoding: 'flate' | 'none', padding = 0, paddedStreams: 'first' | 'all' = 'first', parameters: 'reference' | 'columns' = 'reference') =>
  buildPdf([
    {
      xref: 'stream',
      objects: [
        { number: 1, body: '(x1)' },
        { number: 7, body: parameters === 'columns' ? '1' : 'null' },
      ],
      objectStreams: [10, 11, 12, 13, 14].map(number => {
        const pad = number === 10 || paddedStreams === 'all' ? ' '.repeat(padding) : '';
        const stream = {
          number,
          members: [0, 1].map(index => ({ number: 2 * number + index, body: `(${String.fromCodePoint(0x61 + number - 10)}${String(index + 1)})${pad}` })),
          dictionary: parameters === 'columns' ? '/DecodeParms <</Columns 7 0 R>>' : '/DecodeParms 7 0 R',
        };
        return encoding === 'flate' ? { ...stream, encoding } : stream;
      }),
    },
  ]);

const DECODE_PARMS = 7;

interface CountingStore {
  readonly store: ObjectStore;
  // Decodes, counted as the distinct decoded streams the store has handed out: a stream kept decoded is handed out again as the same object.
  readonly decodes: () => number;
  // Lookups of object 7, the DecodeParms that a decode, or a read of a spare stream in its place, resolves.
  readonly lookups: () => number;
}

// A store over `pdf` that counts its decodes and its lookups of object 7.
const countingStoreOf = (pdf: TestPdf, parsedObjectCacheBytes: number, maxPinnedObjectStreamBytes?: number): CountingStore => {
  const decoded = new Set<DecodedObjectStream>();
  let lookups = 0;
  class DecodeCountingStore extends ObjectStore {
    override objectStream(objectNumber: number): DecodedObjectStream {
      const stream = super.objectStream(objectNumber);
      decoded.add(stream);
      return stream;
    }

    override resolve(objectNumber: number, generation: number): PdfObject {
      if (objectNumber === DECODE_PARMS) {
        lookups++;
      }
      return super.resolve(objectNumber, generation);
    }
  }
  const warnings: Array<LoadWarning> = [];
  const source = new ByteSource(pdf.bytes);
  const context = contextOf(
    source,
    warnings,
    maxPinnedObjectStreamBytes === undefined ? { parsedObjectCacheBytes } : { parsedObjectCacheBytes, maxPinnedObjectStreamBytes },
  );
  const chain = readSectionChain(source, { startxref: lastSection(pdf.sections), shift: 0 }, context);
  return { store: new DecodeCountingStore(source, ObjectIndex.fromSections(searchOrder(chain)), context), decodes: () => decoded.size, lookups: () => lookups };
};

// A store over fiveStreams that counts its decodes and its lookups of the streams' DecodeParms.
const countingStore = (
  parsedObjectCacheBytes: number,
  encoding: 'flate' | 'none' = 'none',
  padding = 0,
  paddedStreams: 'first' | 'all' = 'first',
): CountingStore => countingStoreOf(fiveStreams(encoding, padding, paddedStreams), parsedObjectCacheBytes);

// The bytes and decodes that two rounds of reading a member of each of the five streams in turn cost under an empty cache budget, in one operation.
const readInRotation = (maxProcessedBytes: number) => {
  const { store, decodes } = countingStore(0, 'flate');
  return withOperation([], { maxProcessedBytes, maxImageBytes: Number.MAX_SAFE_INTEGER }, () => {
    for (const index of [0, 1]) {
      for (const stream of [10, 11, 12, 13, 14]) {
        store.resolve(2 * stream + index, 0);
      }
    }
    return { used: currentMeter().used, decodes: decodes() };
  });
};

// The decodes that resolving `sequence` in order costs a store with the given budget.
const decodesFor = (parsedObjectCacheBytes: number, sequence: ReadonlyArray<number>, encoding: 'flate' | 'none' = 'none', padding = 0): number => {
  const { store, decodes } = countingStore(parsedObjectCacheBytes, encoding, padding);
  for (const number of sequence) {
    store.resolve(number, 0);
  }
  return decodes();
};

// Streams 10 onwards with Length 0 and no endstream of their own, so that the data of each runs to the one endstream of the file, which ends object 9 after `filler` bytes of the letter e, where a search for endstream stops to compare.
const farEndstream = (streams: number, filler: number): TestPdf =>
  buildPdf([
    {
      xref: 'classic',
      objects: [
        ...Array.from({ length: streams }, (_, index) => ({ number: 10 + index, body: `<</Length 0>>\nstream\nq ${String(index)} Q\n` })),
        { number: 9, body: `<</Length 0>>\nstream\n${'e'.repeat(filler)}\nendstream` },
      ],
    },
  ]);

// The data of each stream of such a file, read in one operation, and the bytes the operation is charged.
interface StreamsRead {
  readonly data: ReadonlyArray<string>;
  readonly charged: number;
}

// The streams are read in the order `order` gives, as indexes from 0, and their data listed in that order.
const readStreams = (
  pdf: TestPdf,
  streams: number,
  source = new ByteSource(pdf.bytes),
  order = Array.from({ length: streams }, (_, index) => index),
): StreamsRead => {
  const { store } = storeFrom(pdf.bytes, lastSection(pdf.sections), { source });
  const read: Array<string> = [];
  const charged = used(() => {
    for (const index of order) {
      read.push(data(ObjectStoreOutsideOperation.prototype.resolve.call(store, 10 + index, 0)));
    }
  });
  return { data: read, charged };
};

// Five bytes of `value` in two spans, which a join copies into one array.
const fiveSplitBytes = (value: number) => streamBytesFromSpans([Uint8Array.of(value, value), Uint8Array.of(value, value, value)], 5);

describe('object store', () => {
  it('releases the resolution depth of a load without data that fails, as load does', () => {
    const { store } = storeOf([
      { number: 1, body: '<</Length 2 0 R>>\nstream\nabc\nendstream' },
      { number: 2, body: '3' },
      { number: 3, body: '<</A' },
    ]);
    const failures = Array.from({ length: 40 }, () => {
      try {
        store.loadWithoutData(3);
        return 'read';
      } catch (error: unknown) {
        return error instanceof ParseError ? 'ParseError' : 'other';
      }
    });
    const stream = store.loadWithoutData(1);
    const span = stream?.source.kind === 'file' ? stream.source.stream : undefined;
    expect([new Set(failures), span === undefined ? undefined : span.dataEnd - span.dataStart]).toStrictEqual([new Set(['ParseError']), 3]);
  });

  it('loads a stream without its data and without caching it, and any other object as load does', () => {
    const pdf = buildPdf([
      {
        xref: 'classic',
        objects: [
          { number: 1, body: streamBody('/Kind 1', 'split across two segments') },
          { number: 2, body: '<</Kind 2>>' },
        ],
      },
    ]);
    const at = pdf.text.indexOf('split') + 5;
    const { store } = storeFrom(pdf.bytes, lastSection(pdf.sections), { source: new ByteSource([pdf.bytes.subarray(0, at), pdf.bytes.subarray(at)]) });
    const without = store.loadWithoutData(1);
    const dictionary = store.loadWithoutData(2);
    const loaded = store.load(1);
    expect([
      without?.value.kind === 'stream' && without.value.data.byteLength,
      without?.source,
      data(loaded?.value ?? { kind: 'null' }),
      store.loadWithoutData(2) === dictionary,
    ]).toStrictEqual([0, loaded?.source, 'split across two segments', true]);
  });

  it('resolves an indirect Length that follows the stream', () => {
    const { store, warnings } = storeOf([
      { number: 1, body: '<</Length 2 0 R>>\nstream\nhello world\nendstream' },
      { number: 2, body: '11' },
    ]);
    expect([data(store.resolve(1, 0)), warnings]).toStrictEqual(['hello world', []]);
  });

  it('recovers a stream whose indirect Length is missing or refers to the stream itself', () => {
    for (const reference of ['9 0 R', '1 0 R']) {
      const { store, warnings } = storeOf([{ number: 1, body: `<</Length ${reference}>>\nstream\nabc\nendstream` }]);
      expect([data(store.resolve(1, 0)), warnings.map(warning => warning.code)]).toStrictEqual(['abc', ['stream-length-recovered']]);
    }
  });

  it('rejects a stream after the last endstream', () => {
    const pdf = buildPdf([
      {
        xref: 'classic',
        objects: [
          { number: 1, body: streamBody('', 'valid') },
          { number: 2, body: '<</Length 999>>\nstream\ninvalid' },
        ],
      },
    ]);
    const entries = [...pdf.offsets].map(([objectNumber, location]) => ({ objectNumber, type: 'file' as const, location, generation: 0 }));
    const source = new ByteSource(pdf.bytes);
    const store = new ObjectStore(source, indexOfEntries(entries), contextOf(source, []));
    expect(() => store.parse(2)).toThrow(ParseError);
  });

  describe('streams whose Length does not hold', () => {
    it('charges each byte the search for endstream reads, once however many streams search', () => {
      // The fillers differ by 20 whole blocks of the index, so the one endstream moves by exactly that many blocks.
      const growth = [1, 8].map(
        streams =>
          readStreams(farEndstream(streams, 30 * BLOCK_BYTES), streams).charged - readStreams(farEndstream(streams, 10 * BLOCK_BYTES), streams).charged,
      );
      expect(growth).toStrictEqual([20 * BLOCK_BYTES, 20 * BLOCK_BYTES]);
    });

    it('reads each byte at most once searching for endstream, in any order of the streams', () => {
      const pdf = farEndstream(8, 20_000);
      const orders = [
        [0, 1, 2, 3, 4, 5, 6, 7],
        [7, 6, 5, 4, 3, 2, 1, 0],
        [6, 0, 4, 2, 7, 1, 5, 3],
      ];
      const reads = orders.map(order => {
        let streams: StreamsRead | undefined;
        const searched = searchedBytes(0x65, () => {
          streams = readStreams(pdf, 8, new ByteSource(pdf.bytes), order);
        });
        return { searched, data: Array.from({ length: 8 }, (_, index) => streams?.data[order.indexOf(index)]) };
      });
      expect(reads.map(({ searched }) => searched <= pdf.bytes.length)).toStrictEqual([true, true, true]);
      expect(reads.map(({ data: read }) => read)).toStrictEqual(orders.map(() => readStreams(pdf, 8).data));
    });

    it('reads such streams from a source held in segments as from one buffer', () => {
      const pdf = farEndstream(8, 20_000);
      const source = new ByteSource(
        Array.from({ length: Math.ceil(pdf.bytes.length / 256) }, (_, index) => pdf.bytes.subarray(index * 256, index * 256 + 256)),
      );
      expect(readStreams(pdf, 8, source).data).toStrictEqual(readStreams(pdf, 8).data);
    });
  });

  it('resolves free and absent objects to null and caches parsed objects', () => {
    const { store, warnings } = storeOf([{ number: 2, body: streamBody('', 'x') }]);
    expect([store.resolve(1, 0), store.resolve(7, 0)]).toStrictEqual([{ kind: 'null' }, { kind: 'null' }]);
    expect(warnings.map(warning => [warning.code, warning.objectNumber])).toStrictEqual([
      ['dangling-reference', 1],
      ['dangling-reference', 7],
    ]);
    expect(store.resolve(2, 0)).toBe(store.resolve(2, 0));
    expect(store.parse(2)?.value).not.toBe(store.resolve(2, 0));
  });

  it('throws on a generation mismatch unless asked to read it as null', () => {
    const pdf = buildPdf([{ xref: 'classic', objects: [{ number: 1, body: '5' }] }]);
    expect(() => storeFrom(pdf.bytes, lastSection(pdf.sections)).store.resolve(1, 1)).toThrow(
      expect.objectContaining({ constructor: GenerationMismatchError, offset: pdf.offsets.get(1) }),
    );
    const { store, warnings } = storeOf([{ number: 1, body: '5' }], { generationMismatch: 'null' });
    expect([store.resolve(1, 1), warnings.map(warning => warning.code)]).toStrictEqual([{ kind: 'null' }, ['generation-mismatch']]);
  });

  it('resolves objects stored in object streams', () => {
    const pdf = buildPdf([
      {
        xref: 'stream',
        objects: [{ number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' }],
        objectStreams: [
          {
            number: 5,
            members: [
              { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
              { number: 3, body: '<</Type/Page/Parent 2 0 R>>' },
            ],
          },
        ],
      },
    ]);
    const { store } = storeFrom(pdf.bytes, lastSection(pdf.sections));
    const page = store.resolve(3, 0);
    expect([page.kind, store.load(3)?.source]).toStrictEqual([
      'dictionary',
      { kind: 'compressed', streamNumber: 5, index: 1, valueStart: 46, valueEnd: 73, clean: true },
    ]);
    expect(() => store.resolve(3, 1)).toThrow(expect.objectContaining({ constructor: GenerationMismatchError, offset: 0 }));
  });

  it('follows an indirect Filter of an object stream', () => {
    const pdf = buildPdf([
      {
        xref: 'stream',
        objects: [{ number: 1, body: 'null' }],
        objectStreams: [{ number: 5, members: [{ number: 2, body: '(member)' }], dictionary: '/Filter 1 0 R' }],
      },
    ]);
    const { store } = storeFrom(pdf.bytes, lastSection(pdf.sections));
    expect(store.resolve(2, 0)).toStrictEqual({ kind: 'string', bytes: new TextEncoder().encode('member'), encoding: 'literal' });
  });

  it.each(['Filter', 'DecodeParms'])('resolves an acyclic %s dependency through another object stream', entry => {
    const pdf = buildPdf([
      {
        xref: 'stream',
        objects: [{ number: 1, body: 'null' }],
        objectStreams: [
          { number: 3, members: [{ number: 4, body: '(member)' }], dictionary: `/${entry} 6 0 R` },
          { number: 5, members: [{ number: 6, body: 'null' }], dictionary: `/${entry} 1 0 R` },
        ],
      },
    ]);
    const { store } = storeFrom(pdf.bytes, lastSection(pdf.sections));
    expect(store.resolve(4, 0)).toStrictEqual({ kind: 'string', bytes: new TextEncoder().encode('member'), encoding: 'literal' });
  });

  it.each(['Filter', 'DecodeParms'])('rejects an object stream whose %s refers to its own member on repeated reads', entry => {
    const pdf = buildPdf([
      {
        xref: 'stream',
        objects: [],
        objectStreams: [{ number: 3, members: [{ number: 4, body: 'null' }], dictionary: `/${entry} 4 0 R` }],
      },
    ]);
    const { store } = storeFrom(pdf.bytes, lastSection(pdf.sections));
    const error = { constructor: ParseError, message: 'cyclic dependency while decoding object stream 3', offset: pdf.offsets.get(3) };
    for (let attempt = 0; attempt < 2; attempt++) {
      expect(() => store.resolve(4, 0)).toThrow(expect.objectContaining(error));
    }
  });

  it.each([
    ['Filter', 'Filter'],
    ['Filter', 'DecodeParms'],
    ['DecodeParms', 'Filter'],
    ['DecodeParms', 'DecodeParms'],
  ])('rejects a %s dependency through another object stream’s %s on repeated reads', (first, second) => {
    const pdf = buildPdf([
      {
        xref: 'stream',
        objects: [],
        objectStreams: [
          { number: 3, members: [{ number: 4, body: 'null' }], dictionary: `/${first} 6 0 R` },
          { number: 5, members: [{ number: 6, body: 'null' }], dictionary: `/${second} 4 0 R` },
        ],
      },
    ]);
    const { store } = storeFrom(pdf.bytes, lastSection(pdf.sections));
    const error = { constructor: ParseError, message: 'cyclic dependency while decoding object stream 3', offset: pdf.offsets.get(3) };
    for (let attempt = 0; attempt < 2; attempt++) {
      expect(() => store.resolve(4, 0)).toThrow(expect.objectContaining(error));
    }
  });

  it('keeps two parsed strings at their combined cache cost and evicts one a byte below it', () => {
    const objects = [
      { number: 1, body: '(a)' },
      { number: 2, body: '(bc)' },
    ];
    const read = (parsedObjectCacheBytes: number) => {
      const { store } = storeOf(objects, { parsedObjectCacheBytes });
      const first = store.load(1);
      const second = store.load(2);
      return { values: [first?.value, second?.value], reused: store.load(1) === first };
    };
    // Three and four syntax bytes cost 120 and 160 bytes, plus 128 bytes per parsed object.
    expect([read(536), read(535)]).toStrictEqual([
      { values: [literal('a'), literal('bc')], reused: true },
      { values: [literal('a'), literal('bc')], reused: false },
    ]);
  });

  it('promotes a cached object loaded again before evicting the least recently read object', () => {
    const { store } = storeOf(
      [
        { number: 1, body: '(aa)' },
        { number: 2, body: '(bb)' },
        { number: 3, body: '(cc)' },
      ],
      { parsedObjectCacheBytes: 576 },
    );
    const first = store.load(1);
    const second = store.load(2);
    const visited = store.load(1);
    store.load(3);
    expect([visited === first, store.load(1) === first, store.load(2) === second]).toStrictEqual([true, true, false]);
  });

  it('promotes a joined stream joined again before evicting the least recently joined one', () => {
    const { store } = storeOf([], { parsedObjectCacheBytes: 600 });
    const [one, two, three] = [fiveSplitBytes(2), fiveSplitBytes(3), fiveSplitBytes(5)];
    const reused = inOperation(() => {
      const first = store.joinStream(one);
      const second = store.joinStream(two);
      const again = store.joinStream(one);
      // Two joins of five bytes cost 261 bytes each and fit the budget; a third evicts the one joined least recently.
      store.joinStream(three);
      return [again === first, store.joinStream(one) === first, store.joinStream(two) === second];
    });
    expect(reused).toStrictEqual([true, true, false]);
  });

  it('promotes a cached object read without stream data before evicting the least recently read object', () => {
    const { store } = storeOf(
      [
        { number: 1, body: '(aa)' },
        { number: 2, body: '(bb)' },
        { number: 3, body: '(cc)' },
      ],
      { parsedObjectCacheBytes: 576 },
    );
    const first = store.load(1);
    const second = store.load(2);
    const visited = store.loadWithoutData(1);
    const third = store.load(3);
    const retained = store.load(1);
    const reread = store.load(2);
    expect([visited === first, retained === first, reread === second, [retained?.value, reread?.value, third?.value]]).toStrictEqual([
      true,
      true,
      false,
      [literal('aa'), literal('bb'), literal('cc')],
    ]);
  });

  it('keeps a joined stream when a replacement dictionary shares its encoded data', () => {
    const { store } = storeOf([], { parsedObjectCacheBytes: 2048 });
    const data = streamBytesFromSpans([Uint8Array.of(2, 3), Uint8Array.of(5, 7, 11)], 5);
    const previous: PdfObject = { kind: 'stream', dictionary: new PdfDictionaryEntries(), data };
    const replacement: PdfObject = { ...previous, dictionary: new PdfDictionaryEntries() };
    const result = inOperation(() => {
      const joined = store.joinStream(data);
      store.discardStreamJoin(1, previous, replacement);
      const before = currentMeter().used;
      const again = store.joinStream(data);
      return { bytes: again, reused: again === joined, charge: currentMeter().used - before };
    });
    expect(result).toStrictEqual({ bytes: Uint8Array.of(2, 3, 5, 7, 11), reused: true, charge: 0 });
  });

  it('promotes a decoded stream read again before the fifth stream evicts the oldest', () => {
    const pdf = fiveStreams('none');
    const { store } = storeFrom(pdf.bytes, lastSection(pdf.sections), { parsedObjectCacheBytes: 0 });
    const result = inOperation(() => {
      const first = store.objectStream(10);
      const second = store.objectStream(11);
      store.objectStream(12);
      store.objectStream(13);
      store.objectStream(10);
      store.objectStream(14);
      const retained = store.objectStream(10);
      const reread = store.objectStream(11);
      return { reused: [retained === first, reread === second], streams: [retained, reread], originals: [first, second] };
    });
    expect(result.reused).toStrictEqual([true, false]);
    expect(result.streams).toStrictEqual(result.originals);
  });

  it('restores an outer watcher after an inner read throws, then removes it when the outer read returns', () => {
    const { store } = storeOf([
      { number: 1, body: '(aa)' },
      { number: 2, body: '(bb)' },
    ]);
    store.load(1);
    const outer: Array<number> = [];
    const inner: Array<number> = [];
    let caught: unknown;
    const values = store.watch(
      number => outer.push(number),
      () => {
        const first = store.load(1)?.value;
        try {
          store.watch(
            number => inner.push(number),
            () => {
              store.load(2);
              throw new ParseError('unreadable object', 17);
            },
          );
        } catch (error: unknown) {
          caught = error;
        }
        return [first, store.load(1)?.value];
      },
    );
    store.load(2);
    expect(caught).toBeInstanceOf(ParseError);
    expect(caught).toMatchObject({ offset: 17 });
    expect([outer, inner, values]).toStrictEqual([[1, 1], [2], [literal('aa'), literal('aa')]]);
  });

  it('re-parses an evicted object, and an object that alone exceeds the budget in each operation that reads it', () => {
    const objects = [
      { number: 1, body: '<</A 1>>' },
      { number: 2, body: '<</B 2>>' },
    ];
    const tight = storeOf(objects, { parsedObjectCacheBytes: 0 }).store;
    const [first, held] = inOperation(() => [tight.resolve(1, 0), tight.resolve(1, 0)]);
    const again = tight.resolve(1, 0);
    expect([held === first, again === first, again]).toStrictEqual([true, false, first]);
    const roomy = storeOf(objects).store;
    const kept = roomy.resolve(1, 0);
    roomy.resolve(2, 0);
    expect(roomy.resolve(1, 0)).toBe(kept);
  });

  it('counts one decode for each member read from a stream not already decoded, and none for parsing the stream object again', () => {
    const { store, decodes } = countingStore(0);
    store.resolve(20, 0);
    // The stream object itself, which the empty budget does not keep, is parsed again without being decoded.
    store.resolve(10, 0);
    expect([decodes(), store.resolve(21, 0)]).toStrictEqual([1, literal('a2')]);
  });

  it.each([
    ['a member of the same stream', [20, 21], 1],
    ['an in-file object, then a member of the same stream', [20, 1, 21], 1],
    ['a member of another stream, then a member of the first again', [20, 22, 21], 2],
    ['two rounds over four streams', [20, 22, 24, 26, 21, 23, 25, 27], 4],
    ['two rounds over five streams', [20, 22, 24, 26, 28, 21, 23, 25, 27, 29], 10],
  ])('keeps the four streams used last decoded under an empty budget: %s', (_, sequence, decodes) => {
    expect(decodesFor(0, sequence)).toBe(decodes);
  });

  it('keeps a stream decoded beyond the budget while another is read in turn with it, however large it is', () => {
    // Stream 10's decoded data is over 20,000 bytes, twenty times the budget.
    expect(decodesFor(1000, [20, 22, 21, 23, 20, 22, 21, 23], 'flate', 10_000)).toBe(2);
  });

  it('does not let a stream kept decoded outside the budget push parsed objects out of it', () => {
    const { store } = countingStore(600, 'flate', 10_000);
    store.resolve(20, 0);
    const first = store.resolve(1, 0);
    // Objects 1 and 21 cost 288 each, which fits 600 beside nothing else: the decoded stream 10 does not count.
    store.resolve(21, 0);
    expect(store.resolve(1, 0)).toBe(first);
  });

  it('drops a decoded stream that leaves the four read last rather than push out the parsed objects that fit the budget', () => {
    // Every stream decodes to over 40,000 bytes, more than the 15,000-byte budget, which holds the five stream objects, object 7 and the five members read.
    const { store, decodes } = countingStore(15_000, 'flate', 20_000, 'all');
    const first = store.resolve(20, 0);
    for (const number of [22, 24, 26, 28]) {
      store.resolve(number, 0);
    }
    // Object 20 is still parsed, so reading it again decodes nothing more.
    expect([store.resolve(20, 0), decodes()]).toStrictEqual([first, 5]);
  });

  it('keeps a parsed object that fits the budget when a stream leaves the four read last', () => {
    // Five unfiltered object streams 10 to 14 without DecodeParms, so that decoding one adds no parsed object.
    const pdf = buildPdf([
      {
        xref: 'stream',
        objects: [],
        objectStreams: [10, 11, 12, 13, 14].map(number => ({ number, members: [{ number: 2 * number, body: `(${String(number)})` }] })),
      },
    ]);
    // The parses of stream object 14 under a budget of `parsedObjectCacheBytes`.
    const parsesOf14 = (parsedObjectCacheBytes: number): number => {
      const parsed: Array<number> = [];
      const source = new ByteSource(pdf.bytes);
      const context = {
        ...contextOf(source, [], { parsedObjectCacheBytes }),
        beforeRead: (read: SourceRead): undefined => {
          if (read.kind === 'object') {
            parsed.push(read.objectNumber);
          }
        },
      };
      const chain = readSectionChain(source, { startxref: lastSection(pdf.sections), shift: 0 }, context);
      const store = new ObjectStore(source, ObjectIndex.fromSections(searchOrder(chain)), context);
      for (const number of [20, 22, 24, 26]) {
        store.resolve(number, 0);
      }
      // Stream object 14 is the parsed object added last when decoding stream 14 moves stream 10 out of the four.
      store.resolve(14, 0);
      inOperation(() => originalValue(store, 28));
      store.resolve(14, 0);
      return parsed.filter(number => number === 14).length;
    };
    // Its unfiltered data is a view of the file, so it costs its dictionary alone, which a budget of that cost keeps and one byte less keeps only within each operation.
    const loaded = storeFrom(pdf.bytes, lastSection(pdf.sections)).store.parse(14);
    const cost = loaded === undefined ? 0 : heapEstimate(syntaxLength(loaded.source));
    expect([parsesOf14(cost), parsesOf14(cost - 1)]).toStrictEqual([1, 3]);
  });

  it.each([
    // Unfiltered data is a view of the file and costs nothing, so stream 10 costs 320 for itself and 64 for each of its two members.
    ['none' as const, 320 + 128],
    // Decoded Flate data is a copy and costs its 21 bytes as well: a 10-byte header, a newline, and two 4-byte members each followed by a newline.
    ['flate' as const, 320 + 21 + 128],
  ])(
    'keeps a stream that left the four read last in a spare pool of its own at a budget of its cost, and decodes it again one byte under, with encoding %s',
    (encoding, budget) => {
      // Reading a member of each of the five streams moves stream 10 out of the four read last; the parsed objects do not count against the spare pool.
      const sequence = [20, 22, 24, 26, 28, 21];
      expect([decodesFor(budget, sequence, encoding), decodesFor(budget - 1, sequence, encoding)]).toStrictEqual([5, 6]);
    },
  );

  it('keeps only as many spare streams as the budget fits, at 320 each for streams without members, and none at a budget of 0', () => {
    // Eight unfiltered object streams 10 to 17 without members, whose data is a view of the file, so that each costs only its entry in the pool.
    const pdf = buildPdf([{ xref: 'stream', objects: [], objectStreams: [10, 11, 12, 13, 14, 15, 16, 17].map(number => ({ number, members: [] })) }]);
    // Reading the eight once moves streams 10 to 13 out of the four read last, in that order. Each is then read once more from a fresh store, and it was kept when that read decodes nothing.
    const kept = (budget: number): number =>
      [10, 11, 12, 13].filter(probe => {
        const { store, decodes } = countingStoreOf(pdf, budget);
        inOperation(() => {
          for (const number of [10, 11, 12, 13, 14, 15, 16, 17, probe]) {
            store.objectStream(number);
          }
        });
        return decodes() === 8;
      }).length;
    expect([0, 2 * 320, 3 * 320 - 1, 3 * 320].map(kept)).toStrictEqual([0, 2, 2, 3]);
  });

  it('does not admit a spare stream larger than the budget, so that the spare streams it would push out stay', () => {
    // Unfiltered streams 10 to 15 of one member each cost 64 + 320 in the pool, and the 768-byte budget holds two of them. Flate stream 16 decodes to over 2,000 bytes.
    const pdf = buildPdf([
      {
        xref: 'stream',
        objects: [],
        objectStreams: [
          ...[10, 11, 12, 13, 14, 15].map(number => ({ number, members: [{ number: 2 * number, body: `(${String(number)})` }] })),
          { number: 16, members: [{ number: 32, body: `(${'x'.repeat(2000)})` }], encoding: 'flate' as const },
        ],
      },
    ]);
    const { store, decodes } = countingStoreOf(pdf, 768);
    // Streams 10 and 11 enter the pool as 13 and 14 are read; stream 16 leaves the four read last when 15 is read, and 10 and 11 are then read from the pool.
    inOperation(() => {
      for (const number of [10, 11, 16, 12, 13, 14, 15, 10, 11]) {
        store.objectStream(number);
      }
    });
    expect(decodes()).toBe(7);
  });

  it('decodes a spare stream again when the stream object read now spans other data than the one it was decoded from', () => {
    // Object stream 10 takes its Length from object 5 in stream 11, whose DecodeParms is in-file stream 3, whose Length is stream 10. Reading object 2 decodes 11, which parses 3, which parses 10 while 11's resolution is in progress, so 10's Length cannot be resolved and 10 ends at the `endstream endobj` inside the string of object 1.
    const tens = '4 0 1 5 (ok) (abc endstream endobj\n)';
    const elevens = `5 0 2 3 ${String(tens.length)} (m2)`;
    const bodies: ReadonlyArray<readonly [number, string]> = [
      [10, `<</Type/ObjStm/N 2/First 8/Length 5 0 R>>\nstream\n${tens}\nendstream`],
      [11, `<</Type/ObjStm/N 2/First 8/DecodeParms[3 0 R]/Length ${String(elevens.length)}>>\nstream\n${elevens}\nendstream`],
      [3, '<</Length 10 0 R>>\nstream\nxyz\nendstream'],
      ...[20, 21, 22, 23].map(number => [number, `<</Type/ObjStm/N 1/First 5/Length 7>>\nstream\n${String(number + 10)} 0 (f)\nendstream`] as const),
    ];
    let text = '%PDF-1.7\n';
    const offsets = new Map<number, number>();
    for (const [number, body] of bodies) {
      offsets.set(number, text.length);
      text += `${String(number)} 0 obj\n${body}\nendobj\n`;
    }
    const file = (objectNumber: number): XrefEntry => ({ objectNumber, type: 'file', location: offsets.get(objectNumber) ?? 0, generation: 0 });
    const { store } = storeOfEntries(
      latin1Bytes(text),
      [
        compressed(1, 10, 1),
        compressed(2, 11, 1),
        file(3),
        compressed(4, 10, 0),
        compressed(5, 11, 0),
        file(10),
        file(11),
        ...[20, 21, 22, 23].flatMap(number => [file(number), compressed(number + 10, number, 0)]),
      ],
      { parsedObjectCacheBytes: 8000 },
    );
    store.resolve(2, 0);
    // Object 4 decodes the short stream 10, and streams 20 to 23 move it to the spare pool. Stream 10's object is parsed again when object 1 is read, now with its Length.
    store.resolve(4, 0);
    for (const number of [30, 31, 32, 33]) {
      store.resolve(number, 0);
    }
    expect(store.resolve(1, 0)).toStrictEqual(literal('abc endstream endobj\n'));
  });

  it('reads the DecodeParms a decode reads when it takes a stream from the spare pool instead of decoding it', () => {
    const { store, decodes, lookups } = countingStore(1_048_576);
    for (const number of [20, 22, 24, 26, 28, 21]) {
      store.resolve(number, 0);
    }
    // Five decodes, and a sixth lookup of object 7 for reading stream 10 from the spare pool.
    expect([decodes(), lookups()]).toStrictEqual([5, 6]);
  });

  it('reads a decode parameter given by reference when it takes a stream from the spare pool instead of decoding it, leaving what a fresh decode leaves', () => {
    const pdf = fiveStreams('flate', 0, 'first', 'columns');
    const { store, decodes, lookups } = countingStoreOf(pdf, 1_048_576);
    const sequence = [20, 22, 24, 26, 28, 21];
    const values = sequence.map(number => store.resolve(number, 0));
    // Five decodes, and a sixth lookup of object 7, the Columns, for reading stream 10 from the spare pool.
    expect([values, decodes(), lookups()]).toStrictEqual([['a1', 'b1', 'c1', 'd1', 'e1', 'a2'].map(text => literal(text)), 5, 6]);
    expect(countingStoreOf(pdf, 1_048_576).store.resolve(21, 0)).toStrictEqual(values.at(-1));
  });

  it('charges each decode that reading five streams in rotation costs to the operation, and stops at its budget', () => {
    const { used, decodes } = readInRotation(Number.MAX_SAFE_INTEGER);
    expect([decodes, readInRotation(used).used]).toStrictEqual([10, used]);
    expect(() => readInRotation(used - 1)).toThrow(ResourceLimitError);
    expect(() => readInRotation(used - 1)).toThrow(expect.objectContaining({ reason: 'max-processed-bytes' }));
  });

  it('keeps a split stream, its joined array and another object at their combined cache cost', () => {
    const payload = 'z204af03vR'.repeat(100);
    const pdf = buildPdf([
      {
        xref: 'classic',
        objects: [
          { number: 1, body: streamBody('', payload) },
          { number: 2, body: '(next)' },
        ],
      },
    ]);
    const cut = pdf.bytes.indexOf(0x7a) + 401;
    const source = new ByteSource([pdf.bytes.slice(0, cut), pdf.bytes.slice(cut)]);
    const context = contextOf(source, []);
    const chain = readSectionChain(source, { startxref: lastSection(pdf.sections), shift: 0 }, context);
    const index = ObjectIndex.fromSections(searchOrder(chain));
    const store = new ObjectStoreOutsideOperation(source, index, context);
    const cost = (number: number): number => {
      const object = inOperation(() => store.loadWithoutData(number));
      if (object === undefined) {
        throw new Error('missing fixture object');
      }
      return heapEstimate(syntaxLength(object.source));
    };
    const threshold = cost(1) + cost(2) + 128 + 2 * 256;
    const cached = (parsedObjectCacheBytes: number, join: boolean) =>
      inOperation(() => {
        const cache = new ObjectStoreOutsideOperation(source, index, { ...context, parsedObjectCacheBytes });
        const read = (): PdfObject | Uint8Array => {
          const stream = cache.resolve(1, 0);
          if (stream.kind !== 'stream') {
            throw new Error('expected a fixture stream');
          }
          return join ? cache.joinStream(stream.data) : stream;
        };
        const first = read();
        cache.resolve(2, 0);
        const second = read();
        return { reused: second === first, value: second };
      });
    expect([cached(threshold, false).reused, cached(threshold - 1, false).reused]).toStrictEqual([true, false]);
    const joinedThreshold = threshold + payload.length;
    expect([cached(joinedThreshold, true), cached(joinedThreshold - 1, true)]).toStrictEqual([
      { reused: true, value: latin1Bytes(payload) },
      { reused: false, value: latin1Bytes(payload) },
    ]);

    const joinAfterBothReads = (parsedObjectCacheBytes: number) =>
      inOperation(() => {
        const cache = new ObjectStoreOutsideOperation(source, index, { ...context, parsedObjectCacheBytes });
        const meter = currentMeter();
        const stream = cache.resolve(1, 0);
        const other = cache.resolve(2, 0);
        if (stream.kind !== 'stream') {
          throw new Error('expected a fixture stream');
        }
        const before = meter.used;
        const first = cache.joinStream(stream.data);
        const joinCharge = meter.used - before;
        const reread = cache.resolve(1, 0);
        if (reread.kind !== 'stream') {
          throw new Error('expected a fixture stream');
        }
        const beforeReread = meter.used;
        const second = cache.joinStream(reread.data);
        const reusedCharge = meter.used - beforeReread;
        return { first, second, joinCharge, reusedCharge, otherKept: cache.resolve(2, 0) === other };
      });
    const bytes = latin1Bytes(payload);
    const saved = { first: bytes, second: bytes, joinCharge: bytes.length, reusedCharge: 0 };
    expect(joinAfterBothReads(joinedThreshold)).toStrictEqual({ ...saved, otherKept: true });
    expect(joinAfterBothReads(joinedThreshold - 1)).toStrictEqual({ ...saved, otherKept: false });
  });

  it.each([
    { source: 'file', edit: 'replace' },
    { source: 'file', edit: 'delete' },
    { source: 'edit', edit: 'replace' },
    { source: 'edit', edit: 'delete' },
  ])('drops a joined stream from the $source when the edit is $edit', ({ source, edit }) => {
    const pdf = buildPdf([{ xref: 'classic', objects: [{ number: 1, body: streamBody('', 'abcdefg') }] }]);
    const cut = pdf.text.indexOf('abcdefg') + 3;
    const bytes = new ByteSource([pdf.bytes.subarray(0, cut), pdf.bytes.subarray(cut)]);
    const { store } = storeFrom(pdf.bytes, lastSection(pdf.sections), { source: bytes });
    const objects = new EditedObjects(store);
    const reference = pdfReference(1, 0);

    inOperation(() => {
      const stored = objects.resolve(1, 0);
      if (stored.kind !== 'stream' || isUint8Array(stored.data)) {
        throw new Error('expected a split stream');
      }
      if (source === 'edit') {
        objects.set(reference, stored);
      }
      const previous = objects.resolve(1, 0);
      if (previous.kind !== 'stream') {
        throw new Error('expected a stream');
      }
      const replacement = streamBytesFromSpans([latin1Bytes('78'), latin1Bytes('901')], 5);
      const joined = store.joinStream(previous.data);
      expect(joined).toStrictEqual(latin1Bytes('abcdefg'));
      const meter = currentMeter();
      const retainedBytes = (): number => {
        const before = meter.used;
        expect(store.joinStream(previous.data)).toStrictEqual(joined);
        return joined.byteLength - (meter.used - before);
      };
      const cachedBefore = retainedBytes();
      if (edit === 'replace') {
        objects.set(reference, { ...previous, data: replacement });
      } else {
        objects.delete(reference);
      }
      const current = objects.resolve(1, 0);
      const read = current.kind === 'stream' ? store.joinStream(current.data) : current;
      expect(read).toStrictEqual(edit === 'replace' ? latin1Bytes('78901') : { kind: 'null' });
      expect([cachedBefore, retainedBytes()]).toStrictEqual([7, 0]);
    });
  });

  it.each(['file', 'edit'] as const)('reuses the cache budget of a discarded join from the %s', origin => {
    const pdf = buildPdf([
      {
        xref: 'classic',
        objects: [
          { number: 1, body: streamBody('', 'abcdefg') },
          { number: 2, body: '(next)' },
        ],
      },
    ]);
    const cut = pdf.text.indexOf('abcdefg') + 3;
    const source = new ByteSource([pdf.bytes.subarray(0, cut), pdf.bytes.subarray(cut)]);
    const startxref = lastSection(pdf.sections);
    const { store: uncached } = storeFrom(pdf.bytes, startxref, { source });
    const costs = [1, 2].map(number => {
      const object = uncached.parse(number);
      if (object === undefined) {
        throw new Error('expected a fixture object');
      }
      return heapEstimate(syntaxLength(object.source));
    });
    const combined = costs.reduce((total, cost) => total + cost, streamDescriptorBytes(2));
    const check = (parsedObjectCacheBytes: number): boolean => {
      const { store } = storeFrom(pdf.bytes, startxref, { source, parsedObjectCacheBytes });
      return inOperation(() => {
        const objects = new EditedObjects(store);
        const reference = pdfReference(1, 0);
        const stored = store.resolve(1, 0);
        if (stored.kind !== 'stream') {
          throw new Error('expected a fixture stream');
        }
        if (origin === 'edit') {
          objects.set(reference, stored);
        }
        const previous = objects.resolve(1, 0);
        if (previous.kind !== 'stream') {
          throw new Error('expected a stream');
        }
        expect(store.joinStream(previous.data)).toStrictEqual(latin1Bytes('abcdefg'));
        objects.delete(reference);
        expect(store.resolve(2, 0)).toStrictEqual(literal('next'));
        return store.resolve(1, 0) === stored;
      });
    };
    expect([check(combined), check(combined - 1)]).toStrictEqual([true, false]);
  });

  it('drops a joined stream when its edit is undone', () => {
    const { store } = storeOf([{ number: 1, body: streamBody('', 'abcdefg') }]);
    const objects = new EditedObjects(store);
    const reference = pdfReference(1, 0);

    inOperation(() => {
      const saved = objects.fork();
      const original = objects.resolve(1, 0);
      if (original.kind !== 'stream') {
        throw new Error('expected a stream');
      }
      objects.set(reference, { ...original, data: streamBytesFromSpans([latin1Bytes('78'), latin1Bytes('901')], 5) });
      const edited = objects.resolve(1, 0);
      if (edited.kind !== 'stream') {
        throw new Error('expected an edited stream');
      }
      const meter = currentMeter();
      const retainedBytes = (): number => {
        const before = meter.used;
        expect(store.joinStream(edited.data)).toStrictEqual(latin1Bytes('78901'));
        return edited.data.byteLength - (meter.used - before);
      };
      retainedBytes();
      const cachedBefore = retainedBytes();
      objects.adopt(saved);
      expect(data(objects.resolve(1, 0))).toBe('abcdefg');
      expect([cachedBefore, retainedBytes()]).toStrictEqual([5, 0]);
    });
  });

  it.each(['replace', 'delete'])('drops a joined source stream when an adopted edit will %s it', edit => {
    const pdf = buildPdf([{ xref: 'classic', objects: [{ number: 1, body: streamBody('', 'abcdefg') }] }]);
    const cut = pdf.text.indexOf('abcdefg') + 3;
    const source = new ByteSource([pdf.bytes.subarray(0, cut), pdf.bytes.subarray(cut)]);
    const { store } = storeFrom(pdf.bytes, lastSection(pdf.sections), { source });
    const objects = new EditedObjects(store);
    const reference = pdfReference(1, 0);

    inOperation(() => {
      const older = objects.fork();
      const original = objects.resolve(1, 0);
      if (original.kind !== 'stream' || isUint8Array(original.data)) {
        throw new Error('expected a split stream');
      }
      if (edit === 'replace') {
        objects.set(reference, { ...original, data: latin1Bytes('78901') });
      } else {
        objects.delete(reference);
      }
      const newer = objects.fork();
      objects.adopt(older);
      expect(store.joinStream(original.data)).toStrictEqual(latin1Bytes('abcdefg'));
      const meter = currentMeter();
      const retainedBytes = (): number => {
        const before = meter.used;
        expect(store.joinStream(original.data)).toStrictEqual(latin1Bytes('abcdefg'));
        return original.data.byteLength - (meter.used - before);
      };
      const cachedBefore = retainedBytes();
      objects.adopt(newer);
      const current = objects.resolve(1, 0);
      expect(current.kind === 'stream' ? store.joinStream(current.data) : current).toStrictEqual(edit === 'replace' ? latin1Bytes('78901') : { kind: 'null' });
      expect([cachedBefore, retainedBytes()]).toStrictEqual([7, 0]);
      expect(store.resolve(1, 0)).toBe(original);
    });
  });

  it.each(['flate', 'none'] as const)('joins a split %s object stream only when it has no filter', encoding => {
    const pdf = fiveStreams(encoding);
    const objectNumber = 10;
    const start = pdf.text.indexOf('\nstream\n', pdf.offsets.get(objectNumber)) + '\nstream\n'.length;
    const cut = start + 3;
    const segmentedSource = new ByteSource([pdf.bytes.subarray(0, cut), pdf.bytes.subarray(cut)]);
    const contiguous = storeFrom(pdf.bytes, lastSection(pdf.sections)).store;
    const segmented = storeFrom(pdf.bytes, lastSection(pdf.sections), { source: segmentedSource }).store;
    const one = inOperation(() => ({ member: contiguous.resolve(20, 0), charged: currentMeter().used }));
    expect(one.member).toStrictEqual(literal('a1'));
    const encoded = contiguous.resolve(objectNumber, 0);
    if (encoded.kind !== 'stream') {
      throw new Error('expected an object stream');
    }
    expect(inOperation(() => ({ member: segmented.resolve(20, 0), charged: currentMeter().used }))).toStrictEqual({
      member: one.member,
      charged: one.charged + 128 + 2 * 256 + (encoding === 'none' ? encoded.data.byteLength : 0),
    });
    const stored = segmented.resolve(objectNumber, 0);
    if (stored.kind !== 'stream' || isUint8Array(stored.data)) {
      throw new Error('expected a split object stream');
    }
    inOperation(() => {
      expect(segmented.joinStream(stored.data)).toStrictEqual(encoded.data);
      expect(currentMeter().used).toBe(encoding === 'none' ? 0 : stored.data.byteLength);
    });
  });

  it('tells data that is a view of a segmented source from copied data without walking the segments on each read', () => {
    const pdf = fiveStreams('flate');
    let reads = 0;
    const segments = Array.from({ length: Math.ceil(pdf.bytes.length / 16) }, (_, index) => {
      const segment = pdf.bytes.slice(index * 16, index * 16 + 16);
      const { buffer } = segment;
      Object.defineProperty(segment, 'buffer', {
        get: () => {
          reads++;
          return buffer;
        },
      });
      return segment;
    });
    const { store } = storeFrom(pdf.bytes, lastSection(pdf.sections), { source: new ByteSource(segments), parsedObjectCacheBytes: 1_048_576 });
    // Members of the five Flate streams in rotation: from the fifth read on, every read moves one decoded stream into the spare pool. The first round may collect the segments' buffers once.
    const round = (index: number): void => {
      for (const stream of [10, 11, 12, 13, 14]) {
        store.resolve(2 * stream + (index % 2), 0);
      }
    };
    round(0);
    reads = 0;
    for (const index of [1, 2, 3]) {
      round(index);
    }
    expect(reads).toBe(0);
  });

  it('counts an object once when resolving it parses it again from inside its own parse', () => {
    // In-file stream 3 takes its Length from object 26 in stream 102, whose DecodeParms is object 23 in stream 101, whose DecodeParms is stream 3 again, so resolving 3 parses it a second time inside the first parse.
    const filler = Array.from({ length: 40 }, (_, index) => ({ number: 200 + index, body: `(filler ${String(index)})` }));
    const pdf = buildPdf([
      {
        xref: 'stream',
        objects: [{ number: 3, body: '<< /Length 26 0 R >>\nstream\nabc endstream xyz\nendstream' }, ...filler],
        objectStreams: [
          {
            number: 101,
            members: [
              { number: 23, body: '<< >>' },
              { number: 24, body: '(a)' },
            ],
            dictionary: '/DecodeParms 3 0 R',
          },
          {
            number: 102,
            members: [
              { number: 26, body: '17' },
              { number: 27, body: '(b)' },
            ],
            dictionary: '/DecodeParms 23 0 R',
          },
          ...[0, 1, 2, 3, 4].map(index => ({ number: 103 + index, members: [{ number: 30 + index, body: `(other ${String(index)})` }] })),
        ],
      },
    ]);
    const { store } = storeFrom(pdf.bytes, lastSection(pdf.sections), { parsedObjectCacheBytes: 4000 });
    for (let round = 0; round < 3; round++) {
      store.resolve(3, 0);
      // The fillers and five other object streams push everything else out of the cache.
      for (const { number } of filler) {
        store.resolve(number, 0);
      }
      for (let index = 0; index < 5; index++) {
        store.resolve(30 + index, 0);
      }
    }
    // Three fillers of 528 bytes each fit the budget, so the first is still cached after the other two.
    const first = store.resolve(200, 0);
    store.resolve(201, 0);
    store.resolve(202, 0);
    expect(store.resolve(200, 0)).toBe(first);
  });

  it('keeps an object that its own parse added again at its earlier place, so that it is evicted before the objects its parse read', () => {
    // Resolving in-file stream 3 reads its Length 26 from stream 102, whose DecodeParms 23 in stream 101 names stream 3 again, so the parse of 3 parses it a second time and adds it to the cache before 23 and 26.
    const pdf = buildPdf([
      {
        xref: 'stream',
        objects: [
          { number: 3, body: '<< /Length 26 0 R >>\nstream\nabc endstream xyz\nendstream' },
          { number: 200, body: '(filler)' },
        ],
        objectStreams: [
          {
            number: 101,
            members: [
              { number: 23, body: '<< >>' },
              { number: 24, body: '(a)' },
            ],
            dictionary: '/DecodeParms 3 0 R',
          },
          {
            number: 102,
            members: [
              { number: 26, body: '17' },
              { number: 27, body: '(b)' },
            ],
            dictionary: '/DecodeParms 23 0 R',
          },
        ],
      },
    ]);
    const parsed: Array<string> = [];
    const source = new ByteSource(pdf.bytes);
    const context = {
      ...contextOf(source, [], { parsedObjectCacheBytes: 1500 }),
      beforeRead: (read: SourceRead): undefined => {
        parsed.push(`${read.kind} ${String(read.objectNumber)}`);
      },
    };
    const chain = readSectionChain(source, { startxref: lastSection(pdf.sections), shift: 0 }, context);
    const store = new ObjectStore(source, ObjectIndex.fromSections(searchOrder(chain)), context);
    const reads = [3, 200, 3, 23, 26].map(number => {
      store.resolve(number, 0);
      return parsed.splice(0);
    });
    // Object 200 evicts 3 alone, the oldest; parsing 3 again then evicts 23, and 26 stays cached.
    expect(reads).toStrictEqual([
      ['object 3', 'object 26', 'object 102', 'object-stream 102', 'object 23', 'object 101', 'object-stream 101', 'object 3'],
      ['object 200'],
      ['object 3'],
      ['object 23'],
      [],
    ]);
  });

  it('refuses an object stream whose in-use entry has a generation other than 0', () => {
    const pdf = buildPdf([{ xref: 'stream', objects: [], objectStreams: [{ number: 5, members: [{ number: 2, body: '(member)' }] }] }]);
    const location = pdf.offsets.get(5) ?? 0;
    const entries = (generation: number): Array<XrefEntry> => [
      { objectNumber: 5, type: 'file', location, generation },
      { objectNumber: 2, type: 'compressed', location: 5, generation: 0 },
    ];
    // The header is rewritten to match the entry, at the same length, so only the object stream rule rejects it.
    const renumbered = latin1Bytes(pdf.text.replace('5 0 obj', '5 1 obj'));
    // ISO 32000-1:2008, 7.5.8.3, Table 18, type 2: "The generation number of the object stream shall be implicitly 0."
    const { store } = storeOfEntries(renumbered, entries(1));
    expect(() => store.resolve(2, 0)).toThrow(ParseError);
    expect(() => store.resolve(2, 0)).toThrow(/no in-file entry with generation 0/u);
    expect(storeOfEntries(pdf.bytes, entries(0)).store.resolve(2, 0)).toStrictEqual(literal('member'));
  });

  it.each([
    { entry: 'another object’s offset', objectNumber: 2, at: 1, generation: 0 },
    { entry: 'a generation its header does not have', objectNumber: 1, at: 1, generation: 1 },
  ])('refuses an object whose cross-reference entry gives $entry', ({ objectNumber, at, generation }) => {
    const pdf = buildPdf([
      {
        xref: 'classic',
        objects: [
          { number: 1, body: '(one)' },
          { number: 2, body: '(two)' },
        ],
      },
    ]);
    const location = pdf.offsets.get(at) ?? 0;
    const { store } = storeOfEntries(pdf.bytes, [{ objectNumber, type: 'file', location, generation }]);
    expect(() => store.parse(objectNumber)).toThrow(expect.objectContaining({ constructor: ParseError, offset: location }));
    const { store: matching } = storeOfEntries(pdf.bytes, [{ objectNumber: at, type: 'file', location, generation: 0 }]);
    expect(matching.parse(at)?.value).toStrictEqual(literal(at === 1 ? 'one' : 'two'));
  });

  it.each([
    { length: 'a negative integer', reference: '2 0 R', value: '-1' },
    { length: 'a real', reference: '2 0 R', value: '11.0' },
    { length: 'a name', reference: '2 0 R', value: '/Eleven' },
    { length: 'a reference naming another generation', reference: '2 1 R', value: '11' },
  ])('recovers a stream whose indirect Length is $length', ({ reference, value }) => {
    const { store, warnings } = storeOf([
      { number: 1, body: `<</Length ${reference}>>\nstream\nhello world\nendstream` },
      { number: 2, body: value },
    ]);
    expect([data(store.resolve(1, 0)), warnings.map(warning => warning.code)]).toStrictEqual(['hello world', ['stream-length-recovered']]);
  });

  it.each(['error', 'null'] as const)(
    'uses an indirect Length held in an object stream whatever generation it names, under the %s policy',
    generationMismatch => {
      const { store, warnings } = lengthsOfAnotherGeneration(generationMismatch);
      expect([data(store.resolve(1, 0)), warnings]).toStrictEqual(['hello world', []]);
    },
  );

  it.each(['error', 'null'] as const)(
    'does not use an indirect Length held in an object of the file that names another generation, under the %s policy',
    generationMismatch => {
      const { store, warnings } = lengthsOfAnotherGeneration(generationMismatch);
      expect([data(store.resolve(2, 0)), warnings.map(warning => [warning.code, warning.objectNumber])]).toStrictEqual([
        'hello world',
        [['stream-length-recovered', 2]],
      ]);
    },
  );

  it('reads an object stream whose Length is one of its own members as unresolvable', () => {
    const header = '%PDF-1.7\n';
    const bytes = latin1Bytes(`${header}5 0 obj\n<</Type/ObjStm/N 1/First 5/Length 2 0 R>>\nstream\n2 0 \n11\n\nendstream\nendobj\n`);
    const { store, warnings } = storeOfEntries(bytes, [
      { objectNumber: 5, type: 'file', location: header.length, generation: 0 },
      { objectNumber: 2, type: 'compressed', location: 5, generation: 0 },
    ]);
    // ISO 32000-1:2008, 7.5.7 forbids storing the Length of an object stream in an object stream, so resolving it would recurse into the stream being read.
    expect([store.resolve(2, 0), warnings.map(warning => warning.code)]).toStrictEqual([{ kind: 'integer', value: 11 }, ['stream-length-recovered']]);
  });

  it('reads an object stream whose Length is one of its own members as unresolvable when the stream is read before the member', () => {
    const header = '%PDF-1.7\n';
    const bytes = latin1Bytes(`${header}5 0 obj\n<</Type/ObjStm/N 1/First 5/Length 2 0 R>>\nstream\n2 0 \n11\n\nendstream\nendobj\n`);
    const { store, warnings } = storeOfEntries(bytes, [
      { objectNumber: 5, type: 'file', location: header.length, generation: 0 },
      { objectNumber: 2, type: 'compressed', location: 5, generation: 0 },
    ]);
    expect([data(store.resolve(5, 0)), warnings.map(warning => warning.code)]).toStrictEqual(['2 0 \n11\n', ['stream-length-recovered']]);
  });

  it('warns once per object number of a dangling reference, naming the generation it was first read with', () => {
    const { store, warnings } = storeOf([{ number: 1, body: '5' }]);
    for (const generation of [3, 0, 3, 1]) {
      expect(store.resolve(7, generation)).toStrictEqual({ kind: 'null' });
    }
    expect(warnings).toStrictEqual([{ code: 'dangling-reference', detail: 'reference 7 3 R has no in-use object and reads as null', objectNumber: 7 }]);
  });

  // Objects 2 to 1,025 are the first 1,024 object numbers read dangling, so each warns once; 1,026 is past them and warns at every read.
  it('warns once for each of the first 1,024 object numbers read dangling, and at every read for the object numbers after them', () => {
    const { store, warnings } = storeOf([{ number: 1, body: '5' }]);
    for (let objectNumber = 2; objectNumber <= 1026; objectNumber++) {
      store.resolve(objectNumber, 0);
    }
    for (const objectNumber of [2, 1025, 1026, 1026]) {
      store.resolve(objectNumber, 1);
    }
    const counts = Map.groupBy(warnings, warning => warning.objectNumber);
    expect([warnings.length, counts.get(2)?.length, counts.get(1025)?.length, counts.get(1026)?.length]).toStrictEqual([1027, 1, 1, 3]);
  });

  // Object stream 20 has a wrong checksum and holds 6, 7 and 9, object 5 is a stream whose Length is 7, and object stream 21, which holds 8, names the absent object 30 as its DecodeParms.
  // The dropped call reads two objects, the second of which comes to rest on what the first reported, and the call after it reads the second alone.
  describe.each([
    { caches: 'the default caches', options: {} },
    { caches: 'spare streams alone', options: { maxPinnedObjectStreamBytes: 0 } },
    { caches: 'only what the running operation holds', options: { maxPinnedObjectStreamBytes: 0, parsedObjectCacheBytes: 0 } },
  ])('a call whose warnings are dropped, with $caches', ({ options }) => {
    const pdf = buildPdf([
      {
        xref: 'stream',
        objects: [{ number: 5, body: '<</Length 7 0 R>>\nstream\nhello world\nendstream' }],
        objectStreams: [
          {
            number: 20,
            members: [
              { number: 6, body: '(six)' },
              { number: 7, body: '11' },
              { number: 9, body: '(nine)' },
            ],
            encoding: 'flate',
          },
          { number: 21, members: [{ number: 8, body: '(eight)' }], dictionary: '/DecodeParms 30 0 R' },
        ],
      },
    ]);
    const checksumEnd = pdf.text.indexOf('\nendstream', pdf.text.indexOf('20 0 obj')) - 1;
    pdf.bytes[checksumEnd] = (pdf.bytes[checksumEnd] ?? 0) ^ 1;

    it.each([
      { read: 'another member of a damaged object stream', first: 6, second: 9, code: 'flate-checksum-mismatch' },
      { read: 'a stream whose Length is another member of a damaged object stream', first: 6, second: 5, code: 'flate-checksum-mismatch' },
      { read: 'a member of an object stream decoded with an absent object', first: 30, second: 8, code: 'dangling-reference' },
    ])('has the damage reported again by the next read of $read', ({ first, second, code }) => {
      const { store, warnings } = storeFrom(pdf.bytes, lastSection(pdf.sections), options);
      const reported = inOperation(() => {
        const end = store.beginCall();
        store.resolve(first, 0);
        store.resolve(second, 0);
        end('drop');
        return [warnings.splice(0), [store.resolve(second, 0).kind], warnings].map(list => list.length);
      });
      expect([reported, warnings.map(warning => warning.code)]).toStrictEqual([[1, 1, 1], [code]]);
    });

    it('has the damage a call inside it reported and kept reported again', () => {
      const { store, warnings } = storeFrom(pdf.bytes, lastSection(pdf.sections), options);
      inOperation(() => {
        const endOuter = store.beginCall();
        const endInner = store.beginCall();
        store.resolve(6, 0);
        endInner('keep');
        store.resolve(9, 0);
        endOuter('drop');
        store.resolve(9, 0);
      });
      expect(warnings.map(warning => warning.code)).toStrictEqual(['flate-checksum-mismatch', 'flate-checksum-mismatch']);
    });

    it('keeps what it read of an object stream whose damage an earlier call reported', () => {
      const { store, warnings } = storeFrom(pdf.bytes, lastSection(pdf.sections), options);
      const [before, after] = inOperation(() => {
        const endEarlier = store.beginCall();
        store.resolve(6, 0);
        endEarlier('keep');
        const end = store.beginCall();
        const read = store.resolve(9, 0);
        end('drop');
        return [read, store.resolve(9, 0)];
      });
      expect([after === before, warnings.map(warning => warning.code)]).toStrictEqual([true, ['flate-checksum-mismatch']]);
    });
  });

  it('reads a compressed object under another generation as null when asked to', () => {
    const pdf = buildPdf([{ xref: 'stream', objects: [], objectStreams: [{ number: 5, members: [{ number: 3, body: '(member)' }] }] }]);
    const { store, warnings } = storeFrom(pdf.bytes, lastSection(pdf.sections), { generationMismatch: 'null' });
    expect([store.resolve(3, 1), warnings.map(warning => [warning.code, warning.objectNumber])]).toStrictEqual([
      { kind: 'null' },
      [['generation-mismatch', 3]],
    ]);
  });

  it('notes duplicate keys in in-file and compressed objects and marks the compressed source unclean', () => {
    const pdf = buildPdf([
      {
        xref: 'stream',
        objects: [
          { number: 1, body: '<</A 1/A 2>>' },
          { number: 2, body: '<</A 1/B 2>>' },
        ],
        objectStreams: [
          {
            number: 5,
            members: [
              { number: 3, body: '<</C 1/C 2>>' },
              { number: 4, body: '<</C 1/D 2>>' },
            ],
          },
        ],
      },
    ]);
    const { store } = storeFrom(pdf.bytes, lastSection(pdf.sections));
    const clean = [1, 2, 3, 4].map(number => {
      const source = store.load(number)?.source;
      return source?.kind === 'compressed' ? source.clean : 'in file';
    });
    // ISO 32000-1:2008, 7.3.7: "Multiple entries in the same dictionary shall not have the same key."
    expect([[1, 2, 3, 4].map(number => store.hasDuplicateKeys(number)), clean]).toStrictEqual([
      [true, false, true, false],
      ['in file', 'in file', false, true],
    ]);
  });

  // An object past whose first 1,024 warnings a key repeats, read from one segment and from segments too small to hold it, which a parse reads again over the segments.
  it.each([
    { label: 'one segment', segments: 1 },
    { label: 'segments of 64 bytes', segments: 64 },
  ])('notes a duplicate key and reports every warning after the first 1,024 of an object ($label)', ({ segments }) => {
    const pdf = buildPdf([{ xref: 'classic', objects: [{ number: 1, body: `<</X [${'/# '.repeat(1100)}] /A 1 /A 2>>` }] }]);
    const source =
      segments === 1
        ? undefined
        : new ByteSource(Array.from({ length: Math.ceil(pdf.bytes.length / 64) }, (_, index) => pdf.bytes.subarray(index * 64, index * 64 + 64)));
    const { store, warnings } = storeFrom(pdf.bytes, lastSection(pdf.sections), source === undefined ? {} : { source });
    store.load(1);
    expect([
      store.hasDuplicateKeys(1),
      warnings.length,
      warnings.filter(warning => warning.code === 'malformed-name-escape').length,
      warnings.at(-1)?.code,
    ]).toStrictEqual([true, 1101, 1100, 'duplicate-key']);
  });
});

// Object streams 1 + 3k for k below n, each holding the string `(head k)` as object 2 + 3k and an empty dictionary as object 3 + 3k; every stream but the last takes the next stream's dictionary as its DecodeParms, so reading object 2 decodes all n streams, each inside the decode of the one before.
const decodeParmsChain = (n: number, encoding: 'none' | 'flate' = 'none'): TestPdf =>
  buildPdf([
    {
      xref: 'stream',
      objects: [],
      objectStreams: Array.from({ length: n }, (_, k) => ({
        number: 1 + 3 * k,
        encoding,
        members: [
          { number: 2 + 3 * k, body: `(head ${String(k)})` },
          { number: 3 + 3 * k, body: '<< >>' },
        ],
        dictionary: k < n - 1 ? `/DecodeParms ${String(6 + 3 * k)} 0 R` : '',
      })),
    },
  ]);

const splitDecodeParmsChain = (count: number): ObjectStore => {
  const pdf = decodeParmsChain(count, 'flate');
  const cut = pdf.text.indexOf('\nstream\n') + '\nstream\n'.length + 3;
  const source = new ByteSource([pdf.bytes.subarray(0, cut), pdf.bytes.subarray(cut)]);
  return storeFrom(pdf.bytes, lastSection(pdf.sections), { source }).store;
};

// In-file streams 1 to n: every stream but the last takes the next stream object as its Length, which is not an integer, so reading object 1 parses all n streams, each inside the parse of the one before, and recovers every Length but the last.
const lengthChain = (n: number): ReadonlyArray<TestObject> =>
  Array.from({ length: n }, (_, k) => ({
    number: k + 1,
    body: k < n - 1 ? `<</Length ${String(k + 2)} 0 R>>\nstream\nq ${String(k)}\nendstream` : '<</Length 3>>\nstream\nq Q\nendstream',
  }));

// In-file streams 1 + 3k for k below n, each taking its Length from object 3 + 3k, the integer 3 held by object stream 2 + 3k, whose DecodeParms is the next in-file stream; so each level parses a stream and decodes an object stream inside the parse of the level before.
// With `tail`, the last object stream's DecodeParms is an in-file dictionary, which one more parse reads.
const mixedChain = (n: number, tail: boolean): TestPdf =>
  buildPdf([
    {
      xref: 'stream',
      objects: [
        ...Array.from({ length: n }, (_, k) => ({ number: 1 + 3 * k, body: `<</Length ${String(3 + 3 * k)} 0 R>>\nstream\nq ${String(k)}\nendstream` })),
        { number: 3 * n + 1, body: '<< >>' },
      ],
      objectStreams: Array.from({ length: n }, (_, k) => ({
        number: 2 + 3 * k,
        members: [{ number: 3 + 3 * k, body: String(`q ${String(k)}`.length) }],
        dictionary: k < n - 1 || tail ? `/DecodeParms ${String(4 + 3 * k)} 0 R` : '',
      })),
    },
  ]);

const depthExceeded: unknown = expect.objectContaining({ name: 'ResourceLimitError', reason: 'stream-resolution-depth' });

// A catalog and an empty page tree, and Flate object streams 10 + k each holding one member 20 + k, a literal string of letter k, whose decoded data is `dataLengths[k]` bytes: the 5-byte header naming member 20 + k at offset 0, a newline, the string and a newline.
const pinnedStreams = (dataLengths: ReadonlyArray<number>): TestPdf =>
  buildPdf([
    {
      xref: 'stream',
      trailer: '/Root 1 0 R',
      objects: [
        { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
        { number: 2, body: '<</Type/Pages/Kids[]/Count 0>>' },
      ],
      objectStreams: dataLengths.map((length, k) => ({
        number: 10 + k,
        members: [{ number: 20 + k, body: `(${String.fromCodePoint(0x61 + k).repeat(length - 9)})` }],
        encoding: 'flate' as const,
      })),
    },
  ]);

// The object streams decoded while members `members` are read in turn from a document loaded with `options` and no caches, and the members' string bytes.
const pinnedReads = (pdf: TestPdf, members: ReadonlyArray<number>, options: LoadOptions = {}) => {
  const decoded: Array<number> = [];
  const document = loadDocument(pdf.bytes, {
    ...options,
    parsedObjectCacheBytes: 0,
    beforeRead: read => {
      if (read.kind === 'object-stream') {
        decoded.push(read.objectNumber);
      }
    },
  });
  const values = members.map(number => {
    const value = document.get(pdfReference(number, 0));
    return value.kind === 'string' ? new TextDecoder().decode(value.bytes) : value;
  });
  return { decoded, values };
};

describe('pinned object streams', () => {
  // Streams 10 and 12 decode to 100 bytes and stream 11 to 300, so with one member each they cost 320 + 100 + 64 = 484, 684 and 484: 1,652 together.
  const threeStreams = pinnedStreams([100, 300, 100]);
  const strings = ['a'.repeat(91), 'b'.repeat(291), 'c'.repeat(91), 'b'.repeat(291), 'a'.repeat(91)];

  it.each([
    ['the default', {}, [10, 11, 12]],
    ['a bound of their combined cost', { maxPinnedObjectStreamBytes: 1652 }, [10, 11, 12]],
    // At 1,651, decoding stream 12 moves stream 10, read least recently, out of the pinned ones, and no more: stream 11, though larger, is read again without a decode. Reading stream 10 again decodes it and moves 12 out.
    ['a bound one byte under it', { maxPinnedObjectStreamBytes: 1651 }, [10, 11, 12, 10]],
  ])('keeps the object streams read last decoded while they fit %s, dropping the least recently read first', (_, options, decoded) => {
    expect(pinnedReads(threeStreams, [20, 21, 22, 21, 20], options)).toStrictEqual({ decoded, values: strings });
  });

  it('defaults the bound to four streams of maxDecodedBytes of data and maxObjectStreamMembers members each', () => {
    // Four streams of one member that decode to exactly maxDecodedBytes cost 320 + 400 + 64 each, so the default bound holds all four and one byte less does not.
    const fourStreams = pinnedStreams([400, 400, 400, 400]);
    const options = { maxDecodedBytes: 400, maxObjectStreamMembers: 1 };
    const sequence = [20, 21, 22, 23, 20];
    expect([
      pinnedReads(fourStreams, sequence, options).decoded,
      pinnedReads(fourStreams, sequence, { ...options, maxPinnedObjectStreamBytes: 4 * (320 + 400 + 64) - 1 }).decoded,
    ]).toStrictEqual([
      [10, 11, 12, 13],
      [10, 11, 12, 13, 10],
    ]);
  });

  it('pins a stream that costs the bound alone and none that costs one byte more, which a later operation decodes again', () => {
    // Stream 10 costs 320 + 100 + 64 = 484. Each read is an operation of its own, and reading object 1 between them takes member 20 out of the cache of parsed objects.
    const pdf = pinnedStreams([100]);
    expect([
      pinnedReads(pdf, [20, 1, 20], { maxPinnedObjectStreamBytes: 484 }).decoded,
      pinnedReads(pdf, [20, 1, 20], { maxPinnedObjectStreamBytes: 483 }).decoded,
    ]).toStrictEqual([[10], [10, 10]]);
  });

  it('pins no stream between operations at a bound of 0, and holds the stream read last for the rest of the running operation', () => {
    const pdf = pinnedStreams([100, 300]);
    const decodes = (operations: ReadonlyArray<ReadonlyArray<number>>): number => {
      const { store, decodes: count } = countingStoreOf(pdf, 0, 0);
      for (const sequence of operations) {
        inOperation(() => {
          for (const number of sequence) {
            store.objectStream(number);
          }
        });
      }
      return count();
    };
    expect([decodes([[10, 10]]), decodes([[10], [10]]), decodes([[10, 11, 10]]), decodes([[10, 10, 11, 11]])]).toStrictEqual([1, 2, 3, 2]);
  });

  it('leaves the pinned streams in place when it reads a stream that alone costs more than the bound', () => {
    // Streams 10 and 11 cost 484 each and fit a bound of 1,000 together; stream 12 costs 320 + 3,000 + 64 = 3,384, and each read is an operation of its own.
    expect(pinnedReads(pinnedStreams([100, 100, 3000]), [20, 21, 22, 20, 21, 22], { maxPinnedObjectStreamBytes: 1000 }).decoded).toStrictEqual([
      10, 11, 12, 12,
    ]);
  });

  it('offers a stream that alone costs more than the bound to the spare pool, which serves it to a later operation when it fits', () => {
    const pdf = pinnedStreams([100, 100, 3000]);
    const decodes = (parsedObjectCacheBytes: number): number => {
      const { store, decodes: count } = countingStoreOf(pdf, parsedObjectCacheBytes, 1000);
      for (const number of [12, 12]) {
        inOperation(() => store.objectStream(number));
      }
      return count();
    };
    // Stream 12 costs 3,384, which a spare pool of 3,384 bytes holds and one of 3,383 does not.
    expect([decodes(3384), decodes(3383)]).toStrictEqual([1, 2]);
  });

  it('holds a stream that alone costs more than the bound across the entries of a budget, and decodes it again outside them', () => {
    const pdf = pinnedStreams([100]);
    const decodes = (inBudget: boolean): ReadonlyArray<number> => {
      const decoded: Array<number> = [];
      const document = loadDocument(pdf.bytes, {
        parsedObjectCacheBytes: 0,
        maxPinnedObjectStreamBytes: 0,
        beforeRead: read => {
          if (read.kind === 'object-stream') {
            decoded.push(read.objectNumber);
          }
        },
      });
      const budget = createBudget([document]);
      const read = (number: number): void => {
        if (inBudget) {
          budget.run(() => document.get(pdfReference(number, 0)));
        } else {
          document.get(pdfReference(number, 0));
        }
      };
      for (const number of [20, 1, 20]) {
        read(number);
      }
      return decoded;
    };
    expect([decodes(true), decodes(false)]).toStrictEqual([[10], [10, 10]]);
  });

  it('moves a stream that leaves the pinned ones by its cost to the spare pool, which serves it without decoding it again', () => {
    const pdf = pinnedStreams([100, 300]);
    const decodes = (parsedObjectCacheBytes: number): number => {
      // Streams 10 and 11 cost 484 and 684, each within a bound of 1,000 and 1,168 together, so reading stream 11 moves stream 10 out of the pinned ones.
      const { store, decodes: count } = countingStoreOf(pdf, parsedObjectCacheBytes, 1000);
      inOperation(() => {
        for (const number of [10, 11, 10]) {
          store.objectStream(number);
        }
      });
      return count();
    };
    // Stream 10 costs 484, which a spare pool of 484 bytes holds and one of 483 does not.
    expect([decodes(484), decodes(483)]).toStrictEqual([2, 3]);
  });

  it('loads with the largest maxDecodedBytes, whose default bound is not a safe integer before it is capped', () => {
    expect(pinnedReads(threeStreams, [20], { maxDecodedBytes: Number.MAX_SAFE_INTEGER })).toStrictEqual({ decoded: [10], values: [strings[0]] });
  });

  it.each([-1, 0.5, Number.MAX_SAFE_INTEGER + 1])('refuses a bound of %d, which is not a non-negative safe integer', bound => {
    expect(() => loadDocument(threeStreams.bytes, { maxPinnedObjectStreamBytes: bound })).toThrow(InvalidArgumentError);
    expect(() => loadDocument(threeStreams.bytes, { maxPinnedObjectStreamBytes: bound })).toThrow(/maxPinnedObjectStreamBytes/u);
  });
});

// The objects parsed while each operation in turn reads the objects it lists, from a store over `pdf` whose cache of parsed objects costs at most `parsedObjectCacheBytes`.
const parses = (
  pdf: TestPdf,
  parsedObjectCacheBytes: number,
  operations: ReadonlyArray<ReadonlyArray<number>>,
  source = new ByteSource(pdf.bytes),
): ReadonlyArray<number> => {
  const parsed: Array<number> = [];
  const context = {
    ...contextOf(source, [], { parsedObjectCacheBytes }),
    beforeRead: (read: SourceRead): undefined => {
      if (read.kind === 'object') {
        parsed.push(read.objectNumber);
      }
    },
  };
  const chain = readSectionChain(source, { startxref: lastSection(pdf.sections), shift: 0 }, context);
  const store = new ObjectStore(source, ObjectIndex.fromSections(searchOrder(chain)), context);
  for (const sequence of operations) {
    inOperation(() => {
      for (const number of sequence) {
        store.resolve(number, 0);
      }
    });
  }
  return parsed;
};

describe('the budget of parsed objects', () => {
  // The syntax of objects 1 and 3 is a string of 12 bytes, which costs 40 × 12 + 128 = 608, and that of object 2 one of 3 bytes, which costs 248.
  const strings = buildPdf([
    {
      xref: 'classic',
      objects: [
        { number: 1, body: `(${'a'.repeat(10)})` },
        { number: 2, body: '(b)' },
        { number: 3, body: `(${'c'.repeat(10)})` },
      ],
    },
  ]);

  it('keeps between operations an object that costs the budget, and one that costs one byte more only for the operation that read it', () => {
    expect([parses(strings, 608, [[1], [1]]), parses(strings, 607, [[1], [1]]), parses(strings, 607, [[1, 1]])]).toStrictEqual([[1], [1, 1], [1]]);
  });

  it('leaves the cached objects in place when it reads an object that alone costs more than the budget', () => {
    // At 608, object 1 fits and evicts object 2, since both cost 856; at 607 it is not cached and object 2 stays.
    expect([parses(strings, 608, [[2], [1], [2]]), parses(strings, 607, [[2], [1], [2]])]).toStrictEqual([
      [2, 1, 2],
      [2, 1],
    ]);
  });

  it('holds for the running operation the object read last of those that alone cost more than the budget', () => {
    expect([parses(strings, 607, [[1, 3, 1]]), parses(strings, 607, [[1, 1, 3, 3]])]).toStrictEqual([
      [1, 3, 1],
      [1, 3],
    ]);
  });

  it('keeps nothing between operations at a budget of 0', () => {
    expect(parses(strings, 0, [[2, 2], [2]])).toStrictEqual([2, 2]);
  });

  it('keeps the cache within its budget after a parse nested in an object’s own parse adds the object again', () => {
    // Resolving in-file stream 3 reads its Length 26 from stream 102, whose DecodeParms 23 in stream 101 names stream 3 again, so the parse of 3 parses it a second time, finding its data's end from the endstream keywords, and adds it to the cache before 23 and 26.
    const pdf = buildPdf([
      {
        xref: 'stream',
        objects: [{ number: 3, body: '<< /Length 26 0 R >>\nstream\nabc endstream xyz\nendstream' }],
        objectStreams: [
          { number: 101, members: [{ number: 23, body: '<< >>' }], dictionary: '/DecodeParms 3 0 R' },
          { number: 102, members: [{ number: 26, body: '18' }], dictionary: '/DecodeParms 23 0 R' },
        ],
      },
    ]);
    // The inner copy's data ends before the end-of-line marker that precedes the second endstream keyword, and the outer copy's 18 bytes take it in, so a segment boundary at that marker leaves the inner copy's data in one segment, a view that costs nothing, and splits the outer copy's across two, which cost 128 + 2 × 256 = 640. The first x in the file starts xyz.
    const cut = pdf.bytes.indexOf(0x78) + 3;
    const reads = (budget: number): ReadonlyArray<number> =>
      parses(pdf, budget, [[3], [26, 23]], new ByteSource([pdf.bytes.subarray(0, cut), pdf.bytes.subarray(cut)]));
    // Object 3's 20-byte dictionary costs 928, so its copies cost 928 and 1,568, and 23 and 26 cost 328 and 208: 2,104 once the outer copy replaces the inner one at its place, the oldest. One byte less evicts 23, the oldest object after 3, which the later operation then parses again.
    expect([reads(2104), reads(2103)]).toStrictEqual([
      [3, 26, 102, 23, 101, 3],
      [3, 26, 102, 23, 101, 3, 23],
    ]);
    // The outer copy costs 1,568, which a budget of that cost caches in place of the inner copy and one byte less holds only for the operation, so the later operation parses 3 again.
    const twice = (budget: number): ReadonlyArray<number> =>
      parses(pdf, budget, [[3], [3]], new ByteSource([pdf.bytes.subarray(0, cut), pdf.bytes.subarray(cut)]));
    expect([twice(1568), twice(1567)]).toStrictEqual([
      [3, 26, 102, 23, 101, 3],
      [3, 26, 102, 23, 101, 3, 3],
    ]);
  });

  it('serves the cached copy of an object, not the one held for the operation, after a parse nested in its own parse found it too large to cache', () => {
    // As above, the parse of in-file stream 3 parses it again through its Length 26 in stream 102 and DecodeParms 23 in stream 101, and the inner copy's data runs to the endstream keyword, taking in the four spaces the 3 bytes of the outer copy leave out.
    const pdf = buildPdf([
      {
        xref: 'stream',
        objects: [
          { number: 3, body: '<< /Length 26 0 R >>\nstream\nxyz    \nendstream' },
          { number: 7, body: '(an ordinary cache entry)' },
        ],
        objectStreams: [
          { number: 101, members: [{ number: 23, body: '<< >>' }], dictionary: '/DecodeParms 3 0 R' },
          { number: 102, members: [{ number: 26, body: '3' }], dictionary: '/DecodeParms 23 0 R' },
        ],
      },
    ]);
    // A segment boundary after xyz leaves the outer copy's data in one segment, a view that costs nothing, and splits the inner copy's across two, so the inner copy costs 928 + 640 = 1,568, more than the budget, and is held, while the outer copy costs 928 and is cached. The first x in the file starts xyz.
    const cut = pdf.bytes.indexOf(0x78) + 3;
    const source = new ByteSource([pdf.bytes.subarray(0, cut), pdf.bytes.subarray(cut)]);
    const context = contextOf(source, [], { parsedObjectCacheBytes: 1300 });
    const chain = readSectionChain(source, { startxref: lastSection(pdf.sections), shift: 0 }, context);
    const store = new ObjectStore(source, ObjectIndex.fromSections(searchOrder(chain)), context);
    // Object 7 costs 40 × 25 + 128 = 1,128, so reading it evicts the cached copy of 3 before 3 is read again.
    const read = (): ReadonlyArray<string> =>
      inOperation(() => {
        const first = data(store.resolve(3, 0));
        store.resolve(7, 0);
        return [first, data(store.resolve(3, 0))];
      });
    expect([read(), read()]).toStrictEqual([
      ['xyz', 'xyz'],
      ['xyz', 'xyz'],
    ]);
  });
});

describe('nested resolution', () => {
  // The self-reference reads the stream object again before naming its own member, which at a cache budget of 0 parses it again inside its own decode.
  it.each([0, 1_048_576])('refuses an object stream whose DecodeParms names the stream itself and then its own member, at a cache budget of %i', budget => {
    const pdf = buildPdf([
      {
        xref: 'stream',
        objects: [{ number: 1, body: 'null' }],
        objectStreams: [{ number: 10, members: [{ number: 20, body: '<< >>' }], dictionary: '/DecodeParms [1 0 R 10 0 R 20 0 R]' }],
      },
    ]);
    const { store } = storeFrom(pdf.bytes, lastSection(pdf.sections), { parsedObjectCacheBytes: budget });
    const error = { constructor: ParseError, message: 'cyclic dependency while decoding object stream 10', offset: pdf.offsets.get(10) };
    for (let attempt = 0; attempt < 2; attempt++) {
      expect(() => store.resolve(20, 0)).toThrow(expect.objectContaining(error));
    }
  });

  it('counts nested object-stream decodes when the first encoded stream spans two segments', () => {
    expect(splitDecodeParmsChain(32).resolve(2, 0)).toStrictEqual(literal('head 0'));
    const over = () => splitDecodeParmsChain(33).resolve(2, 0);
    expect(over).toThrow(ResourceLimitError);
    expect(over).toThrow(depthExceeded);
  });

  it.each([0, 1_048_576])('reads a member behind 32 object streams, each decoded inside the decode of the one before, at a cache budget of %i', budget => {
    const pdf = decodeParmsChain(32);
    const { store } = storeFrom(pdf.bytes, lastSection(pdf.sections), { parsedObjectCacheBytes: budget });
    expect(store.resolve(2, 0)).toStrictEqual(literal('head 0'));
  });

  it.each([
    [33, 0],
    [33, 1_048_576],
    [2000, 0],
    [2000, 1_048_576],
  ])('refuses a member behind %i object streams, each decoded inside the decode of the one before, at a cache budget of %i', (n, budget) => {
    const pdf = decodeParmsChain(n);
    const { store } = storeFrom(pdf.bytes, lastSection(pdf.sections), { parsedObjectCacheBytes: budget });
    expect(() => store.resolve(2, 0)).toThrow(ResourceLimitError);
    expect(() => store.resolve(2, 0)).toThrow(depthExceeded);
  });

  it.each([0, 1_048_576])(
    'reads a stream at the head of 32 streams, each parsed inside the parse of the one before for its Length, at a cache budget of %i',
    budget => {
      const { store, warnings } = storeOf(lengthChain(32), { parsedObjectCacheBytes: budget });
      expect([data(store.resolve(1, 0)), warnings.map(warning => warning.code)]).toStrictEqual([
        'q 0',
        Array.from({ length: 31 }, () => 'stream-length-recovered'),
      ]);
    },
  );

  it.each([
    [33, 0],
    [33, 1_048_576],
    [1000, 0],
    [1000, 1_048_576],
  ])('refuses a stream at the head of %i streams, each parsed inside the parse of the one before for its Length, at a cache budget of %i', (n, budget) => {
    const { store } = storeOf(lengthChain(n), { parsedObjectCacheBytes: budget });
    expect(() => store.resolve(1, 0)).toThrow(ResourceLimitError);
    expect(() => store.resolve(1, 0)).toThrow(depthExceeded);
  });

  it('counts parses and decodes nested in each other against one limit', () => {
    const at = mixedChain(16, false);
    expect(data(storeFrom(at.bytes, lastSection(at.sections)).store.resolve(1, 0))).toBe('q 0');
    const past = mixedChain(16, true);
    expect(() => storeFrom(past.bytes, lastSection(past.sections)).store.resolve(1, 0)).toThrow(depthExceeded);
  });

  // The limit counts resolution in progress, not the length of a chain, so a read that finds the rest of the chain cached nests only as deep as what it parses.
  it('reads the head of a 33-stream Length chain once the stream after it is cached, after a refused read of it', () => {
    const { store } = storeOf(lengthChain(33));
    expect(() => store.resolve(1, 0)).toThrow(depthExceeded);
    expect(data(store.resolve(2, 0))).toBe('q 1');
    expect(data(store.resolve(1, 0))).toBe('q 0');
  });

  // Each decode ends before the next begins, so none of them is nested in another, however many there are.
  it('reads members of 40 object streams one after another', () => {
    const pdf = buildPdf([
      {
        xref: 'stream',
        objects: [],
        objectStreams: Array.from({ length: 40 }, (_, k) => ({ number: 1 + 2 * k, members: [{ number: 2 + 2 * k, body: `(member ${String(k)})` }] })),
      },
    ]);
    const { store } = storeFrom(pdf.bytes, lastSection(pdf.sections));
    const numbers = Array.from({ length: 40 }, (_, k) => 2 + 2 * k);
    expect(numbers.map(number => store.resolve(number, 0))).toStrictEqual(numbers.map((_, k) => literal(`member ${String(k)}`)));
  });
});

describe('properties', () => {
  // Six object streams of two members each, so that four decoded streams cannot hold them all.
  const pdf = buildPdf([
    {
      xref: 'stream',
      objects: [
        { number: 1, body: '<</Kind/InFile/N 1>>' },
        { number: 2, body: '[1 2 (three)]' },
      ],
      objectStreams: [0, 1, 2, 3, 4, 5].map(index => ({
        number: 10 + index,
        members: [
          { number: 20 + 2 * index, body: `<</Stream ${String(index)}/First true>>` },
          { number: 21 + 2 * index, body: `(member ${String(index)})` },
        ],
      })),
    },
  ]);
  const numbers = [1, 2, ...Array.from({ length: 12 }, (_, index) => 20 + index)];

  it('resolves every object to the same value whatever the cache budget and access order', async () => {
    const unbounded = storeFrom(pdf.bytes, lastSection(pdf.sections), { parsedObjectCacheBytes: Number.MAX_SAFE_INTEGER }).store;
    await fc.assert(
      fc.property(
        fc.oneof(fc.integer({ min: 0, max: 4000 }), fc.integer({ min: 0, max: 1_048_576 })),
        fc.array(fc.constantFrom(...numbers), { minLength: 1, maxLength: 40 }),
        (budget, sequence) => {
          const { store } = storeFrom(pdf.bytes, lastSection(pdf.sections), { parsedObjectCacheBytes: budget });
          expect(sequence.map(number => store.resolve(number, 0))).toStrictEqual(sequence.map(number => unbounded.resolve(number, 0)));
        },
      ),
    );
  });
});

// Whether object 2, the first of two members of an object stream, is regularly written after the text of the file is changed as given, and whether the change keeps the file's length.
const changed = (from: string, to: string): Array<boolean> => {
  const pdf = buildPdf([
    {
      xref: 'stream',
      objects: [],
      objectStreams: [
        {
          number: 4,
          members: [
            { number: 2, body: '[1]' },
            { number: 3, body: '[2]' },
          ],
        },
      ],
    },
  ]);
  const bytes = latin1Bytes(pdf.text.replace(from, to));
  const { store } = storeFrom(bytes, lastSection(pdf.sections));
  return [store.spelling(2).regular, bytes.length === pdf.bytes.length && pdf.text.includes(from)];
};

// Whether the store of the objects given reads each of the numbers given as regularly written, after resolving them.
const regular = (objects: ReadonlyArray<TestObject>, numbers: ReadonlyArray<number>): Array<boolean> => {
  const { store } = storeOf(objects);
  for (const number of numbers) {
    store.resolve(number, 0);
  }
  return numbers.map(number => store.spelling(number).regular);
};

// The bytes an operation is charged for what it runs.
const used = (run: () => void): number =>
  withOperation([], { maxProcessedBytes: 1_000_000, maxImageBytes: Number.MAX_SAFE_INTEGER }, () => {
    run();
    return currentMeter().used;
  });

// A stream, object 1, whose Length is object 2, a member of object stream 4 with the value given.
const lengthInObjectStream = (length: string, from = '', to = ''): TestPdf => {
  const pdf = buildPdf([
    {
      xref: 'stream',
      objects: [{ number: 1, body: '<</Length 2 0 R>>\nstream\nabc\nendstream' }],
      objectStreams: [{ number: 4, members: [{ number: 2, body: length }] }],
    },
  ]);
  return { ...pdf, bytes: latin1Bytes(pdf.text.replace(from, to)) };
};

// Whether the store of such a file reads the stream, object 1, as regularly written.
const lengthRegular = (pdf: TestPdf): boolean => storeFrom(pdf.bytes, lastSection(pdf.sections)).store.spelling(1).regular;

// What reading members of the five streams costs after the reads given, with the spelling of every object asked in between or not: the bytes charged and the streams decoded.
const afterSpelling = (parsedObjectCacheBytes: number, ask: boolean): ReadonlyArray<number> => {
  const { store, decodes } = countingStore(parsedObjectCacheBytes, 'flate');
  const resolve = (number: number): PdfObject => ObjectStoreOutsideOperation.prototype.resolve.call(store, number, 0);
  return withOperation([], { maxProcessedBytes: 10_000_000, maxImageBytes: Number.MAX_SAFE_INTEGER }, () => {
    for (const number of [20, 22, 24, 26, 28, 21, 1]) {
      resolve(number);
    }
    if (ask) {
      const decoded = new Map<number, DecodedObjectStream>();
      for (const number of [1, 7, 10, 11, 12, 13, 14, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29]) {
        ObjectStoreOutsideOperation.prototype.spelling.call(store, number, decoded);
      }
    }
    const before = [currentMeter().used, decodes()];
    for (const number of [29, 20, 23, 1, 26, 21, 25]) {
      resolve(number);
    }
    return [currentMeter().used - (before[0] ?? 0), decodes() - (before[1] ?? 0)];
  });
};

// Whether the two members of object stream 4, objects 2 and 3, are regularly written where the twelve bytes of its header are as given; the stream says it has two members and that its header ends at byte 13.
const headerOfTwelve = (header: string): ReadonlyArray<boolean> => {
  const pdf = buildPdf([{ xref: 'classic', objects: [{ number: 4, body: streamBody('/Type/ObjStm/N 2/First 13', `${header}\n[1]\n[2]\n`) }] }]);
  const { store } = storeOfEntries(pdf.bytes, [
    { objectNumber: 4, type: 'file', location: pdf.offsets.get(4) ?? 0, generation: 0 },
    compressed(2, 4, 0),
    compressed(3, 4, 1),
  ]);
  return [header.length === 12, store.spelling(2).regular, store.spelling(3).regular];
};

// Whether a stream whose Length is object 2 is regularly written, where asked, and what the read of object 2 after it is charged, with a cache that keeps one object.
const lengthReadNext = (ask: boolean): readonly [boolean, number] =>
  withOperation([], { maxProcessedBytes: 1_000_000, maxImageBytes: Number.MAX_SAFE_INTEGER }, () => {
    const { store } = storeOf(
      [
        { number: 1, body: '<</Length 2 0 R>>\nstream\nabc\nendstream' },
        { number: 2, body: '3' },
      ],
      { parsedObjectCacheBytes: 0 },
    );
    const resolve = (number: number): PdfObject => ObjectStoreOutsideOperation.prototype.resolve.call(store, number, 0);
    // The stream is read last, so that an empty cache keeps it and not its Length.
    resolve(2);
    resolve(1);
    const regular = ask ? ObjectStoreOutsideOperation.prototype.spelling.call(store, 1).regular : true;
    const before = currentMeter().used;
    resolve(2);
    return [regular, currentMeter().used - before];
  });

// The bytes the spellings of `streams` streams are charged, streams 10 onwards that each take their Length from object 2, which follows a comment of 10,000 bytes in the file, or which is a member of object stream 4 beside a string of 10,000 bytes.
const sharedLengthCharge = (streams: number, holder: 'file' | 'object stream' = 'file'): number => {
  const objects: Array<TestObject> = Array.from({ length: streams }, (_, index) => ({ number: 10 + index, body: '<</Length 2 0 R>>\nstream\nabc\nendstream' }));
  const pdf = buildPdf([
    holder === 'file'
      ? { xref: 'classic', objects: [{ number: 2, body: `%${'x'.repeat(10_000)}\n3` }, ...objects] }
      : {
          xref: 'stream',
          objects,
          objectStreams: [
            {
              number: 4,
              members: [
                { number: 3, body: `(${'x'.repeat(10_000)})` },
                { number: 2, body: '3' },
              ],
            },
          ],
        },
  ]);
  const { store } = storeFrom(pdf.bytes, lastSection(pdf.sections));
  return used(() => {
    for (let index = 0; index < streams; index++) {
      expect(ObjectStoreOutsideOperation.prototype.spelling.call(store, 10 + index).regular).toBe(true);
    }
  });
};

// Whether object 2, a member of an object stream, is regular in the store given.
const memberRegular = (store: ObjectStoreOutsideOperation): boolean => ObjectStoreOutsideOperation.prototype.spelling.call(store, 2).regular;

describe('how the source writes an object', () => {
  // Ghostscript 10.05.1 and MuPDF 1.25.1 read a number into 256 characters; all three renderers read a plus sign, a zero before a digit and a number of 32 characters alike.
  it('reads a number of 32 characters as regular and one of 33 as not, whatever its sign or its zeros', () => {
    const objects = ['1.' + '0'.repeat(30), '1.' + '0'.repeat(31), '[+1 01 -.5 5. 00]', `<</K +${'0'.repeat(31)}>>`, `<</K +${'0'.repeat(32)}>>`].map(
      (body, index) => ({
        number: index + 1,
        body,
      }),
    );
    // Object 6 has no entry in the cross-reference data.
    expect(regular(objects, [1, 2, 3, 4, 5, 6])).toStrictEqual([true, false, true, true, false, false]);
  });

  it('reads a name that renderers read differently as not regular, and tells a literal string with a carriage return apart', () => {
    const bodies = ['<</A#20B 1>>', '<</A#00B 1>>', '[/A#4 1]', `/${'N'.repeat(127)}`, `/${'N'.repeat(128)}`, '(a\nb)', '(a\rb)', String.raw`(a\rb)`, '<0D>'];
    const { store } = storeOf(bodies.map((body, index) => ({ number: index + 1, body })));
    expect(bodies.map((_, index) => store.spelling(index + 1))).toStrictEqual([
      { regular: true, carriageReturn: false },
      { regular: false, carriageReturn: false },
      { regular: false, carriageReturn: false },
      { regular: true, carriageReturn: false },
      { regular: false, carriageReturn: false },
      { regular: true, carriageReturn: false },
      { regular: true, carriageReturn: true },
      { regular: true, carriageReturn: false },
      { regular: true, carriageReturn: false },
    ]);
  });

  // Where the cross-reference data names an object's offset, Ghostscript 10.05.1, MuPDF 1.25.1 and Poppler 25.03 read the object there without endobj, and a later copy of it in the file is not read; but MuPDF reads an integer on into the next object as the start of a reference, and fails.
  it('reads an object without endobj as regular, kept parsed or not, unless it is an integer', () => {
    const answers = [0, 1_048_576].map(parsedObjectCacheBytes => {
      const pdf = buildPdf([
        {
          xref: 'classic',
          objects: [
            { number: 1, body: '<</K 1>>' },
            { number: 2, body: '<</K 2>>' },
            { number: 3, body: '<</Length 3>>\nstream\nabc\nendstream' },
            { number: 4, body: '22' },
            { number: 5, body: '23' },
          ],
        },
      ]);
      const bytes = latin1Bytes(
        pdf.text.replace('<</K 2>>\nendobj', '<</K 2>>\n      ').replace('endstream\nendobj', 'endstream\n      ').replace('22\nendobj', '22\n      '),
      );
      const { store, warnings } = storeFrom(bytes, lastSection(pdf.sections), { parsedObjectCacheBytes });
      const numbers = [1, 2, 3, 4, 5];
      const values = numbers.map(number => store.resolve(number, 0).kind);
      return [values, numbers.map(number => store.spelling(number).regular), warnings.map(warning => [warning.code, warning.objectNumber])];
    });
    const expected = [
      ['dictionary', 'dictionary', 'stream', 'integer', 'integer'],
      [true, true, true, false, true],
      [
        ['missing-endobj', 2],
        ['missing-endobj', 3],
        ['missing-endobj', 4],
      ],
    ];
    expect(answers).toStrictEqual([expected, expected]);
  });

  it('reads a stream with anything where endobj belongs, and an integer whose endobj runs into the next object, as regular, kept parsed or not', () => {
    const answers = [0, 1_048_576].map(parsedObjectCacheBytes => {
      const pdf = buildPdf([
        {
          xref: 'classic',
          objects: [
            { number: 1, body: '<</Length 3>>\nstream\nabc\nendstream' },
            { number: 2, body: '22' },
            { number: 3, body: '23' },
          ],
        },
      ]);
      const bytes = latin1Bytes(pdf.text.replace('endstream\nendobj', 'endstream\nendxxx').replace('22\nendobj\n', '22\nendobj3'));
      const { store, warnings } = storeFrom(bytes, lastSection(pdf.sections), { parsedObjectCacheBytes });
      const kinds = [1, 2].map(number => store.resolve(number, 0).kind);
      return [kinds, [1, 2].map(number => store.spelling(number).regular), warnings.map(warning => [warning.code, warning.objectNumber])];
    });
    const expected = [
      ['stream', 'integer'],
      [true, true],
      [
        ['missing-endobj', 1],
        ['missing-endobj', 2],
      ],
    ];
    expect(answers).toStrictEqual([expected, expected]);
  });

  // Ghostscript 10.05.1 looks in the body of the file for an object the cross-reference data has no entry for; Ghostscript, MuPDF 1.25.1 and Poppler 25.03 read a free object as null.
  it('reads an object number the cross-reference data has no entry for as not regular, and a free one as regular', () => {
    const pdf = buildPdf([{ xref: 'classic', objects: [{ number: 1, body: '(x)' }] }]);
    const { store } = storeOfEntries(pdf.bytes, [
      { objectNumber: 1, type: 'file', location: pdf.offsets.get(1) ?? 0, generation: 0 },
      { objectNumber: 2, type: 'free', location: 0, generation: 1 },
    ]);
    expect([1, 2, 3].map(number => [store.resolve(number, 0).kind, store.spelling(number).regular])).toStrictEqual([
      ['string', true],
      ['null', true],
      ['null', false],
    ]);
  });

  // Ghostscript 10.05.1 and Poppler 25.03 read a stream to its Length, where the store reads to endstream.
  it('reads a stream that does not end where its Length says as not regular', () => {
    const objects: ReadonlyArray<TestObject> = [
      { number: 1, body: '<</Length 3>>\nstream\nabc\nendstream' },
      { number: 2, body: '<</Length 2>>\nstream\nabc\nendstream' },
      { number: 3, body: '<</Length 5>>\nstream\nabc\nendstream' },
      { number: 4, body: '<</Length 6 0 R>>\nstream\nabc\nendstream' },
      { number: 5, body: '<</Length 7 0 R>>\nstream\nabc\nendstream' },
      { number: 6, body: '3' },
      { number: 7, body: '2' },
    ];
    expect(regular(objects, [1, 2, 3, 4, 5])).toStrictEqual([true, false, false, true, false]);
  });

  // 7.5.7: the offsets increase and each object has one number; Poppler 25.03 refuses a stream whose offsets decrease, and MuPDF 1.25.1 reads the first member of a repeated number.
  it('reads a member of an object stream whose header repeats a number, lists offsets that do not increase or holds another count of pairs as not regular', () => {
    expect([
      changed('2 0 3 4 ', '2 0 3 4 '),
      changed('2 0 3 4 ', '2 4 3 0 '),
      changed('2 0 3 4 ', '2 0 2 4 '),
      changed('2 0 3 4 ', '2 0 3 0 '),
      changed('/N 2', '/N 1'),
    ]).toStrictEqual([
      [true, true],
      [false, true],
      [false, true],
      [false, true],
      [false, true],
    ]);
  });

  it('reads a member as not regular where the header holds a pair more than the stream has members', () => {
    expect([headerOfTwelve('2 0 3 4     '), headerOfTwelve('2 0 3 4 7 8 ')]).toStrictEqual([
      [true, true, true],
      [true, false, false],
    ]);
  });

  it('reads the Length of a stream without keeping it parsed, so that the next read of it is charged as before', () => {
    const unasked = lengthReadNext(false);
    expect([lengthReadNext(true), unasked[1] > 0]).toStrictEqual([unasked, true]);
  });

  it('follows the Length of a stream to an object of the file and no further', () => {
    const objects: ReadonlyArray<TestObject> = [
      { number: 1, body: '<</Length 2 0 R>>\nstream\nabc\nendstream' },
      { number: 2, body: '3' },
      { number: 3, body: '<</Length 4 0 R>>\nstream\nabc\nendstream' },
      { number: 4, body: `${'0'.repeat(32)}3` },
      // A holder of 32 characters, the most a number may have.
      { number: 10, body: '<</Length 11 0 R>>\nstream\nabc\nendstream' },
      { number: 11, body: `${'0'.repeat(31)}3` },
      // The Length of 5 is a stream with an indirect Length of its own, one object further than is followed.
      { number: 5, body: '<</Length 6 0 R>>\nstream\nabc\nendstream' },
      { number: 6, body: '<</Length 2 0 R>>\nstream\nabc\nendstream' },
      // The Length of 7 is the stream itself, and those of 8 and 9 each other.
      { number: 7, body: '<</Length 7 0 R>>\nstream\nabc\nendstream' },
      { number: 8, body: '<</Length 9 0 R>>\nstream\nabc\nendstream' },
      { number: 9, body: '<</Length 8 0 R>>\nstream\nabc\nendstream' },
    ];
    expect(regular(objects, [1, 3, 10, 5, 6, 7, 8, 9])).toStrictEqual([true, false, true, false, true, false, false, false]);
  });

  // Ghostscript's pdfwrite holds the Length of every stream in an object stream; 7.5.7 forbids it only for the Length of an object stream.
  it('follows the Length of a stream into an object stream that is regular, and refuses one that is not or that holds another length', () => {
    expect([
      lengthRegular(lengthInObjectStream('3')),
      lengthRegular(lengthInObjectStream('2')),
      lengthRegular(lengthInObjectStream(`${'0'.repeat(31)}3`)),
      lengthRegular(lengthInObjectStream(`${'0'.repeat(32)}3`)),
      lengthRegular(lengthInObjectStream('3', '2 0 \n', '2 00\n')),
      lengthRegular(lengthInObjectStream('3', '2 0 \n', '2 .0\n')),
    ]).toStrictEqual([true, false, true, false, true, false]);
  });

  it('refuses a member of an object stream that is no object of the file, however long the chain of such streams or whether it closes', () => {
    const pdf = buildPdf([{ xref: 'classic', objects: [{ number: 1, body: '(x)' }] }]);
    // Objects 2 to 20,001 each name the next as their object stream, and the last names the first.
    const chain = Array.from({ length: 20_000 }, (_, index) => compressed(index + 2, index === 19_999 ? 2 : index + 3, 0));
    const { store } = storeOfEntries(pdf.bytes, [{ objectNumber: 1, type: 'file', location: pdf.offsets.get(1) ?? 0, generation: 0 }, ...chain]);
    expect([1, 2, 20_001].map(number => store.spelling(number).regular)).toStrictEqual([true, false, false]);
  });

  // A member of an object stream that an unsupported filter encodes cannot be read: the first read throws, and the spelling is not regular.
  it('reads an object that cannot be read again as not regular, without throwing', () => {
    const pdf = buildPdf([
      {
        xref: 'stream',
        objects: [{ number: 1, body: '(x)' }],
        objectStreams: [{ number: 4, members: [{ number: 2, body: '[1]' }], dictionary: '/Filter/Foo' }],
      },
    ]);
    const { store } = storeFrom(pdf.bytes, lastSection(pdf.sections));
    expect(() => store.resolve(2, 0)).toThrow(UnsupportedFeatureError);
    expect(() => store.resolve(2, 0)).toThrow(expect.objectContaining({ reason: 'stream-filter' }));
    expect([store.spelling(1), store.spelling(2), store.spelling(4)]).toStrictEqual([
      { regular: true, carriageReturn: false },
      { regular: false, carriageReturn: true },
      { regular: true, carriageReturn: false },
    ]);
  });

  // ISO 32000-1:2008, 7.5.8.3, Table 18, type 2: "The generation number of the object stream shall be implicitly 0"; the store reads no member of another.
  it('reads a member of an object stream whose own object has a generation other than 0 as not regular', () => {
    const pdf = buildPdf([{ xref: 'stream', objects: [], objectStreams: [{ number: 5, members: [{ number: 2, body: '(member)' }] }] }]);
    const location = pdf.offsets.get(5) ?? 0;
    const member = (generation: number, bytes: Uint8Array): boolean =>
      storeOfEntries(bytes, [
        { objectNumber: 5, type: 'file', location, generation },
        { objectNumber: 2, type: 'compressed', location: 5, generation: 0 },
      ]).store.spelling(2).regular;
    expect([member(1, latin1Bytes(pdf.text.replace('5 0 obj', '5 1 obj'))), member(0, pdf.bytes)]).toStrictEqual([false, true]);
  });

  it('lets the exhaustion of the operation budget through', () => {
    const { store } = storeOf([{ number: 1, body: `[${'1 '.repeat(100)}]` }]);
    const asked = (): boolean =>
      withOperation(
        [],
        { maxProcessedBytes: 50, maxImageBytes: Number.MAX_SAFE_INTEGER },
        () => ObjectStoreOutsideOperation.prototype.spelling.call(store, 1).regular,
      );
    expect(asked).toThrow(ResourceLimitError);
    expect(asked).toThrow(expect.objectContaining({ reason: 'max-processed-bytes' }));
  });

  it.each([
    ['an object of the file', 'file'],
    ['a member of an object stream', 'object stream'],
  ] as const)('reads a Length that many streams share once, however many streams name it, held in %s', (_name, holder) => {
    const [ten = 0, twenty = 0, thirty = 0] = [10, 20, 30].map(streams => sharedLengthCharge(streams, holder));
    expect([twenty - ten === thirty - twenty, twenty - ten < 10_000]).toStrictEqual([true, true]);
  });

  it('reads a member of an object stream as regular after a read of it ran out of budget at any point', () => {
    const pdf = buildPdf([{ xref: 'stream', objects: [{ number: 1, body: '(x)' }], objectStreams: [{ number: 4, members: [{ number: 2, body: '[1]' }] }] }]);
    const fresh = (): ObjectStoreOutsideOperation => storeFrom(pdf.bytes, lastSection(pdf.sections)).store;
    const first = fresh();
    const full = used(() => memberRegular(first));
    const answers = Array.from({ length: full }, (_, budget) => {
      const store = fresh();
      const exhausted = ((): boolean => {
        try {
          withOperation([], { maxProcessedBytes: budget, maxImageBytes: Number.MAX_SAFE_INTEGER }, () => memberRegular(store));
          return false;
        } catch (error: unknown) {
          if (!(error instanceof ResourceLimitError && error.reason === 'max-processed-bytes')) {
            throw error;
          }
          return true;
        }
      })();
      return [exhausted, withOperation([], { maxProcessedBytes: full, maxImageBytes: Number.MAX_SAFE_INTEGER }, () => memberRegular(store))];
    });
    expect([full > 0, answers]).toStrictEqual([true, Array.from({ length: full }, () => [true, true])]);
  });

  it('reads each object again once, and leaves the warnings, the repeated keys and the parsed objects as they were', () => {
    const pdf = buildPdf([
      {
        xref: 'stream',
        objects: [{ number: 1, body: `<</K 1/Na#me 2/K ${'1.' + '0'.repeat(31)}>>` }],
        objectStreams: [
          {
            number: 4,
            members: [
              { number: 2, body: `[/Na#me ${'1.' + '0'.repeat(31)}]` },
              { number: 3, body: '[1]' },
            ],
          },
        ],
      },
    ]);
    const parses: Array<number> = [];
    class Counting extends ObjectStore {
      override parse(...args: Parameters<ObjectStore['parse']>): ReturnType<ObjectStore['parse']> {
        parses.push(args[0]);
        return super.parse(...args);
      }
    }
    const warnings: Array<LoadWarning> = [];
    const source = new ByteSource(pdf.bytes);
    const context = contextOf(source, warnings);
    const store = new Counting(
      source,
      ObjectIndex.fromSections(searchOrder(readSectionChain(source, { startxref: lastSection(pdf.sections), shift: 0 }, context))),
      context,
    );
    const values = [1, 2, 3].map(number => store.resolve(number, 0));
    const before = [warnings.map(warning => warning.code), store.hasDuplicateKeys(1), [...parses]];
    const answers = [1, 2, 3, 1, 2, 3].map(number => store.spelling(number).regular);
    expect([answers, [warnings.map(warning => warning.code), store.hasDuplicateKeys(1), parses]]).toStrictEqual([
      [false, false, true, false, false, true],
      before,
    ]);
    expect(warnings.flatMap(warning => (warning.code === 'malformed-name-escape' ? [warning.objectNumber] : []))).toStrictEqual([1, 2]);
    expect([1, 2, 3].map(number => store.resolve(number, 0) === values[number - 1])).toStrictEqual([true, true, true]);
  });

  it('charges reading an object again to the operation, once', () => {
    const { store } = storeOf([{ number: 1, body: `[${'1 '.repeat(100)}]` }]);
    const asked = (): number => used(() => ObjectStoreOutsideOperation.prototype.spelling.call(store, 1));
    const parsed = used(() => ObjectStoreOutsideOperation.prototype.parse.call(store, 1));
    expect([parsed > 0, asked(), asked()]).toStrictEqual([true, parsed, 0]);
  });

  it.each([0, 4096, 1_048_576])('leaves what the next reads decode and charge as it was, with a cache of %d bytes', budget => {
    expect(afterSpelling(budget, true)).toStrictEqual(afterSpelling(budget, false));
  });
});

// The store a test's beforeRead reads from, once armed.
interface Observer {
  armed: boolean;
  store: ObjectStore | undefined;
}

describe('reads from inside beforeRead', () => {
  // Object 1 in the file and member 20 of object stream 10, each read once and kept before the callback runs, so that a read of either from the callback is one a cache serves; the callback runs when object 2 is parsed.
  const pdf = buildPdf([
    {
      xref: 'stream',
      objects: [
        { number: 1, body: '(one)' },
        { number: 2, body: '(two)' },
      ],
      objectStreams: [{ number: 10, members: [{ number: 20, body: '(twenty)' }] }],
    },
  ]);
  const entries = {
    resolve: store => store.resolve(1, 0),
    load: store => store.load(1),
    loadWithoutData: store => store.loadWithoutData(1),
    parse: store => store.parse(1),
    spelling: store => store.spelling(1),
    noteRead: store => {
      store.noteRead(1);
    },
    memberSyntax: store => store.memberSyntax(20),
  } satisfies Record<string, (store: ObjectStore) => void>;

  it.each(Object.entries(entries))('refuses %s, whether a cache would serve it or not', (_, read) => {
    const outcomes: Array<unknown> = [];
    const state: Observer = { armed: false, store: undefined };
    const warnings: Array<LoadWarning> = [];
    const source = new ByteSource(pdf.bytes);
    const context = {
      ...contextOf(source, warnings),
      beforeRead: (): undefined => {
        const { store } = state;
        if (state.armed && store !== undefined) {
          state.armed = false;
          try {
            read(store);
            outcomes.push('read');
          } catch (error: unknown) {
            outcomes.push(error instanceof InvalidArgumentError ? error.reason : error);
          }
        }
      },
    };
    const chain = readSectionChain(source, { startxref: lastSection(pdf.sections), shift: 0 }, context);
    const store = new ObjectStore(source, ObjectIndex.fromSections(searchOrder(chain)), context);
    state.store = store;
    inOperation(() => {
      store.resolve(1, 0);
      store.resolve(20, 0);
      store.spelling(1);
    });
    state.armed = true;
    inOperation(() => store.parse(2));
    expect(outcomes).toStrictEqual(['read-observer-reentry']);
  });
});

// The Map entries added and deleted while a store caching `objects` objects serves nine hits of parsed objects and one of a joined stream, the number of hits that found their object, and whether the joined stream was reused.
const mapChangesOnCacheHits = (objects: number): ReadonlyArray<number> => {
  const { store } = storeOf(
    Array.from({ length: objects }, (_, index) => ({ number: index + 1, body: `[${String(index)}]` })),
    { parsedObjectCacheBytes: 16_777_216 },
  );
  const data = streamBytesFromSpans([Uint8Array.of(2, 3), Uint8Array.of(5, 7, 11)], 5);
  for (let number = 1; number <= objects; number++) {
    store.resolve(number, 0);
  }
  return inOperation(() => {
    const joined = store.joinStream(data);
    using set = vi.spyOn(Map.prototype, 'set');
    using deleted = vi.spyOn(Map.prototype, 'delete');
    const hits = [1, Math.ceil(objects / 2), objects].flatMap(number => [store.load(number), store.loadWithoutData(number), store.load(number)]);
    const join = store.joinStream(data);
    return [set.mock.calls.length, deleted.mock.calls.length, hits.filter(hit => hit?.value.kind === 'array').length, join === joined ? 1 : 0];
  });
};

describe('cache hits', () => {
  // Moving an entry to the end of a Map by deleting and setting it costs time that grows with the Map; a hit only relinks the entry, so it adds and deletes no Map entry at any size.
  it('adds and deletes no Map entry on a hit of a parsed object or a joined stream, whatever the cache holds', () => {
    expect([mapChangesOnCacheHits(3), mapChangesOnCacheHits(4000)]).toStrictEqual([
      [0, 0, 9, 1],
      [0, 0, 9, 1],
    ]);
  });
});

describe('cache order through a public entry', () => {
  // Shadings 100 and 102 share sampled function 101, whose Crypt filter takes its parameters from object 300 (ISO 32000-1:2008, 7.4.10), so drawing the second shading reads 101 from the cache, then 300, then joins the data of 101 again from the cache.
  const pdf = buildPdf([
    {
      xref: 'classic',
      trailer: '/Root 1 0 R',
      objects: [
        { number: 1, body: '<< /Type /Catalog /Pages 2 0 R >>' },
        { number: 2, body: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>' },
        { number: 3, body: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 4 3] /Resources << /Shading << /S1 100 0 R /S2 102 0 R >> >> /Contents 4 0 R >>' },
        { number: 4, body: streamBody('', '1 1 2 1 re W n /S1 sh /S2 sh') },
        { number: 100, body: '<< /ShadingType 2 /ColorSpace /DeviceGray /Coords [0 0 4 0] /Function 101 0 R >>' },
        { number: 102, body: '<< /ShadingType 2 /ColorSpace /DeviceGray /Coords [0 0 3 0] /Function 101 0 R >>' },
        {
          number: 101,
          body: streamBody('/FunctionType 0 /Domain [0 1] /Range [0 1] /Size [8] /BitsPerSample 8 /Filter [/Crypt] /DecodeParms [300 0 R]', 'ABCDEFGH'),
        },
        { number: 300, body: `<< /Name /Identity /Padding (${'x'.repeat(100)}) >>` },
        { number: 400, body: `(${'y'.repeat(100)})` },
      ],
    },
  ]);
  // Chunks of five bytes, so that the data of every stream spans several of them and is joined to be read whole.
  const chunks = Array.from({ length: Math.ceil(pdf.bytes.length / 5) }, (_, index) => pdf.bytes.slice(index * 5, index * 5 + 5));

  it('makes a joined stream joined again the most recently used, after the objects its filters read', () => {
    const parsed: Array<number> = [];
    const document = loadDocument(chunks, {
      parsedObjectCacheBytes: 17_500,
      beforeRead: read => {
        parsed.push(read.objectNumber);
      },
    });
    renderPage(document, 0, { size: { kind: 'resolution', pixelsPerInch: 72 } });
    const rendering = parsed.splice(0);
    // Adding object 400 evicts the least recently used objects until the cache fits its budget again.
    document.read(pdfReference(400, 0));
    const adding = parsed.splice(0);
    document.read(pdfReference(101, 0));
    document.read(pdfReference(300, 0));
    // The second shading parses neither 101 nor 300 again; 101, used after 300, outlives 400's evictions, and 300 does not.
    expect([rendering, adding, parsed]).toStrictEqual([[1, 2, 3, 4, 100, 101, 300, 102, 3], [400], [300]]);
  });
});
