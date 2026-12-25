import type { RandomAccessSource } from '../parse/sourcePages.ts';
import type { SaveWarning } from '../save/saveWarning.ts';
import type { SavedPdf } from './savedPdf.ts';

import { describe, expect, it } from 'vitest';

import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { chargeSourceRead, currentMeter, OperationScopeError } from '../operation/operation.ts';
import { SourcePages } from '../parse/sourcePages.ts';

import { savedPdf, streamedPdf } from './savedPdf.ts';

const readAll = async (stream: ReadableStream<Uint8Array>): Promise<Array<Uint8Array>> => {
  const chunks: Array<Uint8Array> = [];
  for await (const chunk of stream) {
    chunks.push(chunk);
  }
  return chunks;
};

const joined = (chunks: ReadonlyArray<Uint8Array>): Uint8Array => Uint8Array.from(chunks.flatMap(chunk => [...chunk]));

const warning: SaveWarning = { code: 'version-raised', detail: 'raised to 1.7' };

describe('buffered saved PDFs', () => {
  it('accepts empty chunks and refuses a detached chunk before retaining it', () => {
    const chunk = Uint8Array.of(17, 29);
    const empty = new Uint8Array();
    expect(savedPdf([empty, chunk]).toBytes()).toStrictEqual(Uint8Array.of(17, 29));
    chunk.buffer.transfer();
    const save = () => savedPdf([empty, chunk]);
    expect(save).toThrow(InvalidArgumentError);
    expect(save).toThrow(expect.objectContaining({ reason: 'detached-input' }));
  });

  it('refuses to stream a retained chunk after its buffer is detached', async () => {
    const first = Uint8Array.of(3);
    const second = Uint8Array.of(17, 29);
    const saved = savedPdf([first, second]);
    expect(await readAll(saved.toStream())).toStrictEqual([Uint8Array.of(3), Uint8Array.of(17, 29)]);
    second.buffer.transfer();
    const read = readAll(saved.toStream());
    await expect(read).rejects.toThrow(InvalidArgumentError);
    await expect(read).rejects.toThrow(expect.objectContaining({ reason: 'detached-input' }));
  });

  it('defaults to a full save with no warnings', () => {
    const saved = savedPdf([Uint8Array.of(1)]);
    expect([saved.kind, saved.mode, saved.warnings]).toStrictEqual(['buffered', 'full', []]);
  });

  it('keeps frozen copies of the chunk list and the warnings', () => {
    const input = [Uint8Array.of(1)];
    const warnings = [warning];
    const saved = savedPdf(input, { mode: 'incremental', warnings });
    input.push(Uint8Array.of(2));
    warnings.push({ code: 'junk-dropped', detail: 'dropped' });
    expect([saved.mode, saved.chunks, saved.warnings, Object.isFrozen(saved.chunks), Object.isFrozen(saved.warnings)]).toStrictEqual([
      'incremental',
      [Uint8Array.of(1)],
      [warning],
      true,
      true,
    ]);
  });

  it('joins every chunk, the empty one included, in order', () => {
    const saved = savedPdf([Uint8Array.of(1, 2), new Uint8Array(), Uint8Array.of(3)]);
    expect([saved.byteLength, saved.toBytes()]).toStrictEqual([3, Uint8Array.of(1, 2, 3)]);
  });

  // A chunk reporting the largest safe length asks toBytes for an array every runtime refuses, without the test holding one.
  it('throws ResourceLimitError allocation-failed with the bytes asked for when the joined array cannot be allocated', () => {
    const chunk = Object.defineProperty(Uint8Array.of(1), 'length', { value: Number.MAX_SAFE_INTEGER });
    const join = savedPdf([chunk]).toBytes;
    expect(join).toThrow(ResourceLimitError);
    expect(join).toThrow(expect.objectContaining({ reason: 'allocation-failed', length: Number.MAX_SAFE_INTEGER }));
  });

  it('streams every chunk on each read, and nothing for an empty save', async () => {
    const chunks = [Uint8Array.of(1, 2), new Uint8Array(), Uint8Array.of(3)];
    const saved = savedPdf(chunks);
    const empty = savedPdf([]);
    expect([await readAll(saved.toStream()), await readAll(saved.toStream()), empty.byteLength, await readAll(empty.toStream())]).toStrictEqual([
      chunks,
      chunks,
      0,
      [],
    ]);
  });
});

