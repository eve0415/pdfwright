import type { PdfDirectObject } from '../object/pdfObject.ts';
import type { PdfObject } from '../object/publicObject.ts';
import type { PackCandidate, PackedObjects } from './objectStreamWriter.ts';
import type { Entry } from './xrefWriter.ts';

import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { loadDocument } from '../document/loadDocument.ts';
import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { processedBytesBudget } from '../error/workBudget.ts';
import { inflateZlib } from '../flate/inflate.ts';
import { PdfDictionaryEntries, pdfArray, pdfDictionary, pdfInteger, pdfName, pdfReal, pdfReference, pdfString } from '../object/pdfObject.ts';
import { heldContiguousBytes } from '../object/streamBytes.ts';
import { DEFAULT_MAX_TOKEN_BYTES } from '../parse/lexer.ts';
import { DEFAULT_MAX_OBJECT_VALUES } from '../parse/parseObject.ts';
import { serializeValue } from '../serialize/serializeObject.ts';
import { packedPdf } from '../testing/packedPdf.ts';
import { latin1Bytes, latin1Text } from '../testing/pdfBuilder.ts';
import { decodeObjectStream, parseMember } from '../xref/objectStream.ts';
import { MAX_OBJECT_NUMBER } from '../xref/xrefSection.ts';

import { packObjects, parsesWhole } from './objectStreamWriter.ts';

const OPTIONS = { fractionDigits: 6 } as const;
const NULL = { kind: 'null' } as const;
const bool = (value: boolean): PdfDirectObject => ({ kind: 'boolean', value });
const serialize = (candidate: PackCandidate): Uint8Array => serializeValue(candidate.value, OPTIONS);

const dictionary = (entries: ReadonlyArray<readonly [string, PdfDirectObject]>): Extract<PdfObject, { kind: 'dictionary' }> =>
  pdfDictionary(new PdfDictionaryEntries(entries.map(([key, value]) => [pdfName(key).bytes, value])));

const stream = (entries: ReadonlyArray<readonly [string, PdfDirectObject]>, data: string): PdfObject => ({
  kind: 'stream',
  dictionary: new PdfDictionaryEntries(entries.map(([key, value]) => [pdfName(key).bytes, value])),
  data: latin1Bytes(data),
});

// A literal string whose serialized form is exactly `bytes` long: the parentheses and bytes - 2 letters.
const stringOf = (bytes: number): PdfObject => pdfString(latin1Bytes('a'.repeat(bytes - 2)));

const candidate = (objectNumber: number, value: PdfObject, generation = 0): PackCandidate => ({ objectNumber, generation, value });

const pack = (candidates: ReadonlyArray<PackCandidate>, trailer: ReadonlyArray<readonly [string, PdfDirectObject]> = [], firstNumber = 500): PackedObjects =>
  packObjects(candidates, { firstNumber, trailer: new PdfDictionaryEntries(trailer.map(([key, value]) => [pdfName(key).bytes, value])), serialize });

const compressed = (objectNumber: number, streamNumber: number, index: number): Entry => ({ objectNumber, type: 2, field: streamNumber, generation: index });

// Each stream's number, its dictionary as written (Length counting the compressed data) and its data decompressed.
const written = (packed: PackedObjects): Array<readonly [number, string, string]> =>
  packed.streams.map(({ objectNumber, value }) => {
    const head = serializeValue({ kind: 'dictionary', entries: value.dictionary }, OPTIONS);
    return [objectNumber, latin1Text(head), latin1Text(inflateZlib(heldContiguousBytes(value.data)).data)] as const;
  });

// Each stream's number and N, the shape the limits decide.
const shape = (packed: PackedObjects): Array<readonly [number, number]> =>
  packed.streams.map(({ objectNumber, value }) => {
    const count = value.dictionary.get(pdfName('N').bytes);
    return [objectNumber, count?.kind === 'integer' ? count.value : -1] as const;
  });

const numbers = (candidates: ReadonlyArray<PackCandidate>): Array<number> => candidates.map(({ objectNumber }) => objectNumber);

const CONTROL = candidate(9, dictionary([['Control', bool(true)]]));

// Objects 1 to count, each a different integer.
const members = (count: number): Array<PackCandidate> => Array.from({ length: count }, (_, index) => candidate(index + 1, pdfInteger(index)));

