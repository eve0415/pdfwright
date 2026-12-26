import type { RandomAccessSource } from '../parse/sourcePages.ts';
import type { TestObject } from '../testing/pdfBuilder.ts';
import type { LoadedDocument, LoadOptions } from './loadDocument.ts';

import { describe, expect, it } from 'vitest';

import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { HeldBytes } from '../operation/heldBytes.ts';
import { buildPdf, latin1Bytes, latin1Text } from '../testing/pdfBuilder.ts';

import { documentHolders } from './documentHeld.ts';
import { internalsOf } from './documentInternals.ts';
import { loadDocument, loadDocumentHeld } from './loadDocument.ts';

// A bound no load here comes near, so that the ledger refuses nothing and its holders take through it.
const LARGE = { maxBytes: 2 ** 40, reason: 'max-processed-bytes', call: 'loadDocument' } as const;

// The catalog, an empty page tree and `count` null objects numbered from 3.
const objects = (count: number): Array<TestObject> => [
  { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
  { number: 2, body: '<</Type/Pages/Kids[]/Count 0>>' },
  ...Array.from({ length: count }, (_, at) => ({ number: 3 + at, body: 'null' })),
];

// A classic table of 259 entries, objects 0 to 258 (ISO 32000-1:2008, 7.5.4), so that its columns grow from room for 256 entries to room for 512 for the last three, holding both until the copy ends, which is more than the 512 entries' room beside the index of 259 numbers.
const entries = buildPdf([{ xref: 'classic', trailer: '/Root 1 0 R', objects: objects(256) }]).bytes;

// A file of 6 entries, one of them for object 10,000,000, so that its index keeps a slot for each entry rather than for each object number.
const sparse = buildPdf([
  { xref: 'classic', trailer: '/Root 1 0 R', objects: objects(1) },
  { xref: 'classic', trailer: '/Root 1 0 R', objects: [{ number: 10_000_000, body: 'null' }, ...objects(0).slice(1)] },
]).bytes;

// The same file with no startxref, so that a reconstruction builds the index of the 4 objects it finds.
const damagedSparse = latin1Bytes(latin1Text(sparse).replaceAll('startxref', 'startxrex'));

// A classic table of 303 entries whose last in-use entry's offset is moved by 2, so that the reading of the chain builds its index and then throws at that entry's header, and the load reconstructs.
const misplaced = (() => {
  const text = buildPdf([{ xref: 'classic', trailer: '/Root 1 0 R', objects: objects(300) }]).text;
  const at = text.lastIndexOf(' 00000 n');
  return latin1Bytes(`${text.slice(0, at - 10)}${String(Number(text.slice(at - 10, at)) + 2).padStart(10, '0')}${text.slice(at)}`);
})();

// 1,100 objects with no startxref, so that a reconstruction finds 1,100 copies and its table grows from room for 1,024 rows to room for 2,048, holding both until the copy ends.
const damaged = latin1Bytes(buildPdf([{ xref: 'classic', trailer: '/Root 1 0 R', objects: objects(1098) }]).text.replace('startxref', 'startxrex'));

// A file with no startxref whose object 3 is a stream whose Length does not hold, so that the reconstruction searches for its endstream through an index of its own.
const damagedStream = latin1Bytes(
  buildPdf([
    { xref: 'classic', trailer: '/Root 1 0 R', objects: [...objects(0), { number: 3, body: '<</Length 1>>\nstream\nabcdefgh\nendstream' }] },
  ]).text.replace('startxref', 'startxrex'),
);

// Junk before the header, which the load keeps a warning of; a first object in the file whose stream data has a Length that does not hold, so that the check for a linearization dictionary searches for its endstream through the endstream index; and a catalog with a literal string of 5 bytes and a hexadecimal string of 3, which one parse holds together.
const everyHolder = latin1Bytes(
  `%junk\n${
    buildPdf([
      {
        xref: 'classic',
        trailer: '/Root 1 0 R',
        objects: [
          { number: 3, body: '<</Length 1>>\nstream\nabcdefgh\nendstream' },
          { number: 1, body: '<</Type/Catalog/Pages 2 0 R/Lang(en-US)/X<414243>>>' },
          { number: 2, body: '<</Type/Pages/Kids[]/Count 0>>' },
        ],
      },
    ]).text
  }`,
);

// A file whose object 3, which the load does not read, is a string of 5,000 bytes.
const longString = latin1Bytes(
  buildPdf([{ xref: 'classic', trailer: '/Root 1 0 R', objects: [...objects(0), { number: 3, body: `(${'a'.repeat(5000)})` }] }]).text,
);

// `bytes` as a RandomAccessSource read in pages of 4,096 bytes, the least `sourcePageBytes` takes.
const randomAccess = (bytes: Uint8Array): RandomAccessSource => ({
  byteLength: bytes.length,
  read(offset, target) {
    target.set(bytes.subarray(offset, offset + target.length));
    return target.length;
  },
});
const PAGED = { sourcePageBytes: 4096 } as const satisfies LoadOptions;

// What a load of `input` under a LARGE ledger counts: the ledger's peak, each holder's peak, and what the ledger and each holder still take once the load returns.
interface Counted {
  readonly peak: number;
  readonly used: number;
  readonly holders: Readonly<Record<string, readonly [number, number]>>;
}

const counted = (input: Uint8Array | RandomAccessSource, options: LoadOptions = {}): Counted => {
  const held = new HeldBytes(LARGE);
  loadDocumentHeld(input, options, held);
  return {
    peak: held.peakBytes,
    used: held.usedBytes,
    holders: Object.fromEntries(held.accounts.map(({ holder, peakBytes, rawBytes }) => [holder, [peakBytes, rawBytes] as const])),
  };
};

// What a load returns that a bound must not change: its structure, warnings, limits other than the held ones, charges and pages.
const result = (document: LoadedDocument) => {
  const { maxHeldBytes, maxLoadHeldBytes, ...limits } = document.limits;
  return {
    structure: document.structure,
    warnings: document.warnings,
    limits,
    loadSpent: document.loadSpent,
    pages: document.pageCount,
    held: [maxHeldBytes, maxLoadHeldBytes],
  };
};

// The class, reason and holder of what a load of `input` under `options` throws, the holder being what its detail names before "would hold"; undefined when it loads.
const refusal = (input: Uint8Array | RandomAccessSource, options: LoadOptions): readonly [boolean, string, string | undefined] | undefined => {
  try {
    loadDocument(input, options);
    return undefined;
  } catch (error: unknown) {
    if (!(error instanceof ResourceLimitError)) {
      throw error;
    }
    return [true, error.reason, /^(.*) would hold /u.exec(error.message)?.[1]];
  }
};

// The peak and the final count of the cross-reference index in a load of `input`.
const indexPeak = (input: Uint8Array): readonly [number, number] | undefined => counted(input).holders['The cross-reference index'];

describe('a load under a held-bytes ledger', () => {
  it('counts the entries of a classic table as they are packed, the old columns beside the new while they grow, and the index, giving everything back', () => {
    expect(counted(entries)).toStrictEqual({
      // 768 entries' room at 17 bytes while room for 256 grows to room for 512, more than the 512 entries' room beside the index of 259 numbers, 12,848.
      peak: 13_056,
      used: 0,
      holders: {
        'The cross-reference entries': [13_056, 0],
        'The cross-reference index': [4144, 0],
        'The recovered copies': [0, 0],
        'The load warnings': [0, 0],
        'The strings being parsed': [0, 0],
        'The endstream index': [0, 0],
        "The reconstruction's endstream index": [0, 0],
      },
    });
  });

  it('counts the rows of a reconstruction, the old rows beside the new while they grow, the index it builds and its warning, giving everything back', () => {
    expect(counted(damaged)).toStrictEqual({
      // 3,072 rows at 72 bytes while room for 1,024 grows to room for 2,048, more than the 2,048 rows beside the index of 1,101 numbers, 165,072.
      peak: 221_184,
      used: 0,
      holders: {
        'The cross-reference entries': [0, 0],
        'The cross-reference index': [17_616, 0],
        'The recovered copies': [221_184, 0],
        'The load warnings': [1280, 0],
        'The strings being parsed': [0, 0],
        'The endstream index': [0, 0],
        "The reconstruction's endstream index": [0, 0],
      },
    });
  });

  it('gives back the index of a reading that throws before a reconstruction builds its own', () => {
    expect(counted(misplaced)).toStrictEqual({
      // The table's room for 1,024 rows beside the reconstruction's index of 303 numbers, without the failed reading's index of 303.
      peak: 78_576,
      used: 0,
      holders: {
        'The cross-reference entries': [13_056, 0],
        'The cross-reference index': [4848, 0],
        'The recovered copies': [73_728, 0],
        'The load warnings': [1280, 0],
        'The strings being parsed': [0, 0],
        'The endstream index': [0, 0],
        "The reconstruction's endstream index": [0, 0],
      },
    });
    expect([refusal(misplaced, { maxLoadHeldBytes: 78_576 }), refusal(misplaced, { maxLoadHeldBytes: 78_575 })]).toStrictEqual([
      undefined,
      [true, 'max-held-bytes', 'The cross-reference index'],
    ]);
  });

  it('counts an index of sparse numbering for the entries it keeps, in the load and in later calls', () => {
    // Objects 0 to 3 and 10,000,000 at 20 bytes each, beside 4 bytes for each of the 6 entries of both sections while the index is built.
    expect([indexPeak(sparse), indexPeak(damagedSparse)]).toStrictEqual([
      [5 * 20 + 6 * 4, 0],
      [4 * 20, 0],
    ]);
    const parts = internalsOf(loadDocument(sparse, { maxHeldBytes: 1000 }));
    expect(parts === undefined ? undefined : documentHolders(parts)[0]).toStrictEqual(['The cross-reference index', 5 * 20]);
  });

  it('counts the index of endstream keywords a reconstruction keeps for its scan, giving it back', () => {
    expect(counted(damagedStream)).toStrictEqual({
      // The table's room for 1,024 rows, the index of 4 numbers and the search's entry, together.
      peak: 74_242,
      used: 0,
      holders: {
        'The cross-reference entries': [0, 0],
        'The cross-reference index': [64, 0],
        'The recovered copies': [73_728, 0],
        'The load warnings': [1280, 0],
        'The strings being parsed': [0, 0],
        'The endstream index': [0, 0],
        "The reconstruction's endstream index": [450, 0],
      },
    });
    // Without room for the search's entry the index keeps none, and the scan searches again.
    expect([refusal(damagedStream, { maxLoadHeldBytes: 73_792 }), refusal(damagedStream, { maxLoadHeldBytes: 73_791 })]).toStrictEqual([
      undefined,
      [true, 'max-held-bytes', 'The cross-reference index'],
    ]);
  });

  it('counts the source page cache, the endstream index, the warnings it keeps and the strings one parse holds together', () => {
    expect(counted(randomAccess(everyHolder), PAGED)).toStrictEqual({
      peak: 3403,
      used: 0,
      holders: {
        'The cross-reference entries': [272, 0],
        'The cross-reference index': [64, 0],
        'The recovered copies': [0, 0],
        // The junk before the header and the Length that does not hold.
        'The load warnings': [2560, 0],
        // The catalog's 5 and 3 bytes, together.
        'The strings being parsed': [8, 0],
        // The file, one page.
        'The source page cache': [329, 0],
        'The endstream index': [450, 0],
        "The reconstruction's endstream index": [0, 0],
      },
    });
  });

  it('returns what a load without one returns', () => {
    for (const [input, options] of [
      [entries, {}],
      [damaged, {}],
      [randomAccess(everyHolder), PAGED],
    ] as const) {
      expect(result(loadDocumentHeld(input, options, new HeldBytes(LARGE)))).toStrictEqual(result(loadDocument(input, options)));
    }
  });

  it('counts nothing for a read made after the load returns', () => {
    const held = new HeldBytes(LARGE);
    const document = loadDocumentHeld(longString, {}, held);
    const peaks = held.accounts.map(({ peakBytes }) => peakBytes);
    expect(document.get({ kind: 'reference', objectNumber: 3, generation: 0 })).toMatchObject({ kind: 'string' });
    expect([held.accounts.map(({ peakBytes }) => peakBytes), held.usedBytes]).toStrictEqual([peaks, 0]);
  });

  it('counts nothing for another document a callback of the load reads', () => {
    const held = new HeldBytes(LARGE);
    let read = 0;
    loadDocumentHeld(
      entries,
      {
        beforeRead: () => {
          if (read === 0) {
            const other = loadDocument(longString);
            read = other.get({ kind: 'reference', objectNumber: 3, generation: 0 }).kind === 'string' ? 1 : -1;
          }
        },
      },
      held,
    );
    expect([read, held.peakBytes, Object.fromEntries(held.accounts.map(({ holder, peakBytes, rawBytes }) => [holder, [peakBytes, rawBytes]]))]).toStrictEqual([
      1,
      counted(entries).peak,
      counted(entries).holders,
    ]);
  });
});

describe('maxLoadHeldBytes', () => {
  it('loads at the peak of a classic table and refuses one byte under it, naming the entries', () => {
    const at = loadDocument(entries, { maxLoadHeldBytes: 13_056 });
    expect(result(at)).toStrictEqual({ ...result(loadDocument(entries)), held: [Number.POSITIVE_INFINITY, 13_056] });
    expect(() => loadDocument(entries, { maxLoadHeldBytes: 13_055 })).toThrow(ResourceLimitError);
    expect(() => loadDocument(entries, { maxLoadHeldBytes: 13_055 })).toThrow(expect.objectContaining({ reason: 'max-held-bytes' }));
    expect(refusal(entries, { maxLoadHeldBytes: 13_055 })).toStrictEqual([true, 'max-held-bytes', 'The cross-reference entries']);
  });

  it('loads at the peak of a reconstruction and refuses one byte under it, naming the recovered copies', () => {
    const at = loadDocument(damaged, { maxLoadHeldBytes: 221_184 });
    expect(result(at)).toStrictEqual({ ...result(loadDocument(damaged)), held: [Number.POSITIVE_INFINITY, 221_184] });
    expect(() => loadDocument(damaged, { maxLoadHeldBytes: 221_183 })).toThrow(expect.objectContaining({ reason: 'max-held-bytes' }));
    expect(refusal(damaged, { maxLoadHeldBytes: 221_183 })).toStrictEqual([true, 'max-held-bytes', 'The recovered copies']);
  });

  it('drops the pages and the endstream index rather than refuse, down to the peak of what cannot be dropped', () => {
    const source = randomAccess(everyHolder);
    // 3,403 less the 329 bytes of the page and the 450 of the endstream index.
    expect([refusal(source, { ...PAGED, maxLoadHeldBytes: 2624 }), refusal(source, { ...PAGED, maxLoadHeldBytes: 2623 })]).toStrictEqual([
      undefined,
      [true, 'max-held-bytes', 'The load warnings'],
    ]);
  });

  it('defaults to maxHeldBytes, and to Infinity when neither is set, reading null as absent', () => {
    // @ts-expect-error -- a caller without type checking can pass null, which takes the default.
    const nulled: LoadOptions = { maxLoadHeldBytes: null };
    expect(
      [
        loadDocument(entries),
        loadDocument(entries, nulled),
        loadDocument(entries, { maxHeldBytes: 13_056 }),
        loadDocument(entries, { ...nulled, maxHeldBytes: 13_056 }),
        loadDocument(entries, { maxHeldBytes: 13_055, maxLoadHeldBytes: Number.POSITIVE_INFINITY }),
        loadDocument(entries, { maxHeldBytes: 0, maxLoadHeldBytes: 13_056 }),
      ].map(({ limits }) => [limits.maxHeldBytes, limits.maxLoadHeldBytes]),
    ).toStrictEqual([
      [Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY],
      [Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY],
      [13_056, 13_056],
      [13_056, 13_056],
      [13_055, Number.POSITIVE_INFINITY],
      [0, 13_056],
    ]);
    expect([refusal(entries, { maxHeldBytes: 13_055 }), refusal(entries, { ...nulled, maxHeldBytes: 13_055 })]).toStrictEqual([
      [true, 'max-held-bytes', 'The cross-reference entries'],
      [true, 'max-held-bytes', 'The cross-reference entries'],
    ]);
  });

  it('refuses a value other than a non-negative safe integer, Infinity or null, naming the option', () => {
    for (const maxLoadHeldBytes of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1, Number.NEGATIVE_INFINITY, Number.NaN]) {
      expect(() => loadDocument(entries, { maxLoadHeldBytes })).toThrow(InvalidArgumentError);
      expect(() => loadDocument(entries, { maxLoadHeldBytes })).toThrow(/maxLoadHeldBytes/u);
    }
  });
});