// The middle chunk is a view inside a larger buffer, whose other bytes an owned chunk must not carry along.
const threeChunks = (): ReadonlyArray<Uint8Array> => [Uint8Array.of(1, 2), Uint8Array.of(9, 3, 4, 9).subarray(1, 3), new Uint8Array()];

const streamedFrom = (chunks: ReadonlyArray<Uint8Array>): SavedPdf =>
  streamedPdf(
    [
      {
        length: 4,
        *produce() {
          yield* chunks;
        },
      },
    ],
    {
      mode: 'full',
      warnings: [],
      maxProcessedBytes: Number.MAX_SAFE_INTEGER,
      maxImageBytes: Number.MAX_SAFE_INTEGER,
      maxSourceReadBytes: 0,
      owner: {},
    },
  );

describe('owned streams', () => {
  it.each([
    ['buffered', savedPdf],
    ['streamed', streamedFrom],
  ] as const)('gives the reader of a %s save chunks to transfer, and keeps its own', async (_kind, save) => {
    const saved = save(threeChunks());
    const taken: Array<ArrayBuffer> = [];
    for await (const chunk of saved.toStream({ owned: true })) {
      taken.push(chunk.buffer.transfer());
    }
    expect(taken.map(buffer => new Uint8Array(buffer))).toStrictEqual([Uint8Array.of(1, 2), Uint8Array.of(3, 4), new Uint8Array()]);
    expect(await readAll(saved.toStream())).toStrictEqual([Uint8Array.of(1, 2), Uint8Array.of(3, 4), new Uint8Array()]);
  });

  it.each([true, false])('refuses a streamed chunk whose buffer is detached, owned: %s', async owned => {
    const chunk = Uint8Array.of(17, 29);
    const saved = streamedFrom([chunk]);
    chunk.buffer.transfer();
    const read = readAll(saved.toStream({ owned }));
    await expect(read).rejects.toThrow(InvalidArgumentError);
    await expect(read).rejects.toThrow(expect.objectContaining({ reason: 'detached-input' }));
  });

  it('shares its chunks unless they are asked to be owned', async () => {
    const chunks = threeChunks();
    const saved = savedPdf(chunks);
    const [plain, unowned] = [await readAll(saved.toStream()), await readAll(saved.toStream({ owned: false }))];
    expect([plain, unowned].map(read => read.map((chunk, index) => chunk === chunks[index]))).toStrictEqual([
      [true, true, true],
      [true, true, true],
    ]);
  });
});

interface CountedOutput {
  readonly produce: () => Generator<Uint8Array>;
  readonly runs: () => number;
  readonly produced: () => number;
}

// Counts how often the output is generated and how many chunks have been produced.
const counted = (): CountedOutput => {
  let runs = 0;
  let produced = 0;
  return {
    *produce() {
      runs++;
      for (const chunk of [Uint8Array.of(1, 2), Uint8Array.of(3), Uint8Array.of(4, 5, 6)]) {
        produced++;
        yield chunk;
      }
    },
    runs: () => runs,
    produced: () => produced,
  };
};