// A shared array met first at depth 2 and then again below `wraps` more arrays; MuPDF parses 100 levels.
const sharedBelow = (wraps: number): PdfDirectObject => {
  const array = pdfArray([pdfInteger(7)]);
  let deep: PdfDirectObject = array;
  for (let level = 0; level < wraps; level++) {
    deep = pdfArray([deep]);
  }
  // The walk takes the last item first, so the shallow occurrence is met before the deep one.
  return pdfArray([deep, array]);
};

describe('the whole-stream parse check', () => {
  it.each([0, 1_000_000])('judges a shared array by its deepest occurrence when identities are checked after %s values', trackAfterValues => {
    expect([parsesWhole(sharedBelow(98), trackAfterValues), parsesWhole(sharedBelow(99), trackAfterValues)]).toStrictEqual([true, false]);
  });

  it.each([0, 1_000_000])('walks a shared array again when it is met deeper than before, after %s values', trackAfterValues => {
    // `s` holds 98 nested arrays: met at depth 2 it ends at 99, met again at depth 4 it ends at 101, one level past what MuPDF parses.
    let s: PdfDirectObject = pdfInteger(7);
    for (let level = 0; level < 98; level++) {
      s = pdfArray([s]);
    }
    expect([
      parsesWhole(pdfArray([pdfArray([s]), s]), trackAfterValues),
      parsesWhole(pdfArray([pdfArray([pdfArray([s])]), s]), trackAfterValues),
    ]).toStrictEqual([true, false]);
  });

  it('reads each shared array a bounded number of times once identities are checked', () => {
    let reads = 0;
    let value: PdfDirectObject = pdfInteger(7);
    for (let level = 0; level < 20; level++) {
      const items: Array<PdfDirectObject> = [value, value];
      value = {
        kind: 'array',
        get items() {
          reads++;
          return items;
        },
      };
    }
    expect(parsesWhole(value, 100)).toBe(true);
    // Without the check, 2^21 reads; with it, the first 100 values and a few reads of each of the 20 arrays per depth.
    expect(reads).toBeLessThan(2000);
  });
});

