import type { LoadWarning } from '../parse/loadWarning.ts';
import type { XrefEntry } from '../testing/xrefEntries.ts';
import type { IndexEntry } from './objectIndex.ts';
import type { XrefSection } from './xrefSection.ts';

import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { PdfDictionaryEntries } from '../object/pdfObject.ts';
import { ByteSource } from '../parse/byteSource.ts';
import { EndstreamIndex } from '../parse/endstreamIndex.ts';
import { DEFAULT_MAX_TOKEN_BYTES } from '../parse/lexer.ts';
import { DEFAULT_MAX_OBJECT_VALUES } from '../parse/parseObject.ts';
import { inOperationOf } from '../testing/inOperation.ts';
import { buildPdf, latin1Bytes } from '../testing/pdfBuilder.ts';
import { entryTable, indexOfEntries } from '../testing/xrefEntries.ts';

import { ABSENT, COMPRESSED, FREE, IN_FILE, ObjectIndex, validateHeaders as validateHeadersRaw } from './objectIndex.ts';
import { defaultMaxRecoveredObjects, reconstructIndex as reconstructIndexRaw } from './recover.ts';
import { readSectionChain as readSectionChainRaw, searchOrder } from './sectionChain.ts';

const validateHeaders = inOperationOf(validateHeadersRaw);
const readSectionChain = inOperationOf(readSectionChainRaw);
const reconstructIndex = inOperationOf(reconstructIndexRaw);

const entry = (objectNumber: number, type: XrefEntry['type'], [location, generation] = [0, 0]): XrefEntry => ({ objectNumber, type, location, generation });

interface Validation {
  mismatch: ReturnType<typeof validateHeaders>;
  freed: Array<number>;
}

const offsetOf = (offsets: ReadonlyMap<number, number>, objectNumber: number): number => offsets.get(objectNumber) ?? 0;

const validate = (text: string, index: ObjectIndex, headers: 'all' | 'on-read' = 'all'): Validation => {
  const freed: Array<number> = [];
  const mismatch = validateHeaders(new ByteSource(latin1Bytes(text)), index, {
    skip: new Map([[99, 7]]),
    offsetZero: number => {
      freed.push(number);
    },
    headers,
  });
  return { mismatch, freed };
};

const mismatchOf = (text: string, entries: Array<XrefEntry>): ReturnType<typeof validateHeaders> => validate(text, indexOfEntries(entries)).mismatch;

const section = (entries: ReadonlyArray<XrefEntry>): XrefSection => ({
  kind: 'classic',
  offset: 0,
  entries: entryTable(entries),
  trailer: new PdfDictionaryEntries([]),
  trailerStart: 0,
  trailerEnd: 0,
});

const views = (index: ObjectIndex): Array<IndexEntry> => [index.get(1), index.get(2), index.get(3)];