describe('streamed saved PDFs', () => {
  it('generates the output again for each read, and every read agrees', () => {
    const counter = counted();
    const saved = streamedPdf([{ length: 6, produce: counter.produce }], {
      mode: 'full',
      warnings: [],
      maxProcessedBytes: Number.MAX_SAFE_INTEGER,
      maxImageBytes: Number.MAX_SAFE_INTEGER,
      maxSourceReadBytes: 0,
      owner: {},
    });
    const reads = [saved.chunks, saved.byteLength, saved.toBytes(), saved.toBytes(), saved.measureByteLength()];
    expect([reads, counter.runs()]).toStrictEqual([
      [[Uint8Array.of(1, 2), Uint8Array.of(3), Uint8Array.of(4, 5, 6)], 6, Uint8Array.of(1, 2, 3, 4, 5, 6), Uint8Array.of(1, 2, 3, 4, 5, 6), 6],
      5,
    ]);
  });

  it('throws ResourceLimitError allocation-failed with the bytes asked for when the joined array cannot be allocated', () => {
    const chunk = Object.defineProperty(Uint8Array.of(1), 'length', { value: Number.MAX_SAFE_INTEGER });
    const saved = streamedPdf([chunk], { mode: 'full', warnings: [], maxProcessedBytes: 0, maxImageBytes: 0, maxSourceReadBytes: 0, owner: {} });
    expect(saved.toBytes).toThrow(ResourceLimitError);
    expect(saved.toBytes).toThrow(expect.objectContaining({ reason: 'allocation-failed', length: Number.MAX_SAFE_INTEGER }));
  });

  it('keeps a frozen copy of the warnings', () => {
    const warnings = [warning];
    const saved = streamedPdf([{ length: 6, produce: counted().produce }], {
      mode: 'incremental',
      warnings,
      maxProcessedBytes: Number.MAX_SAFE_INTEGER,
      maxImageBytes: Number.MAX_SAFE_INTEGER,
      maxSourceReadBytes: 0,
      owner: {},
    });
    warnings.push({ code: 'junk-dropped', detail: 'dropped' });
    expect([saved.kind, saved.mode, saved.warnings, Object.isFrozen(saved.warnings)]).toStrictEqual(['streamed', 'incremental', [warning], true]);
  });

  // WHATWG Streams: a read of an empty stream calls pull, whose enqueue fulfils that read directly, and the next pull waits until the promise pull returned has settled.
  it('generates chunks only as the stream is read', async () => {
    const counter = counted();
    const reader = streamedPdf([{ length: 6, produce: counter.produce }], {
      mode: 'full',
      warnings: [],
      maxProcessedBytes: Number.MAX_SAFE_INTEGER,
      maxImageBytes: Number.MAX_SAFE_INTEGER,
      maxSourceReadBytes: 0,
      owner: {},
    })
      .toStream()
      .getReader();
    const first = await reader.read();
    const producedAfterFirst = counter.produced();
    const rest = [await reader.read(), await reader.read(), await reader.read()];
    expect([first.value, producedAfterFirst, rest.map(result => result.done), counter.runs()]).toStrictEqual([Uint8Array.of(1, 2), 1, [false, false, true], 1]);
  });
});

// Generates three chunks, charging each one's length to the running operation's meter as converted image rows are.
const charging = function* (): Generator<Uint8Array> {
  for (const chunk of [Uint8Array.of(1, 2), Uint8Array.of(3), Uint8Array.of(4, 5, 6)]) {
    currentMeter().charge(chunk.length);
    yield chunk;
  }
};

describe('processed bytes of streamed reads', () => {
  const exhausted: unknown = expect.objectContaining({ name: 'ResourceLimitError', reason: 'max-processed-bytes' });

  it('gives every read its own budget of the save limit: each fits at the bytes one generation charges and none at one byte less', async () => {
    const fits = streamedPdf([{ length: 6, produce: charging }], {
      mode: 'full',
      warnings: [],
      maxProcessedBytes: 6,
      maxImageBytes: Number.MAX_SAFE_INTEGER,
      maxSourceReadBytes: 0,
      owner: {},
    });
    const whole = Uint8Array.of(1, 2, 3, 4, 5, 6);
    const reads = [fits.toBytes(), fits.toBytes(), joined(fits.chunks), joined(await readAll(fits.toStream())), joined(await readAll(fits.toStream()))];
    expect([reads, fits.byteLength, fits.measureByteLength()]).toStrictEqual([[whole, whole, whole, whole, whole], 6, 6]);
    const short = streamedPdf([{ length: 6, produce: charging }], {
      mode: 'full',
      warnings: [],
      maxProcessedBytes: 5,
      maxImageBytes: Number.MAX_SAFE_INTEGER,
      maxSourceReadBytes: 0,
      owner: {},
    });
    for (const read of [() => short.toBytes(), () => short.chunks, () => short.byteLength, () => short.measureByteLength()]) {
      expect(read).toThrow(exhausted);
    }
    await expect(readAll(short.toStream())).rejects.toThrow(exhausted);
  });

  it('keeps no meter installed between the chunks a stream reader pulls', async () => {
    const reader = streamedPdf([{ length: 6, produce: charging }], {
      mode: 'full',
      warnings: [],
      maxProcessedBytes: 6,
      maxImageBytes: Number.MAX_SAFE_INTEGER,
      maxSourceReadBytes: 0,
      owner: {},
    })
      .toStream()
      .getReader();
    await reader.read();
    expect(() => currentMeter()).toThrow(OperationScopeError);
    await reader.cancel();
  });
});