describe('packObjects', () => {
  it('writes members in ascending number after a header that ends with a line feed First counts, whatever the order given', () => {
    const catalog = candidate(
      1,
      dictionary([
        ['Type', pdfName('Catalog')],
        ['Pages', pdfReference(3, 0)],
      ]),
    );
    const objects = [
      candidate(5, pdfName('Last')),
      catalog,
      candidate(
        3,
        dictionary([
          ['Type', pdfName('Pages')],
          ['Kids', pdfArray([])],
          ['Count', pdfInteger(0)],
        ]),
      ),
      candidate(2, pdfInteger(190)),
    ];
    const trailer = [['Root', pdfReference(1, 0)]] as const;
    const packed = pack(objects, trailer, 6);
    const reversed = pack(objects.toReversed(), trailer, 6);
    // ISO 32000-1:2008, 7.5.7, Table 16: "N pairs of integers", the object number and the offset relative to First, then the objects.
    const data = '2 0 3 4 5 35\n190\n<</Type/Pages/Kids[]/Count 0>>\n/Last';
    const length = packed.streams[0]?.value.data.byteLength ?? 0;
    expect([written(packed), packed.entries, numbers(packed.topLevel)]).toStrictEqual([
      [[6, `<</Type/ObjStm/N 3/First 13/Filter/FlateDecode/Length ${String(length)}>>`, data]],
      [compressed(2, 6, 0), compressed(3, 6, 1), compressed(5, 6, 2)],
      [1],
    ]);
    expect(written(reversed)).toStrictEqual(written(packed));
  });

  // Each fixture holds an object that a packer without the named rule would pack, beside one that every version packs.
  it.each<readonly [string, ReadonlyArray<PackCandidate>, ReadonlyArray<readonly [string, PdfDirectObject]>, ReadonlyArray<number>]>([
    // ISO 32000-1:2008, 7.5.7: "The following objects shall not be stored in an object stream: Stream objects; Objects with a generation number other than zero; A document's encryption dictionary; An object representing the value of the Length entry in an object stream dictionary".
    ['a stream', [candidate(3, stream([['Length', pdfInteger(4)]], 'abcd'))], [], [3]],
    ['an object of generation 1', [candidate(3, dictionary([['Kind', pdfName('Old')]]), 1)], [], [3]],
    ['the encryption dictionary', [candidate(3, dictionary([['Filter', pdfName('Standard')]]))], [['Encrypt', pdfReference(3, 0)]], [3]],
    [
      "an object stream's Length",
      [
        candidate(3, pdfInteger(12)),
        candidate(
          4,
          stream(
            [
              ['Type', pdfName('ObjStm')],
              ['N', pdfInteger(1)],
              ['First', pdfInteger(4)],
              ['Length', pdfReference(3, 0)],
            ],
            '9 0\n1',
          ),
        ),
      ],
      [],
      [3, 4],
    ],
    // 7.5.7: "the object shall not consist solely of an object reference".
    ['a value that is only a reference', [candidate(3, pdfReference(9, 0))], [], [3]],
    // House rules: the root and the Info dictionary stay readable when an object stream is lost, and finding a stream's extent never decodes an object stream.
    ['the catalog', [candidate(3, dictionary([['Type', pdfName('Catalog')]]))], [['Root', pdfReference(3, 0)]], [3]],
    ['the Info dictionary', [candidate(3, dictionary([['Title', pdfString(latin1Bytes('T'))]]))], [['Info', pdfReference(3, 0)]], [3]],
    ["a content stream's indirect Length", [candidate(3, pdfInteger(4)), candidate(4, stream([['Length', pdfReference(3, 0)]], 'q Q\n'))], [], [3, 4]],
    // House rule: a reader that parses an object stream as a whole loses every member to one it cannot parse.
    [
      'a value holding a token that is not valid PDF',
      [candidate(3, pdfArray([pdfInteger(1), { kind: 'invalid', bytes: latin1Bytes('1.2.3'), reason: 'malformed-number' }]))],
      [],
      [3],
    ],
    // House rule: MuPDF reports a packed null as missing from its object stream and repairs the file.
    ['a null', [candidate(3, NULL)], [], [3]],
  ])('keeps %s top-level, listed in ascending number', (_, objects, trailer, topLevel) => {
    const packed = pack([CONTROL, ...objects].toReversed(), trailer);
    expect([numbers(packed.topLevel), packed.entries]).toStrictEqual([topLevel, [compressed(9, 500, 0)]]);
  });

  it.each([
    [65_536, [[500, 1]], [compressed(1, 500, 0)], []],
    [65_537, [], [], [1]],
  ])('packs a value of %i bytes as %j', (bytes, streams, entries, topLevel) => {
    const packed = pack([candidate(1, stringOf(bytes))]);
    expect([shape(packed), packed.entries, numbers(packed.topLevel)]).toStrictEqual([streams, entries, topLevel]);
  });

  // The members and the line feed between them take 32,767 + 1 + 32,768 bytes, the most one stream holds, and one byte more.
  it.each([
    [32_768, [[500, 2]], [compressed(1, 500, 0), compressed(2, 500, 1)]],
    [
      32_769,
      [
        [500, 1],
        [501, 1],
      ],
      [compressed(1, 500, 0), compressed(2, 501, 0)],
    ],
  ])('closes a stream before a member of %i bytes would take its data past 65,536 bytes', (second, streams, entries) => {
    const packed = pack([candidate(1, stringOf(32_767)), candidate(2, stringOf(second))]);
    expect([shape(packed), packed.entries]).toStrictEqual([streams, entries]);
  });

  it.each([
    [100, [[500, 100]]],
    [
      101,
      [
        [500, 100],
        [501, 1],
      ],
    ],
  ])('packs %i members as %j', (count, streams) => {
    const packed = pack(members(count));
    expect([shape(packed), packed.entries]).toStrictEqual([
      streams,
      Array.from({ length: count }, (_, index) => compressed(index + 1, 500 + Math.floor(index / 100), index % 100)),
    ]);
  });

  // A dictionary holding nested arrays, so both kinds count towards the depth.
  it.each([
    [100, [[500, 1]], [compressed(1, 500, 0)], []],
    [101, [], [], [1]],
  ])('packs a value nesting %i arrays and dictionaries as %j', (depth, streams, entries, topLevel) => {
    const inner = Array.from({ length: depth - 1 }).reduce<PdfDirectObject>(nested => pdfArray([nested]), pdfName('Deepest'));
    const packed = pack([candidate(1, dictionary([['Nested', inner]]))]);
    expect([shape(packed), packed.entries, numbers(packed.topLevel)]).toStrictEqual([streams, entries, topLevel]);
  });

  it.each([
    ['0', [candidate(0, pdfInteger(1))], 1, 'invalid-object-number'],
    ['a negative number', [candidate(-1, pdfInteger(1))], 500, 'invalid-object-number'],
    ['a fraction', [candidate(1.5, pdfInteger(1))], 500, 'invalid-object-number'],
    ['the first new number', [candidate(500, pdfInteger(1))], 500, 'object-number-in-use'],
    ['the first new number, though it stays top-level', [candidate(500, pdfReference(1, 0))], 500, 'object-number-in-use'],
    ['twice, both packable', [candidate(4, pdfInteger(1)), candidate(4, pdfInteger(2))], 500, 'duplicate-object-number'],
    ['twice, in generations 0 and 1', [candidate(2, pdfInteger(1)), candidate(2, pdfInteger(2), 1)], 500, 'duplicate-object-number'],
    ['twice, neither packable', [candidate(3, stream([], 'q Q')), candidate(3, pdfReference(1, 0))], 500, 'duplicate-object-number'],
  ])('refuses a candidate numbered %s', (_, candidates, firstNumber, reason) => {
    expect(() => pack(candidates, [], firstNumber)).toThrow(InvalidArgumentError);
    expect(() => pack(candidates, [], firstNumber)).toThrow(expect.objectContaining({ reason }));
  });

  it.each([
    [2.5, 'invalid-object-number'],
    [Number.NaN, 'invalid-object-number'],
    [0, 'invalid-object-number'],
    [MAX_OBJECT_NUMBER + 1, 'object-number-limit'],
  ])('refuses a first object stream number of %d before packing anything', (firstNumber, reason) => {
    const serialized: Array<number> = [];
    const run = (): PackedObjects =>
      packObjects([candidate(1, pdfInteger(1))], {
        firstNumber,
        trailer: new PdfDictionaryEntries(),
        serialize: value => {
          serialized.push(value.objectNumber);
          return serialize(value);
        },
      });
    expect(run).toThrow(InvalidArgumentError);
    expect(run).toThrow(expect.objectContaining({ reason }));
    expect(serialized).toStrictEqual([]);
  });

  it('accepts a candidate numbered one below the first new number, and no candidates at all', () => {
    expect([pack([candidate(499, pdfInteger(1))]).entries, pack([], [], 1)]).toStrictEqual([
      [compressed(499, 500, 0)],
      { streams: [], entries: [], topLevel: [] },
    ]);
  });

  // The serializer overwrites every value it returned more than 100 calls ago, so a packer that still read one would write the overwritten bytes.
  it('reads no member once its stream is compressed, so it holds one stream of members at a time', () => {
    const returned: Array<Uint8Array> = [];
    const values = Array.from({ length: 1000 }, (_, index) => pdfString(latin1Bytes(`member ${String(index).padStart(4, '0')}`)));
    const packed = packObjects(
      values.map((value, index) => candidate(index + 1, value)),
      {
        firstNumber: 2000,
        trailer: new PdfDictionaryEntries(),
        serialize: value => {
          returned.at(-101)?.fill(0x3f);
          const bytes = serialize(value);
          returned.push(bytes);
          return bytes;
        },
      },
    );
    const data = packed.streams.map(({ value }) => latin1Text(inflateZlib(heldContiguousBytes(value.data)).data));
    expect([data.length, data.filter(text => text.includes('?')), returned.length]).toStrictEqual([10, [], 1000]);
    expect(data[9]?.endsWith('(member 0999)')).toBe(true);
  });

  it('numbers a stream at the largest object number, and refuses one past it', () => {
    expect(shape(pack(members(100), [], MAX_OBJECT_NUMBER))).toStrictEqual([[MAX_OBJECT_NUMBER, 100]]);
    expect(() => pack(members(101), [], MAX_OBJECT_NUMBER)).toThrow(InvalidArgumentError);
    expect(() => pack(members(101), [], MAX_OBJECT_NUMBER)).toThrow(expect.objectContaining({ reason: 'object-number-limit' }));
  });

  it('writes a file whose every object loadDocument reads back, with members a reader could misjoin', () => {
    const nested = Array.from({ length: 40 }).reduce<PdfDirectObject>(inner => pdfArray([inner]), pdfInteger(7));
    const values: ReadonlyArray<PdfObject> = [
      dictionary([
        ['Type', pdfName('Catalog')],
        ['Pages', pdfReference(3, 0)],
      ]),
      pdfInteger(190),
      dictionary([
        ['Type', pdfName('Pages')],
        ['Kids', pdfArray([pdfReference(4, 0)])],
        ['Count', pdfInteger(1)],
      ]),
      dictionary([
        ['Type', pdfName('Page')],
        ['Parent', pdfReference(3, 0)],
        ['MediaBox', pdfArray([pdfInteger(0), pdfInteger(0), pdfInteger(200), pdfInteger(200)])],
        ['TrimBox', pdfArray([pdfInteger(10), pdfInteger(10), pdfReference(2, 0), pdfInteger(180)])],
      ]),
      pdfString(latin1Bytes('endobj endstream 1 0 obj')),
      pdfName('Ends'),
      pdfInteger(-3),
      pdfReal(2.5),
      NULL,
      dictionary([]),
      pdfString(Uint8Array.of(0, 0x0a, 0xff), 'hex'),
      nested,
      bool(false),
      stream([], 'q Q'),
      ...Array.from({ length: 230 }, (_, index) => pdfInteger(index)),
    ];
    const objects = new Map(values.map((value, index) => [index + 1, value]));
    const { bytes, packed } = packedPdf(objects, [['Root', pdfReference(1, 0)]]);
    const document = loadDocument(bytes);
    expect([shape(packed), numbers(packed.topLevel)]).toStrictEqual([
      [
        [245, 100],
        [246, 100],
        [247, 41],
      ],
      [1, 9, 14],
    ]);
    expect([...objects.keys()].map(objectNumber => latin1Text(serializeValue(document.get(pdfReference(objectNumber, 0)), OPTIONS)))).toStrictEqual(
      values.map(value => latin1Text(serializeValue(value, OPTIONS))),
    );
  });
});