describe('object index', () => {
  it('keeps the first entry for each object number, free entries included', () => {
    const index = indexOfEntries(
      [entry(1, 'file', [10, 0]), entry(3, 'free'), entry(1, 'file', [99, 0]), entry(3, 'file', [50, 0]), entry(4, 'compressed', [7, 2])],
      5,
    );
    expect([index.get(1), index.get(3), index.get(4), index.get(2), index.get(99)]).toStrictEqual([
      { type: IN_FILE, location: 15, generation: 0 },
      { type: FREE, location: 0, generation: 0 },
      { type: COMPRESSED, location: 7, generation: 2 },
      { type: ABSENT, location: 0, generation: 0 },
      { type: ABSENT, location: 0, generation: 0 },
    ]);
    expect([index.size, index.dense, [...index.inUse()]]).toStrictEqual([5, true, [1, 4]]);
  });

  it('uses sorted arrays for sparse numbering', () => {
    const entries = [
      entry(50_000_000, 'file', [100, 0]),
      ...Array.from({ length: 10 }, (_, number) => entry(number + 1, 'file', [number * 10 + 20, 0])),
      entry(50_000_000, 'free'),
    ];
    const index = indexOfEntries(entries);
    expect([index.dense, index.size, index.get(50_000_000).location, index.get(7).location, index.get(11).type]).toStrictEqual([
      false,
      50_000_001,
      100,
      80,
      ABSENT,
    ]);
    expect([...index.inUse()]).toStrictEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 50_000_000]);
  });

  it('accepts offsets on white space before a header and frees entries with offset 0', () => {
    const pdf = buildPdf([
      {
        xref: 'classic',
        objects: [
          { number: 1, body: '<<>>' },
          { number: 2, body: '5' },
        ],
      },
    ]);
    const offset = offsetOf(pdf.offsets, 2);
    const index = indexOfEntries([entry(1, 'file', [0, 0]), entry(2, 'file', [offset - 1, 0])]);
    expect(validate(pdf.text, index)).toStrictEqual({ mismatch: undefined, freed: [1] });
    expect(index.get(1).type).toBe(FREE);
  });

  it('reports the first entry that does not point at its header', () => {
    const pdf = buildPdf([
      {
        xref: 'classic',
        objects: [
          { number: 1, body: '<<>>' },
          { number: 2, body: '5' },
        ],
      },
    ]);
    const offset = offsetOf(pdf.offsets, 2);
    expect(mismatchOf(pdf.text, [entry(2, 'file', [offset + 1, 0])])).toStrictEqual({ objectNumber: 2, offset: offset + 1 });
    expect(mismatchOf(pdf.text, [entry(2, 'file', [offset, 1])])).toStrictEqual({ objectNumber: 2, offset });
    expect(mismatchOf(pdf.text, [entry(1, 'file', [offset, 0])])).toStrictEqual({ objectNumber: 1, offset });
    expect(mismatchOf(pdf.text, [entry(1, 'file', [1_000_000, 0])])).toStrictEqual({ objectNumber: 1, offset: 1_000_000 });
    const first = offsetOf(pdf.offsets, 1);
    expect(mismatchOf(pdf.text, [entry(2, 'file', [offset + 1, 0]), entry(1, 'file', [first + 1, 0])])).toStrictEqual({ objectNumber: 1, offset: first + 1 });
  });

  it('reads a token longer than maxTokenBytes at an entry offset as a mismatch', () => {
    const source = new ByteSource(latin1Bytes('%\n1234 0 obj null endobj\n12345 0 obj null endobj\n'));
    const validation = {
      skip: new Map<number, number>(),
      offsetZero: (): void => {
        throw new Error('no entry has offset 0');
      },
    };
    const mismatch = (objectNumber: number, offset: number): ReturnType<typeof validateHeaders> =>
      validateHeaders(source, indexOfEntries([entry(objectNumber, 'file', [offset, 0])]), validation, {
        maxTokenBytes: 4,
        maxObjectBytes: Number.POSITIVE_INFINITY,
      });
    expect(mismatch(1234, 2)).toBeUndefined();
    expect(mismatch(12_345, 25)).toStrictEqual({ objectNumber: 12_345, offset: 25 });
  });

  it('reads a string past maxObjectBytes at an entry offset as a mismatch', () => {
    const source = new ByteSource(latin1Bytes('%\n(abc) 0 obj null endobj\n(abcd) 0 obj null endobj\n'));
    const validation = {
      skip: new Map<number, number>(),
      offsetZero: (): void => {
        throw new Error('no entry has offset 0');
      },
    };
    const mismatch = (offset: number): ReturnType<typeof validateHeaders> =>
      validateHeaders(source, indexOfEntries([entry(1, 'file', [offset, 0])]), validation, { maxTokenBytes: 4, maxObjectBytes: 3 });
    expect([mismatch(2), mismatch(26)]).toStrictEqual([
      { objectNumber: 1, offset: 2 },
      { objectNumber: 1, offset: 26 },
    ]);
  });

  it('checks neither compressed entries nor in-file entries at or past the end of the file as headers', () => {
    const pdf = buildPdf([{ xref: 'classic', objects: [{ number: 1, body: '<<>>' }] }]);
    expect(mismatchOf(pdf.text, [entry(1, 'compressed', [3, 0])])).toBeUndefined();
    expect(mismatchOf(pdf.text, [entry(1, 'file', [pdf.text.length, 0])])).toStrictEqual({ objectNumber: 1, offset: pdf.text.length });
  });

  it('drops an entry for a cross-reference stream number that points at another object', () => {
    const pdf = buildPdf([
      {
        xref: 'classic',
        objects: [
          { number: 1, body: '<<>>' },
          { number: 2, body: '5' },
        ],
      },
    ]);
    // The skip map gives offset 7 for object 99: an entry there is the stream's own and stays in use unchecked.
    const own = indexOfEntries([entry(99, 'file', [7, 0])]);
    const stream = indexOfEntries([entry(99, 'file', [offsetOf(pdf.offsets, 2), 0])]);
    const zero = indexOfEntries([entry(99, 'file', [0, 0])]);
    expect([validate(pdf.text, own), own.get(99)]).toStrictEqual([
      { mismatch: undefined, freed: [] },
      { type: IN_FILE, location: 7, generation: 0 },
    ]);
    expect([validate(pdf.text, stream), stream.get(99).type]).toStrictEqual([{ mismatch: undefined, freed: [] }, FREE]);
    // An entry with offset 0 for a cross-reference stream's number is dropped as pointing elsewhere, not reported as an offset of 0.
    expect([validate(pdf.text, zero), zero.get(99).type]).toStrictEqual([{ mismatch: undefined, freed: [] }, FREE]);
  });

  it('with on-read headers, reads only the entries for cross-reference stream numbers, leaving the others within the file to their reads', () => {
    const pdf = buildPdf([
      {
        xref: 'classic',
        objects: [
          { number: 1, body: '<<>>' },
          { number: 2, body: '5' },
        ],
      },
    ]);
    const wrong = offsetOf(pdf.offsets, 1) + 1;
    const entries = [entry(1, 'file', [wrong, 0]), entry(2, 'file', [offsetOf(pdf.offsets, 2), 0]), entry(3, 'file', [0, 0]), entry(99, 'file', [wrong, 0])];
    const index = indexOfEntries(entries);
    // Object 99's entry is dropped, which needs its header read; those of objects 1 and 2 are left unchecked, the wrong one included.
    expect([validate(pdf.text, index, 'on-read'), [index.headerChecked(1), index.headerChecked(2)], index.get(3).type, index.get(99).type]).toStrictEqual([
      { mismatch: undefined, freed: [3] },
      [false, false],
      FREE,
      FREE,
    ]);
    expect(validate(pdf.text, indexOfEntries(entries), 'all').mismatch).toStrictEqual({ objectNumber: 1, offset: wrong });
    const end = indexOfEntries([...entries, entry(4, 'file', [pdf.text.length, 0]), entry(5, 'file', [pdf.text.length - 1, 0])]);
    expect(validate(pdf.text, end, 'on-read').mismatch).toStrictEqual({ objectNumber: 4, offset: pdf.text.length });
  });

  it('lets an entry from an earlier section win and shifts in-file entries only', () => {
    const newest = section([entry(1, 'file', [10, 0]), entry(2, 'compressed', [9, 1])]);
    const oldestEntries = [entry(1, 'file', [20, 0]), entry(3, 'free', [5, 2]), entry(2, 'file', [30, 0])];
    const oldest = section(oldestEntries);
    const expected = [
      { type: IN_FILE, location: 14, generation: 0 },
      { type: COMPRESSED, location: 9, generation: 1 },
      { type: FREE, location: 5, generation: 2 },
    ];
    expect(views(ObjectIndex.fromSections([newest, oldest], 4))).toStrictEqual(expected);
    // An object numbered 5,000 makes the numbering sparse.
    const sparse = ObjectIndex.fromSections([newest, section([...oldestEntries, entry(5000, 'file', [40, 0])])], 4);
    expect([sparse.dense, views(sparse), sparse.get(5000)]).toStrictEqual([false, expected, { type: IN_FILE, location: 44, generation: 0 }]);
  });

  // ISO 32000-1:2008, 7.5.6: only the most recent copy is accessed. No object stream holds a member at index 2^32 - 1 or above, so an index beyond 2^32 - 1 is held as 2^32 - 1, which reading the member still refuses, and the index of a replaced entry is never used.
  it.each([
    ['dense', 10],
    ['sparse', 50_000],
  ])('holds object-stream indexes of 2^32 - 1 and 2^32 as 2^32 - 1 and ignores one on a replaced entry, %s', (_, high) => {
    const others = section([entry(high, 'file', [60, 0])]);
    const highest = ObjectIndex.fromSections([section([entry(2, 'compressed', [9, 4_294_967_295]), entry(3, 'compressed', [9, 4_294_967_296])]), others]);
    const replaced = ObjectIndex.fromSections([section([entry(2, 'file', [30, 0])]), section([entry(2, 'compressed', [9, 4_294_967_296])]), others]);
    expect([highest.dense, highest.get(2), highest.get(3), highest.get(high), replaced.get(2)]).toStrictEqual([
      high === 10,
      { type: COMPRESSED, location: 9, generation: 4_294_967_295 },
      { type: COMPRESSED, location: 9, generation: 4_294_967_295 },
      { type: IN_FILE, location: 60, generation: 0 },
      { type: IN_FILE, location: 30, generation: 0 },
    ]);
  });

  it('switches to sparse numbering above four slots per entry plus 1,024', () => {
    const at = indexOfEntries([entry(1027, 'file', [50, 0])]);
    const past = indexOfEntries([entry(1028, 'file', [50, 0])]);
    expect([at.dense, at.size, at.get(1027), at.get(1026).type]).toStrictEqual([true, 1028, { type: IN_FILE, location: 50, generation: 0 }, ABSENT]);
    expect([past.dense, past.size, past.get(1028), past.get(1027).type]).toStrictEqual([false, 1029, { type: IN_FILE, location: 50, generation: 0 }, ABSENT]);
  });

  it.each([
    ['dense', 10],
    ['sparse', 50_000],
  ])('lists free entries in ascending order and frees no number it does not hold, %s', (_, high) => {
    const index = indexOfEntries([entry(high, 'free'), entry(4, 'file', [9, 0]), entry(2, 'free'), entry(7, 'free'), entry(3, 'file', [8, 0])]);
    index.free(-1);
    index.free(high + 1);
    // 5 lies below the highest number but has no entry, so it stays absent in either layout.
    index.free(5);
    index.free(4);
    expect([[...index.freeEntries()], [...index.inUse()], index.get(-1), index.get(5).type]).toStrictEqual([
      [2, 4, 7, high],
      [3],
      { type: ABSENT, location: 0, generation: 0 },
      ABSENT,
    ]);
  });
});