// 10,000 bytes that differ from their neighbours, read in pages of 4,096 bytes, each read charged to the running read of the save; the part from 100 to 9,000 touches three pages.
const file = Uint8Array.from({ length: 10_000 }, (_, index) => (index * 7) % 251);
const PIECES = [
  [100, 3996],
  [4096, 4096],
  [8192, 808],
];

// A save of two bytes, the source's bytes from 100 to 9,000 and one byte, each read of which may ask the source for `maxSourceReadBytes`.
const sourceSave = (maxSourceReadBytes: number) => {
  const reads: Array<readonly [number, number]> = [];
  const source: RandomAccessSource = {
    byteLength: file.length,
    read(offset, target) {
      reads.push([offset, target.length]);
      target.set(file.subarray(offset, offset + target.length));
      return target.length;
    },
  };
  const pages = new SourcePages(source, { pageBytes: 4096, cacheBytes: 8192, chargeRead: chargeSourceRead });
  const saved = streamedPdf([Uint8Array.of(1, 2), { length: 8900, reader: pages.pastCache, start: 100 }, Uint8Array.of(3)], {
    mode: 'incremental',
    warnings: [],
    maxProcessedBytes: 0,
    maxImageBytes: 0,
    maxSourceReadBytes,
    owner: {},
  });
  return { reads, saved };
};

describe('source parts of streamed reads', () => {
  const whole = Uint8Array.from([1, 2, ...file.subarray(100, 9000), 3]);

  it('gives the length of a source part without reading the source, and charges none of the source reads', () => {
    const { reads, saved } = sourceSave(0);
    expect([saved.byteLength, saved.measureByteLength(), reads]).toStrictEqual([8903, 8903, []]);
  });

  it('reads the part again from the source on every read, one read per page it touches', async () => {
    const { reads, saved } = sourceSave(8900);
    const bytes = saved.toBytes();
    const afterBytes = [...reads];
    const chunks = saved.chunks;
    const afterChunks = [...reads];
    const streamed = await readAll(saved.toStream());
    expect([bytes, joined(chunks), joined(streamed), streamed.map(chunk => chunk.length)]).toStrictEqual([whole, whole, whole, [2, 3996, 4096, 808, 1]]);
    expect([afterBytes, afterChunks, reads]).toStrictEqual([PIECES, [...PIECES, ...PIECES], [...PIECES, ...PIECES, ...PIECES]]);
  });

  it('gives every read its own budget of maxSourceReadBytes: each fits at the bytes the part reads and none at one byte less', async () => {
    const { saved: fits } = sourceSave(8900);
    expect([fits.toBytes(), joined(fits.chunks), joined(await readAll(fits.toStream())), fits.toBytes()]).toStrictEqual([whole, whole, whole, whole]);
    const { saved: short, reads } = sourceSave(8899);
    for (const read of [() => short.toBytes(), () => short.chunks]) {
      expect(read).toThrow(ResourceLimitError);
      expect(read).toThrow(expect.objectContaining({ reason: 'max-source-read-bytes' }));
    }
    const streamed = readAll(short.toStream());
    await expect(streamed).rejects.toThrow(ResourceLimitError);
    await expect(readAll(short.toStream())).rejects.toThrow(expect.objectContaining({ reason: 'max-source-read-bytes' }));
    // Each read is refused before it asks the source for its last piece.
    expect(reads).toStrictEqual(Array.from({ length: 6 }, () => PIECES.slice(0, 2)).flat());
  });
});

it('passes joined PDF bytes to an ArrayBuffer-backed byte consumer', () => {
  const expected = Uint8Array.of(1, 2, 3);
  const acceptBytes: (bytes: Uint8Array<ArrayBuffer>) => void = bytes => {
    expect(bytes).toStrictEqual(expected);
  };
  const chunks = [Uint8Array.of(1, 2), Uint8Array.of(3)];
  const saves: ReadonlyArray<SavedPdf> = [
    savedPdf(chunks),
    streamedPdf(
      [
        {
          length: 3,
          *produce() {
            yield* chunks;
          },
        },
      ],
      { mode: 'full', warnings: [], maxProcessedBytes: 3, maxImageBytes: 3, maxSourceReadBytes: 0, owner: {} },
    ),
  ];
  for (const saved of saves) {
    acceptBytes(saved.toBytes());
  }
});