describe('properties', () => {
  const name = fc.stringMatching(/^[A-Za-z]{1,6}$/u).map(text => pdfName(text));
  const direct = fc.letrec<{ object: PdfDirectObject }>(tie => ({
    object: fc.oneof(
      { depthSize: 'small', withCrossShrink: true },
      fc.constant(NULL),
      fc.boolean().map(value => bool(value)),
      fc.integer({ min: -1_000_000, max: 1_000_000 }).map(value => pdfInteger(value)),
      name,
      fc.tuple(fc.uint8Array({ maxLength: 30 }), fc.constantFrom('literal', 'hex')).map(([bytes, encoding]) => pdfString(bytes, encoding)),
      fc.integer({ min: 1, max: 1000 }).map(objectNumber => pdfReference(objectNumber, 0)),
      fc.array(tie('object'), { maxLength: 5 }).map(items => pdfArray(items)),
      fc
        .uniqueArray(fc.tuple(name, tie('object')), { maxLength: 5, selector: ([key]) => latin1Text(key.bytes) })
        .map(pairs => pdfDictionary(new PdfDictionaryEntries(pairs.map(([key, value]) => [key.bytes, value])))),
    ),
  })).object;

  const context = {
    warn: (): void => {
      // Members written by the packer are well formed; a warning would show as a difference in the values compared.
    },
    maxTokenBytes: DEFAULT_MAX_TOKEN_BYTES,
    maxObjectBytes: Number.POSITIVE_INFINITY,
    names: new Map<string, Uint8Array>(),
    maxNesting: 256,
    maxObjectValues: DEFAULT_MAX_OBJECT_VALUES,
    maxDecodedBytes: 1 << 20,
    maxObjectStreamMembers: 100,
  };

  it('packs every candidate once, and its object stream gives back each value packed', async () => {
    await fc.assert(
      fc.property(fc.array(direct, { maxLength: 250 }), values => {
        const candidates = values.map((value, index) => candidate(index + 1, value));
        const packed = pack(candidates);
        const streams = new Map(
          packed.streams.map(({ objectNumber, value }) => [
            objectNumber,
            decodeObjectStream(objectNumber, value, context, processedBytesBudget(Number.MAX_SAFE_INTEGER)),
          ]),
        );
        const read = packed.entries.map(entry => {
          const decoded = streams.get(entry.field);
          return decoded === undefined
            ? ''
            : latin1Text(
                serializeValue(
                  parseMember(decoded, { objectNumber: entry.objectNumber, index: entry.generation }, context, processedBytesBudget(Number.MAX_SAFE_INTEGER)),
                  OPTIONS,
                ),
              );
        });
        const packedNumbers = packed.entries.map(entry => entry.objectNumber);
        expect([read, [...packedNumbers, ...numbers(packed.topLevel)].toSorted((left, right) => left - right), numbers(packed.topLevel)]).toStrictEqual([
          packedNumbers.map(objectNumber => latin1Text(serializeValue(values[objectNumber - 1] ?? NULL, OPTIONS))),
          numbers(candidates),
          numbers(candidates.filter(({ value }) => value.kind === 'reference' || value.kind === 'null')),
        ]);
      }),
    );
  });
});