// A classic original section, a cross-reference stream update with an object stream and a hybrid update, behind three bytes of junk that shift every offset.
const chainPdf = buildPdf([
  {
    xref: 'classic',
    objects: [
      { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
      { number: 2, body: '<</Type/Pages/Kids[]/Count 0>>' },
      { number: 3, generation: 2, body: '(three, first)' },
      { number: 5, body: '(five)' },
      { number: 6, body: '(six)' },
    ],
    free: [{ number: 4, generation: 1 }],
    trailer: '/Root 1 0 R',
  },
  {
    xref: 'stream',
    objects: [
      { number: 3, generation: 2, body: '(three, second)' },
      { number: 1080, body: '(far)' },
    ],
    objectStreams: [
      {
        number: 8,
        members: [
          { number: 7, body: '(seven)' },
          { number: 9, body: '(nine)' },
          { number: 6, body: '(six)' },
        ],
      },
    ],
    free: [{ number: 5, generation: 1 }],
    trailer: '/Root 1 0 R',
  },
  {
    xref: 'hybrid',
    objects: [
      { number: 10, body: '(ten)' },
      { number: 7, body: '(seven, top)' },
      { number: 13, body: '<</A 1' },
    ],
    objectStreams: [{ number: 11, members: [{ number: 12, body: '(twelve)' }] }],
    free: [{ number: 9, generation: 3 }],
    trailer: '/Root 1 0 R',
  },
]);

const chainContext = (warnings: Array<LoadWarning>): Parameters<typeof reconstructIndexRaw>[1] => ({
  warn: warning => {
    warnings.push(warning);
  },
  maxTokenBytes: DEFAULT_MAX_TOKEN_BYTES,
  maxObjectBytes: Number.POSITIVE_INFINITY,
  names: new Map(),
  maxNesting: 256,
  maxObjectValues: DEFAULT_MAX_OBJECT_VALUES,
  maxDecodedBytes: 1_048_576,
  maxObjectStreamMembers: 100,
  maxRecoveredObjects: defaultMaxRecoveredObjects(0),
});

// Every number from -1 to one past the highest, each as `get` answers it, against the entries listed as [number, type, location, generation] and ABSENT elsewhere.
const answers = (index: ObjectIndex): Array<IndexEntry> => Array.from({ length: index.size + 2 }, (_, position) => index.get(position - 1));
const expectedAnswers = (size: number, listed: ReadonlyArray<readonly [number, IndexEntry['type'], number, number]>): Array<IndexEntry> => {
  const byNumber = new Map(listed.map(([objectNumber, type, location, generation]) => [objectNumber, { type, location, generation }]));
  return Array.from({ length: size + 2 }, (_, position) => byNumber.get(position - 1) ?? { type: ABSENT, location: 0, generation: 0 });
};

describe('an index over a fixed file', () => {
  const source = new ByteSource(latin1Bytes(`JUN${chainPdf.text}`));

  // ISO 32000-1:2008, 7.5.4 and 7.5.8: the entries of every section, the newest first and a hybrid section's stream after its table (7.5.8.4), recorded before the entries were packed as they are parsed.
  it('answers every number as the section chain gives it', () => {
    const warnings: Array<LoadWarning> = [];
    const chain = readSectionChain(
      source,
      { startxref: chainPdf.sections.at(-1) ?? 0, shift: 3 },
      { ...chainContext(warnings), endstreams: new EndstreamIndex(source) },
    );
    const index = ObjectIndex.fromSections(searchOrder(chain), 3);
    const listed = [
      [0, FREE, 9, 65_535],
      [1, IN_FILE, 18, 0],
      [2, IN_FILE, 63, 0],
      [3, IN_FILE, 382, 2],
      [4, FREE, 0, 1],
      [5, FREE, 0, 1],
      [6, COMPRESSED, 8, 2],
      [7, IN_FILE, 776, 0],
      [8, IN_FILE, 437, 0],
      [9, FREE, 0, 3],
      [10, IN_FILE, 754, 0],
      [11, IN_FILE, 827, 0],
      [12, COMPRESSED, 11, 0],
      [13, IN_FILE, 804, 0],
      [1080, IN_FILE, 413, 0],
      [1081, IN_FILE, 545, 0],
      [1082, IN_FILE, 915, 0],
    ] as const;
    expect([index.size, index.dense, answers(index), [...index.inUse()], [...index.freeEntries()], warnings.map(warning => warning.code)]).toStrictEqual([
      1083,
      true,
      expectedAnswers(1083, listed),
      [1, 2, 3, 6, 7, 8, 10, 11, 12, 13, 1080, 1081, 1082],
      [0, 4, 5, 9],
      ['mixed-xref-chain', 'mixed-xref-chain'],
    ]);
  });

  it('answers every number as a reconstruction of the same file gives it', () => {
    const reconstruction = reconstructIndex(source, chainContext([]));
    const { index } = reconstruction;
    const listed = [
      [1, IN_FILE, 18, 0],
      [2, IN_FILE, 63, 0],
      [3, IN_FILE, 382, 2],
      [5, IN_FILE, 139, 0],
      [6, COMPRESSED, 8, 2],
      [7, IN_FILE, 776, 0],
      [8, IN_FILE, 437, 0],
      [9, COMPRESSED, 8, 1],
      [10, IN_FILE, 754, 0],
      [11, IN_FILE, 827, 0],
      [12, COMPRESSED, 11, 0],
      [1080, IN_FILE, 413, 0],
      [1081, IN_FILE, 545, 0],
      [1082, IN_FILE, 915, 0],
    ] as const;
    expect([
      index.size,
      index.dense,
      answers(index),
      [...index.inUse()],
      [...index.freeEntries()],
      reconstruction.objects,
      reconstruction.objectStreams,
      reconstruction.ambiguous,
      reconstruction.unreadable,
      reconstruction.catalogs,
    ]).toStrictEqual([1083, false, expectedAnswers(1083, listed), [1, 2, 3, 5, 6, 7, 8, 9, 10, 11, 12, 1080, 1081, 1082], [], 14, 2, [3, 7], [13], [1]]);
  });
});

describe('a reconstructed index', () => {
  // Two objects allow 4 * 2 + 1,024 = 1,032 slots. Object 1 has two copies, so a limit counted from the three copies (1,036 slots) would keep the second file dense.
  it.each([
    [1031, true],
    [1032, false],
  ])('switches to sparse numbering above four slots per object plus 1,024, highest %i', (far, dense) => {
    const text = `%PDF-1.4\n1 0 obj (one) endobj\n1 0 obj (one) endobj\n${String(far)} 0 obj (far) endobj\n`;
    const { index } = reconstructIndex(new ByteSource(latin1Bytes(text)), chainContext([]));
    expect([index.dense, index.size, index.get(1), index.get(far), index.get(far - 1).type]).toStrictEqual([
      dense,
      far + 1,
      { type: IN_FILE, location: 30, generation: 0 },
      { type: IN_FILE, location: 51, generation: 0 },
      ABSENT,
    ]);
  });
});

// A field of a cross-reference stream entry, `width` bytes with the high-order byte first (ISO 32000-1:2008, 7.5.8.3).
const field = (value: number, width: number): Array<number> =>
  Array.from({ length: width }, (_, position) => Math.floor(value / 256 ** (width - 1 - position)) % 256);

describe('properties', () => {
  // ISO 32000-1:2008, 7.5.4 and 7.5.8: sections written here from generated entries, the oldest first, each naming the one before it as Prev, behind `shift` bytes of junk.
  interface GeneratedEntry {
    readonly type: 0 | 1 | 2;
    readonly location: number;
    readonly generation: number;
  }
  interface GeneratedSection {
    readonly kind: 'classic' | 'stream';
    readonly subsections: ReadonlyArray<{ readonly first: number; readonly entries: ReadonlyArray<GeneratedEntry> }>;
  }

  const firstNumber = fc.oneof(fc.integer({ min: 0, max: 300 }), fc.integer({ min: 0, max: 20_000 }));
  const classicEntry = fc.record({
    type: fc.constantFrom<0 | 1>(0, 1),
    location: fc.integer({ min: 0, max: 9_999_999_999 }),
    generation: fc.integer({ min: 0, max: 65_535 }),
  });
  // A free generation may pass 65,535 and a compressed entry's index 2^32 - 1, the bounds the index holds them within.
  const streamEntry = fc.oneof(
    fc.record({ type: fc.constantFrom<0 | 1>(0, 1), location: fc.integer({ min: 0, max: 2 ** 40 }), generation: fc.integer({ min: 0, max: 4_294_967_295 }) }),
    fc.record({ type: fc.constant<2>(2), location: fc.integer({ min: 0, max: 20_000 }), generation: fc.integer({ min: 0, max: 2 ** 33 }) }),
  );
  const subsections = (entry: fc.Arbitrary<GeneratedEntry>): fc.Arbitrary<GeneratedSection['subsections']> =>
    fc.array(fc.record({ first: firstNumber, entries: fc.array(entry, { maxLength: 8 }) }), { minLength: 1, maxLength: 3 });
  const sectionOf = fc.oneof(
    subsections(classicEntry).map((list): GeneratedSection => ({ kind: 'classic', subsections: list })),
    subsections(streamEntry).map((list): GeneratedSection => ({ kind: 'stream', subsections: list })),
  );

  // The text of `sections`, each written at its offset from the header, and the offset of the newest.
  const written = (sections: ReadonlyArray<GeneratedSection>): { readonly text: string; readonly startxref: number } => {
    let text = '%PDF-1.7\n';
    let previous: number | undefined;
    for (const [number, section] of sections.entries()) {
      const offset = text.length;
      const prev = previous === undefined ? '' : `/Prev ${String(previous)}`;
      if (section.kind === 'classic') {
        text += 'xref\n';
        for (const { first, entries } of section.subsections) {
          text += `${String(first)} ${String(entries.length)}\n`;
          for (const { type, location, generation } of entries) {
            text += `${String(location).padStart(10, '0')} ${String(generation).padStart(5, '0')} ${type === 1 ? 'n' : 'f'} \n`;
          }
        }
        text += `trailer\n<</Size 1${prev}>>\n`;
      } else {
        const index = section.subsections.flatMap(({ first, entries }) => [first, entries.length]);
        const data = section.subsections.flatMap(({ entries }) =>
          entries.flatMap(({ type, location, generation }) => [type, ...field(location, 6), ...field(generation, 5)]),
        );
        text += `${String(30_000 + number)} 0 obj\n<</Type/XRef/Size 1/W[1 6 5]/Index[${index.join(' ')}]/Length ${String(data.length)}${prev}>>\nstream\n`;
        text += `${String.fromCodePoint(...data)}\nendstream\nendobj\n`;
      }
      previous = offset;
    }
    return { text: `${text}startxref\n${String(previous ?? 0)}\n%%EOF\n`, startxref: previous ?? 0 };
  };

  // Every listed number, the numbers either side of it and the numbers past the highest, and every number up to 2,048, so that both layouts are probed where entries are absent too.
  it('answers every number as the first entry the generated sections list for it, newest section first', async () => {
    await fc.assert(
      fc.property(fc.array(sectionOf, { minLength: 1, maxLength: 3 }), fc.integer({ min: 0, max: 64 }), (sections, shift) => {
        const { text, startxref } = written(sections);
        const source = new ByteSource(latin1Bytes(`${'J'.repeat(shift)}${text}`));
        const chain = readSectionChain(source, { startxref, shift }, { ...chainContext([]), endstreams: new EndstreamIndex(source) });
        const index = ObjectIndex.fromSections(searchOrder(chain), shift);
        const model = new Map<number, IndexEntry>();
        for (const section of sections.toReversed()) {
          for (const { first, entries } of section.subsections) {
            for (const [position, { type, location, generation }] of entries.entries()) {
              if (!model.has(first + position)) {
                const code = type === 0 ? FREE : type === 1 ? IN_FILE : COMPRESSED;
                const held = code === FREE ? Math.min(generation, 65_535) : code === COMPRESSED ? Math.min(generation, 4_294_967_295) : generation;
                model.set(first + position, { type: code, location: code === IN_FILE ? location + shift : location, generation: held });
              }
            }
          }
        }
        const size = Math.max(-1, ...model.keys()) + 1;
        const probes = new Set([...Array.from({ length: 2050 }, (_, position) => position - 1), size, size + 1]);
        for (const objectNumber of model.keys()) {
          probes
            .add(objectNumber - 1)
            .add(objectNumber)
            .add(objectNumber + 1);
        }
        const numbers = [...probes].toSorted((left, right) => left - right);
        const listed = [...model.entries()].toSorted(([left], [right]) => left - right);
        expect([index.size, numbers.map(objectNumber => index.get(objectNumber)), [...index.inUse()], [...index.freeEntries()]]).toStrictEqual([
          size,
          numbers.map(objectNumber => model.get(objectNumber) ?? { type: ABSENT, location: 0, generation: 0 }),
          listed.flatMap(([objectNumber, item]) => (item.type === FREE ? [] : [objectNumber])),
          listed.flatMap(([objectNumber, item]) => (item.type === FREE ? [objectNumber] : [])),
        ]);
      }),
    );
  });

  const entryOf = fc.record({
    objectNumber: fc.integer({ min: 0, max: 3000 }),
    type: fc.constantFrom<XrefEntry['type']>('free', 'file', 'compressed'),
    location: fc.integer({ min: 0, max: 1_000_000 }),
    generation: fc.integer({ min: 0, max: 65_535 }),
  });

  // Up to 20 entries numbered up to 3,000 fall on both sides of the dense limit of 4 slots per entry plus 1,024.
  it('agrees with a first-wins map on every number, in both the dense and the sparse layout', async () => {
    await fc.assert(
      fc.property(fc.array(entryOf, { maxLength: 20 }), fc.integer({ min: 0, max: 5000 }), (entries, shift) => {
        const model = new Map<number, XrefEntry>();
        for (const item of entries) {
          if (!model.has(item.objectNumber)) {
            model.set(item.objectNumber, item);
          }
        }
        const index = indexOfEntries(entries, shift);
        const types = { free: FREE, file: IN_FILE, compressed: COMPRESSED } as const;
        const expected = (objectNumber: number): IndexEntry => {
          const item = model.get(objectNumber);
          if (item === undefined) {
            return { type: ABSENT, location: 0, generation: 0 };
          }
          return { type: types[item.type], location: item.type === 'file' ? item.location + shift : item.location, generation: item.generation };
        };
        const numbers = Array.from({ length: index.size + 2 }, (_, position) => position - 1);
        const sorted = [...model.values()].toSorted((left, right) => left.objectNumber - right.objectNumber);
        expect([numbers.map(objectNumber => index.get(objectNumber)), [...index.inUse()], [...index.freeEntries()]]).toStrictEqual([
          numbers.map(objectNumber => expected(objectNumber)),
          sorted.flatMap(item => (item.type === 'free' ? [] : [item.objectNumber])),
          sorted.flatMap(item => (item.type === 'free' ? [item.objectNumber] : [])),
        ]);
      }),
    );
  });
});
