import type { SaveWarning } from '../save/saveWarning.ts';
import type { SavedPdf } from './savedPdf.ts';

import { describe, expect, it } from 'vitest';

import { currentMeter, OperationScopeError } from '../document/operation.ts';
import { InvalidArgumentError } from '../error/invalidArgumentError.ts';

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
    const saved = streamedPdf(counter.produce, {
      mode: 'full',
      warnings: [],
      maxProcessedBytes: Number.MAX_SAFE_INTEGER,
      maxImageBytes: Number.MAX_SAFE_INTEGER,
      owner: {},
    });
    const reads = [saved.chunks, saved.byteLength, saved.toBytes(), saved.toBytes(), saved.measureByteLength()];
    expect([reads, counter.runs()]).toStrictEqual([
      [[Uint8Array.of(1, 2), Uint8Array.of(3), Uint8Array.of(4, 5, 6)], 6, Uint8Array.of(1, 2, 3, 4, 5, 6), Uint8Array.of(1, 2, 3, 4, 5, 6), 6],
      5,
    ]);
  });

  it('keeps a frozen copy of the warnings', () => {
    const warnings = [warning];
    const saved = streamedPdf(counted().produce, {
      mode: 'incremental',
      warnings,
      maxProcessedBytes: Number.MAX_SAFE_INTEGER,
      maxImageBytes: Number.MAX_SAFE_INTEGER,
      owner: {},
    });
    warnings.push({ code: 'junk-dropped', detail: 'dropped' });
    expect([saved.kind, saved.mode, saved.warnings, Object.isFrozen(saved.warnings)]).toStrictEqual(['streamed', 'incremental', [warning], true]);
  });

  // WHATWG Streams: a read of an empty stream calls pull, whose enqueue fulfils that read directly, and the next pull waits until the promise pull returned has settled.
  it('generates chunks only as the stream is read', async () => {
    const counter = counted();
    const reader = streamedPdf(counter.produce, {
      mode: 'full',
      warnings: [],
      maxProcessedBytes: Number.MAX_SAFE_INTEGER,
      maxImageBytes: Number.MAX_SAFE_INTEGER,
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
    const fits = streamedPdf(charging, { mode: 'full', warnings: [], maxProcessedBytes: 6, maxImageBytes: Number.MAX_SAFE_INTEGER, owner: {} });
    const whole = Uint8Array.of(1, 2, 3, 4, 5, 6);
    const reads = [fits.toBytes(), fits.toBytes(), joined(fits.chunks), joined(await readAll(fits.toStream())), joined(await readAll(fits.toStream()))];
    expect([reads, fits.byteLength, fits.measureByteLength()]).toStrictEqual([[whole, whole, whole, whole, whole], 6, 6]);
    const short = streamedPdf(charging, { mode: 'full', warnings: [], maxProcessedBytes: 5, maxImageBytes: Number.MAX_SAFE_INTEGER, owner: {} });
    for (const read of [() => short.toBytes(), () => short.chunks, () => short.byteLength, () => short.measureByteLength()]) {
      expect(read).toThrow(exhausted);
    }
    await expect(readAll(short.toStream())).rejects.toThrow(exhausted);
  });

  it('keeps no meter installed between the chunks a stream reader pulls', async () => {
    const reader = streamedPdf(charging, { mode: 'full', warnings: [], maxProcessedBytes: 6, maxImageBytes: Number.MAX_SAFE_INTEGER, owner: {} })
      .toStream()
      .getReader();
    await reader.read();
    expect(() => currentMeter()).toThrow(OperationScopeError);
    await reader.cancel();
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
      function* () {
        yield* chunks;
      },
      { mode: 'full', warnings: [], maxProcessedBytes: 3, maxImageBytes: 3, owner: {} },
    ),
  ];
  for (const saved of saves) {
    acceptBytes(saved.toBytes());
  }
});
