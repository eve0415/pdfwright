import type { WorkMeter } from '../error/workBudget.ts';
import type { PdfDirectObject } from '../object/pdfObject.ts';
import type { XrefEntry } from '../testing/xrefEntries.ts';
import type { Entry } from './xrefWriter.ts';

import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { ByteWriter } from '../bytes/byteWriter.ts';
import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { processedBytesBudget } from '../error/workBudget.ts';
import { decodeStream } from '../filter/decodeStream.ts';
import { inflateZlib } from '../flate/inflate.ts';
import { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import { pdfInteger, pdfName } from '../object/pdfObject.ts';
import { ByteSource } from '../parse/byteSource.ts';
import { EndstreamIndex } from '../parse/endstreamIndex.ts';
import { DEFAULT_MAX_TOKEN_BYTES } from '../parse/lexer.ts';
import { DEFAULT_MAX_OBJECT_VALUES } from '../parse/parseObject.ts';
import { serializeObject } from '../serialize/serializeObject.ts';
import { inOperationOf } from '../testing/inOperation.ts';
import { latin1Bytes, latin1Text } from '../testing/pdfBuilder.ts';
import { entryList } from '../testing/xrefEntries.ts';
import { readClassicSection as readClassicSectionRaw } from '../xref/classicSection.ts';
import { readXrefStream as readXrefStreamRaw } from '../xref/xrefStream.ts';

import { byteWidth, fieldWidths, idArray, indexRuns, predictedCoveringStream, streamData, writeCoveringTable, writeTable } from './xrefWriter.ts';

const readClassicSection = inOperationOf(readClassicSectionRaw);
const readXrefStream = inOperationOf(readXrefStreamRaw);

const ignore = (): void => {
  // The sections written here are well formed; a warning would show in the entries compared.
};

const context = {
  warn: ignore,
  maxTokenBytes: DEFAULT_MAX_TOKEN_BYTES,
  maxObjectBytes: Number.POSITIVE_INFINITY,
  names: new Map<string, Uint8Array>(),
  maxNesting: 256,
  maxObjectValues: DEFAULT_MAX_OBJECT_VALUES,
  maxDecodedBytes: 1 << 26,
};

// The cross-reference stream at the start of `bytes`, read as a load reads it.
const readStreamOf = (bytes: Uint8Array) => {
  const source = new ByteSource(bytes);
  return readXrefStream(source, 0, { ...context, endstreams: new EndstreamIndex(source) });
};

const written = (write: (writer: ByteWriter) => void): string => {
  const writer = new ByteWriter();
  write(writer);
  return latin1Text(writer.toUint8Array());
};

const integers = (value: PdfDirectObject): ReadonlyArray<number> =>
  value.kind === 'array' ? value.items.map(item => (item.kind === 'integer' ? item.value : Number.NaN)) : [];

const TYPES = { 0: 'free', 1: 'file', 2: 'compressed' } as const;

// The entry a reader gives back for a written one (ISO 32000-1:2008, 7.5.8.3, Table 18).
const asRead = (entry: Entry): XrefEntry => ({
  objectNumber: entry.objectNumber,
  type: TYPES[entry.type],
  location: entry.field,
  generation: entry.generation,
});

// ISO 32000-1:2008, 7.5.4: the unused entry "0000000000 65535 f" that fills a number without an object.
const UNUSED = { type: 0, field: 0, generation: 65_535 } as const;

// The rows of a covering stream built independently: every number from 0 to size - 1, the given entry or the unused one.
const filled = (entries: ReadonlyMap<number, Entry>, size: number): Array<Entry> =>
  Array.from({ length: size }, (_, objectNumber) => entries.get(objectNumber) ?? { objectNumber, ...UNUSED });

const entryOf = (objectNumber: number, type: 0 | 1 | 2, field: number, generation: number): Entry => ({ objectNumber, type, field, generation });

// Entries with unique, ascending object numbers, as both writers receive them.
const entryLists = (types: fc.Arbitrary<0 | 1 | 2>, maxField: number): fc.Arbitrary<Array<Entry>> =>
  fc
    .uniqueArray(fc.nat({ max: 100_000 }), { maxLength: 40 })
    .chain(numbers =>
      fc.tuple(
        ...numbers
          .toSorted((left, right) => left - right)
          .map(objectNumber =>
            fc
              .tuple(types, fc.nat({ max: maxField }), fc.nat({ max: 65_535 }))
              .map(([type, field, generation]) => entryOf(objectNumber, type, field, generation)),
          ),
      ),
    );

// Writes one entry, of object 1, in a table of its own subsection and in a covering table.
const eitherTable = (entry: Entry): ReadonlyArray<(writer: ByteWriter) => void> => [
  writer => {
    writeTable(writer, [entry]);
  },
  writer => {
    writeCoveringTable(writer, new Map([[1, entry]]), 2);
  },
];

describe('cross-reference writing', () => {
  it('preserves both file identifiers in trailer order', () => {
    // ISO 32000-1:2008, 14.4: the first identifier is permanent and the second identifies the latest update.
    const identifiers = idArray([Uint8Array.of(0, 15, 255), Uint8Array.of(16, 128)]);
    expect(latin1Text(serializeObject(identifiers, { fractionDigits: 0 }))).toBe('[<000FFF> <1080>]');
  });

  it('finds field widths for more entries than a spread argument list holds', () => {
    const entries = Array.from({ length: 200_000 }, (_, objectNumber) => ({ objectNumber, type: 1, field: objectNumber * 300, generation: 0 }) as const);
    expect(fieldWidths(entries)).toStrictEqual([4, 1]);
  });

  it.each([
    [0, 1],
    [255, 1],
    [256, 2],
    [65_535, 2],
    [65_536, 3],
    [2 ** 32 - 1, 4],
    [2 ** 32, 5],
  ])('gives %i a field %i bytes wide', (value, width) => {
    expect(byteWidth(value)).toBe(width);
  });

  it('writes a table of one empty subsection for no entries, and one subsection per run of consecutive numbers', () => {
    const entries = [
      { objectNumber: 0, type: 0, field: 3, generation: 65_535 },
      { objectNumber: 1, type: 1, field: 15, generation: 2 },
      { objectNumber: 3, type: 0, field: 0, generation: 1 },
    ] as const;
    // ISO 32000-1:2008, 7.5.4: a subsection header gives the first number and the count, and each entry is "nnnnnnnnnn ggggg n eol", 20 bytes.
    expect([
      written(writer => {
        writeTable(writer, []);
      }),
      written(writer => {
        writeTable(writer, entries);
      }),
    ]).toStrictEqual(['xref\n0 0\n', 'xref\n0 2\n0000000003 65535 f \n0000000015 00002 n \n3 1\n0000000000 00001 f \n']);
  });

  it('writes a covering table with a line for every number below size, filling the gaps with unused entries', () => {
    const entries = new Map([
      [0, { objectNumber: 0, type: 0, field: 0, generation: 65_535 }],
      [2, { objectNumber: 2, type: 1, field: 1234, generation: 0 }],
    ] as const);
    expect(
      written(writer => {
        writeCoveringTable(writer, entries, 4);
      }),
    ).toBe('xref\n0 4\n0000000000 65535 f \n0000000000 65535 f \n0000001234 00000 n \n0000000000 65535 f \n');
  });

  // ISO 32000-1:2008, 7.5.4: an entry's offset has ten digits, so 9,999,999,999 is the largest a 20-byte entry holds.
  it('writes an offset of 9,999,999,999 in a 20-byte entry of either table and refuses 10,000,000,000', () => {
    const fits = entryOf(1, 1, 9_999_999_999, 0);
    const over = entryOf(1, 1, 10_000_000_000, 0);
    const line = '9999999999 00000 n \n';
    expect([
      line.length,
      written(writer => {
        writeTable(writer, [fits]);
      }),
      written(writer => {
        writeCoveringTable(writer, new Map([[1, fits]]), 2);
      }),
    ]).toStrictEqual([20, `xref\n1 1\n${line}`, `xref\n0 2\n0000000000 65535 f \n${line}`]);
    const writes = [
      (writer: ByteWriter): void => {
        writeTable(writer, [over]);
      },
      (writer: ByteWriter): void => {
        writeCoveringTable(writer, new Map([[1, over]]), 2);
      },
    ];
    for (const write of writes) {
      expect(() => written(write)).toThrow(InvalidArgumentError);
      expect(() => written(write)).toThrow(expect.objectContaining({ reason: 'table-offset-limit' }));
    }
  });

  // ISO 32000-1:2008, 7.5.4: "The maximum generation number is 65,535", in the entry's five digits.
  it('writes a generation of 65,535 in either table and refuses 65,536', () => {
    const fits = entryOf(1, 1, 7, 65_535);
    const over = entryOf(1, 1, 7, 65_536);
    expect(eitherTable(fits).map(write => written(write))).toStrictEqual([
      'xref\n1 1\n0000000007 65535 n \n',
      'xref\n0 2\n0000000000 65535 f \n0000000007 65535 n \n',
    ]);
    for (const write of eitherTable(over)) {
      expect(() => written(write)).toThrow(InvalidArgumentError);
      expect(() => written(write)).toThrow(expect.objectContaining({ reason: 'table-generation-limit' }));
    }
  });

  it('gives Index pairs for each run of consecutive numbers', () => {
    const runs = [[], [0, 1, 2, 5, 6], [4]].map(numbers => integers(indexRuns(numbers.map(objectNumber => entryOf(objectNumber, 1, 0, 0)))));
    expect(runs).toStrictEqual([[], [0, 3, 5, 2], [4, 1]]);
  });
});

// The dictionary entries and the decompressed, still predicted rows as hexadecimal, one row per item.
const predictedParts = (entries: ReadonlyMap<number, Entry>, size: number): readonly [string, Array<string>] => {
  const { dictionary, data } = predictedCoveringStream(entries, size);
  const head = latin1Text(serializeObject({ kind: 'dictionary', entries: new PdfDictionaryEntries(dictionary) }, { fractionDigits: 0 }));
  const rows = inflateZlib(data).data;
  const columns = rows.length / size;
  return [
    head,
    Array.from({ length: size }, (_, row) =>
      Array.from(rows.subarray(row * columns, (row + 1) * columns), byte => byte.toString(16).padStart(2, '0')).join(' '),
    ),
  ];
};

// The entries readXrefStream gives for the predicted stream written as a whole object.
const readPredicted = (entries: ReadonlyMap<number, Entry>, size: number): ReadonlyArray<XrefEntry> => {
  const { dictionary, data } = predictedCoveringStream(entries, size);
  const value = serializeObject(
    {
      kind: 'stream',
      dictionary: new PdfDictionaryEntries([[pdfName('Type').bytes, pdfName('XRef')], [pdfName('Size').bytes, pdfInteger(size)], ...dictionary]),
      data,
    },
    { fractionDigits: 0 },
  );
  return entryList(readStreamOf(latin1Bytes(`9 0 obj\n${latin1Text(value)}\nendobj\n`)).entries);
};

describe('cross-reference stream data', () => {
  // One row of the largest safe width asks for an array every runtime refuses, without the test holding one.
  it('throws ResourceLimitError allocation-failed with the bytes asked for when the rows cannot be allocated', () => {
    let refusal: unknown;
    try {
      streamData([{ objectNumber: 1, type: 1, field: 15, generation: 0 }], [Number.MAX_SAFE_INTEGER - 1, 0]);
    } catch (error: unknown) {
      refusal = error;
    }
    expect(refusal).toBeInstanceOf(ResourceLimitError);
    expect(refusal).toMatchObject({ reason: 'allocation-failed', length: Number.MAX_SAFE_INTEGER });
  });
});

describe('predicted cross-reference streams', () => {
  it('writes one-byte offsets as rows that each subtract the row above, wrapping below zero', () => {
    const entries = new Map([
      [0, entryOf(0, 0, 0, 65_535)],
      [1, entryOf(1, 1, 200, 0)],
      [2, entryOf(2, 2, 3, 1)],
    ]);
    // ISO 32000-1:2008, 7.4.4.4: each row starts with the PNG algorithm tag, 2 for Up, and each byte is the difference from the byte above it, the row above the first being zeros.
    expect(predictedParts(entries, 4)).toStrictEqual([
      '<</W[1 1 2]/Filter/FlateDecode/DecodeParms<</Predictor 12/Columns 4>>>>',
      ['02 00 00 ff ff', '02 01 c8 01 01', '02 01 3b 00 01', '02 fe fd ff fe'],
    ]);
    expect(readPredicted(entries, 4)).toStrictEqual(filled(entries, 4).map(entry => asRead(entry)));
  });

  it.each([
    [255, '<</W[1 1 2]/Filter/FlateDecode/DecodeParms<</Predictor 12/Columns 4>>>>', ['02 00 00 ff ff', '02 01 ff 01 01']],
    [256, '<</W[1 2 2]/Filter/FlateDecode/DecodeParms<</Predictor 12/Columns 5>>>>', ['02 00 00 00 ff ff', '02 01 01 00 01 01']],
    [65_535, '<</W[1 2 2]/Filter/FlateDecode/DecodeParms<</Predictor 12/Columns 5>>>>', ['02 00 00 00 ff ff', '02 01 ff ff 01 01']],
    [65_536, '<</W[1 3 2]/Filter/FlateDecode/DecodeParms<</Predictor 12/Columns 6>>>>', ['02 00 00 00 00 ff ff', '02 01 01 00 00 01 01']],
    [2 ** 24 - 1, '<</W[1 3 2]/Filter/FlateDecode/DecodeParms<</Predictor 12/Columns 6>>>>', ['02 00 00 00 00 ff ff', '02 01 ff ff ff 01 01']],
    [2 ** 24, '<</W[1 4 2]/Filter/FlateDecode/DecodeParms<</Predictor 12/Columns 7>>>>', ['02 00 00 00 00 00 ff ff', '02 01 01 00 00 00 01 01']],
  ])('writes an offset of %i in a second field as wide as it needs', (offset, head, rows) => {
    const entries = new Map([[1, entryOf(1, 1, offset, 0)]]);
    expect([predictedParts(entries, 2), readPredicted(entries, 2)]).toStrictEqual([[head, rows], filled(entries, 2).map(entry => asRead(entry))]);
  });

  it.each([
    // A tag byte, a type, an offset of two bytes and a generation of two: 10,922 rows a piece.
    ['stream', 21_843, 1, predictedCoveringStream],
    ['stream', 21_844, 2, predictedCoveringStream],
    // 3,277 lines of 20 bytes a piece.
    [
      'table',
      6553,
      1,
      (entries: ReadonlyMap<number, Entry>, size: number, meter: Pick<WorkMeter, 'poll'>): void => {
        writeCoveringTable(new ByteWriter(), entries, size, meter);
      },
    ],
    [
      'table',
      6554,
      2,
      (entries: ReadonlyMap<number, Entry>, size: number, meter: Pick<WorkMeter, 'poll'>): void => {
        writeCoveringTable(new ByteWriter(), entries, size, meter);
      },
    ],
  ] as const)('asks whether to stop after each 64 KiB of rows: a %s of %i, %i times', (_, size, times, write) => {
    let asked = 0;
    write(new Map([[5, entryOf(5, 1, 300, 0)]]), size, {
      poll: () => {
        asked++;
      },
    });
    expect(asked).toBe(times);
  });

  it('gives an entry at size no row and no width', () => {
    const entries = new Map([
      [0, entryOf(0, 0, 0, 65_535)],
      [1, entryOf(1, 1, 15, 0)],
      [2, entryOf(2, 1, 65_536, 0)],
    ]);
    expect(predictedParts(entries, 2)).toStrictEqual([
      '<</W[1 1 2]/Filter/FlateDecode/DecodeParms<</Predictor 12/Columns 4>>>>',
      ['02 00 00 ff ff', '02 01 0f 01 01'],
    ]);
  });

  it.each([
    [65_535, '<</W[1 1 2]/Filter/FlateDecode/DecodeParms<</Predictor 12/Columns 4>>>>'],
    [65_536, '<</W[1 1 3]/Filter/FlateDecode/DecodeParms<</Predictor 12/Columns 5>>>>'],
  ])('widens the third field for an object stream index of %i', (index, head) => {
    const entries = new Map([[1, entryOf(1, 2, 7, index)]]);
    expect([predictedParts(entries, 2)[0], readPredicted(entries, 2)]).toStrictEqual([head, filled(entries, 2).map(entry => asRead(entry))]);
  });

  // Tagged rows of 6 bytes fill a 64 KiB piece after 10,922 rows, so these sizes end just before, at and after one or two piece boundaries.
  it.each([10_921, 10_922, 10_923, 21_844, 21_845])('predicts %i rows from the row above across piece boundaries', size => {
    const entries = new Map([
      [0, entryOf(0, 0, 7, 65_535)],
      [7, entryOf(7, 0, 0, 1)],
      [10_921, entryOf(10_921, 1, 65_000, 0)],
      [10_922, entryOf(10_922, 2, 9, 4)],
      [size - 1, entryOf(size - 1, 1, 300, 0)],
    ]);
    const { dictionary, data } = predictedCoveringStream(entries, size);
    const decoded = decodeStream(
      { kind: 'stream', dictionary: new PdfDictionaryEntries(dictionary), data },
      { maxDecodedBytes: 1 << 20, meter: processedBytesBudget(Number.MAX_SAFE_INTEGER), warn: ignore },
    );
    const expected = streamData(filled(entries, size), [2, 2]);
    // Every byte is compared; the first that differs is reported instead of a diff of some hundred thousand bytes.
    expect([decoded.length, decoded.findIndex((byte, index) => byte !== expected[index])]).toStrictEqual([expected.length, -1]);
  });
});

describe('properties', () => {
  it('reads back every entry of a cross-reference stream written from its entries', async () => {
    await fc.assert(
      fc.property(entryLists(fc.constantFrom(0, 1, 2), 2 ** 40 - 1), entries => {
        const widths = fieldWidths(entries);
        const data = latin1Text(streamData(entries, widths));
        const size = (entries.at(-1)?.objectNumber ?? 0) + 1;
        // ISO 32000-1:2008, 7.5.8.2, Table 17: Size, W and Index describe the rows.
        const dictionary = `/Type/XRef/Size ${String(size)}/W[1 ${String(widths[0])} ${String(widths[1])}]/Index[${integers(indexRuns(entries)).join(' ')}]/Length ${String(data.length)}`;
        const bytes = latin1Bytes(`9 0 obj\n<<${dictionary}>>\nstream\n${data}\nendstream\nendobj\n`);
        expect(entryList(readStreamOf(bytes).entries)).toStrictEqual(entries.map(entry => asRead(entry)));
      }),
    );
  });

  it('reads back every entry of a classic table written from its entries, each 20 bytes long', async () => {
    await fc.assert(
      fc.property(entryLists(fc.constantFrom(0, 1), 9_999_999_999), entries => {
        const table = written(writer => {
          writeTable(writer, entries);
        });
        const section = readClassicSection(new ByteSource(latin1Bytes(`${table}trailer\n<</Size 1>>\n`)), 0, context);
        expect([entryList(section.entries), section.entryLengths]).toStrictEqual([entries.map(entry => asRead(entry)), entries.length === 0 ? [] : [20]]);
      }),
    );
  });

  it('reads back every entry of a predicted cross-reference stream with the gaps filled', async () => {
    await fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 200 }),
        fc.uniqueArray(fc.tuple(fc.nat({ max: 199 }), fc.constantFrom(0, 1, 2), fc.nat({ max: 2 ** 32 - 1 }), fc.nat({ max: 65_535 })), {
          selector: ([objectNumber]) => objectNumber,
          maxLength: 30,
        }),
        (size, rows) => {
          const entries = new Map(rows.map(([objectNumber, type, field, generation]) => [objectNumber, entryOf(objectNumber, type, field, generation)]));
          expect(readPredicted(entries, size)).toStrictEqual(filled(entries, size).map(entry => asRead(entry)));
        },
      ),
    );
  });
});
