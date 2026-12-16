import type { RandomAccessSource } from '../parse/sourcePages.ts';

import { describe, expect, it } from 'vitest';

import { byteAt, byteRange, byteView, SpanView } from '../bytes/spanView.ts';
import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { processedBytesBudget } from '../error/workBudget.ts';
import { md5 } from '../hash/md5.ts';
import { streamMd5 } from '../hash/streamMd5.ts';
import { SourcePages } from '../parse/sourcePages.ts';
import { seededBytes } from '../testing/seededBytes.ts';

import { copySourceSpans, heldContiguousBytes, copyStreamBytes, retainStreamBytes, sameStreamBytes, SourceStreamBytes, streamSpans } from './streamBytes.ts';

const split = (data: Uint8Array) => ({ byteLength: data.length, spans: [data.subarray(0, 2), data.subarray(2)] });

it('refuses non-object stream descriptors with a typed error', () => {
  for (const value of [null, undefined, 17, 'bytes', false, 19n, Symbol('bytes')]) {
    const read = () => retainStreamBytes(value);
    expect(read).toThrow(InvalidArgumentError);
    expect(read).toThrow(expect.objectContaining({ reason: 'invalid-stream-data' }));
  }
});

it('requires at least two spans in a segmented descriptor', () => {
  const first = Uint8Array.of(17);
  const second = Uint8Array.of(43, 71);
  const data = { byteLength: 3, spans: [first, second] };
  expect(retainStreamBytes(data)).toStrictEqual(data);
  const read = () => retainStreamBytes({ byteLength: 2, spans: [second] });
  expect(read).toThrow(InvalidArgumentError);
  expect(read).toThrow(expect.objectContaining({ reason: 'invalid-stream-data' }));
});

it('compares bytes independently of shared buffers, view offsets and span boundaries', () => {
  const bytes = Uint8Array.of(17, 29, 43, 71, 101, 131);
  const first = bytes.subarray(0, 3);
  const second = bytes.subarray(3);
  const values = [first, bytes.subarray(0, 3), first.slice(), second, second.slice(), { byteLength: 3, spans: [first.subarray(0, 1), first.subarray(1)] }];
  expect(values.map(left => values.map(right => sameStreamBytes(left, right)))).toStrictEqual([
    [true, true, true, false, false, true],
    [true, true, true, false, false, true],
    [true, true, true, false, false, true],
    [false, false, false, true, true, false],
    [false, false, false, true, true, false],
    [true, true, true, false, false, true],
  ]);
});

it.each(['contiguous', 'segmented'] as const)('charges an owned %s copy at its budget and one byte past it', layout => {
  const bytes = Uint8Array.of(17, 29, 43, 71, 101, 131);
  const input = layout === 'contiguous' ? bytes : { byteLength: 6, spans: [bytes.subarray(0, 2), bytes.subarray(2, 3), bytes.subarray(3)] };
  const cost = layout === 'contiguous' ? 6 : 6 + 128 + 3 * 256;
  const meter = processedBytesBudget(cost);
  const copy = copyStreamBytes(input, meter);
  expect(copy).toStrictEqual(input);
  expect(meter.used).toBe(cost);
  const over = () => copyStreamBytes(input, processedBytesBudget(cost - 1));
  expect(over).toThrow(ResourceLimitError);
  expect(over).toThrow(expect.objectContaining({ reason: 'max-processed-bytes' }));
  bytes.fill(0);
  expect(heldContiguousBytes(copy)).toStrictEqual(Uint8Array.of(17, 29, 43, 71, 101, 131));
});

it.each([
  ['contiguous reader', heldContiguousBytes],
  ['message digest', streamMd5],
] as const)('refuses detached contiguous stream data in the %s', (_name, inspect) => {
  const input = Uint8Array.of(3, 8, 21);
  const held = retainStreamBytes(input);
  input.buffer.transfer();
  const read = () => inspect(held);
  expect(read).toThrow(InvalidArgumentError);
  expect(read).toThrow(expect.objectContaining({ reason: 'detached-input' }));
});

describe('segmented stream bytes', () => {
  it('charges a retained descriptor at and past the budget', () => {
    const data = { byteLength: 6, spans: [Uint8Array.of(1, 2), Uint8Array.of(5), Uint8Array.of(8, 13, 21)] };
    const cost = 128 + 256 * 3;
    const meter = processedBytesBudget(cost);
    expect(retainStreamBytes(data, meter)).toStrictEqual(data);
    expect(meter.used).toBe(cost);
    const over = (): void => {
      retainStreamBytes(data, processedBytesBudget(cost - 1));
    };
    expect(over).toThrow(ResourceLimitError);
    expect(over).toThrow(expect.objectContaining({ reason: 'max-processed-bytes' }));
  });

  it('borrows a resizable span at its original length and refuses it after shrinking', () => {
    const memory = new ArrayBuffer(3, { maxByteLength: 6 });
    const span = new Uint8Array(memory);
    span.set([3, 5, 7]);
    const first = Uint8Array.of(1, 2);
    const meter = processedBytesBudget(128 + 256 * 2);
    const retained = retainStreamBytes({ byteLength: 5, spans: [first, span] }, meter);
    memory.resize(6);
    span.set([11, 13, 17, 19], 2);
    expect(heldContiguousBytes(retained)).toStrictEqual(Uint8Array.of(1, 2, 3, 5, 11));
    expect(meter.used).toBe(128 + 256 * 2);
    memory.resize(2);
    const read = () => heldContiguousBytes(retained);
    expect(read).toThrow(InvalidArgumentError);
    expect(read).toThrow(expect.objectContaining({ reason: 'detached-input' }));
  });

  it('reads a byte array with a spans property as one span', () => {
    const bytes = Object.assign(Uint8Array.of(5, 11), { spans: [Uint8Array.of(19), Uint8Array.of(29)] });
    expect(streamSpans(bytes)).toStrictEqual([bytes]);
  });

  it('hashes all spans in their byte order', () => {
    const bytes = seededBytes(137, 17);
    const spans = [bytes.subarray(0, 3), bytes.subarray(3, 80), bytes.subarray(80)];
    expect(streamMd5({ byteLength: bytes.length, spans })).toStrictEqual(md5(bytes));
  });

  const bytes = Uint8Array.of(2, 3, 5, 7, 11, 13, 17, 19, 23);
  const left = { byteLength: bytes.length, spans: [bytes.subarray(0, 5), bytes.subarray(5)] };

  it('compares equal bytes across different boundaries in the same number of spans', () => {
    const right = split(bytes.slice());
    expect(sameStreamBytes(left, right)).toBe(true);
    expect(sameStreamBytes(right, left)).toBe(true);
  });

  it.each([2, 4])('detects a changed byte at offset %i on the edge of a compared chunk', index => {
    const changed = bytes.slice();
    changed[index] = 29;
    const right = split(changed);
    expect(sameStreamBytes(left, right)).toBe(false);
    expect(sameStreamBytes(right, left)).toBe(false);
  });
});

describe('the paged layout of data in a source read in pages', () => {
  // A file of 40 distinct bytes read in pages of 8, whose data from offset 5 to 29 has the spans [5, 8), [8, 16), [16, 24) and [24, 29), the first not starting on a page.
  const file = Uint8Array.from({ length: 40 }, (_, index) => (index * 7 + 3) % 256);
  const dataOf = (reads: Array<readonly [number, number]>) => {
    const source: RandomAccessSource = {
      byteLength: file.length,
      read(offset, target) {
        reads.push([offset, target.length]);
        target.set(file.subarray(offset, offset + target.length));
        return target.length;
      },
    };
    return new SourceStreamBytes(new SourcePages(source, { pageBytes: 8, cacheBytes: 16 }), 5, 29);
  };

  it('reads the page that holds the last byte of a page and then the one that holds the first byte of the next, each once', () => {
    const reads: Array<readonly [number, number]> = [];
    const view = new SpanView(dataOf(reads).pagedLayout());
    expect([view.at(2), view.at(0)]).toStrictEqual([file[7], file[5]]);
    expect(reads).toStrictEqual([[5, 3]]);
    expect([view.at(3), view.at(10)]).toStrictEqual([file[8], file[15]]);
    expect(reads).toStrictEqual([
      [5, 3],
      [8, 8],
    ]);
    expect(view.containing(11)).toStrictEqual({ bytes: file.subarray(16, 24), start: 11 });
  });

  it('keeps the two spans read last, reading a span again when a reader comes back to it after two others', () => {
    const reads: Array<readonly [number, number]> = [];
    const view = new SpanView(dataOf(reads).pagedLayout());
    expect([0, 3, 1, 11, 2, 4, 12].map(position => view.at(position))).toStrictEqual([file[5], file[8], file[6], file[16], file[7], file[9], file[17]]);
    expect(reads).toStrictEqual([
      [5, 3],
      [8, 8],
      [16, 8],
      [8, 8],
      [16, 8],
    ]);
  });

  it('gives the bytes the segment-array view gives, at every position and in every range, reading each page once on a forward pass', () => {
    const reads: Array<readonly [number, number]> = [];
    const paged = new SpanView(dataOf(reads).pagedLayout());
    const segmented = byteView(dataOf([]));
    const positions = Array.from({ length: 26 }, (_, index) => index - 1);
    const bytes = positions.map(position => paged.at(position));
    expect(reads).toStrictEqual([
      [5, 3],
      [8, 8],
      [16, 8],
      [24, 5],
    ]);
    expect(bytes).toStrictEqual(positions.map(position => byteAt(segmented, position)));
    expect(bytes).toStrictEqual([undefined, ...file.subarray(5, 29), undefined]);
    expect(paged.slice(0, 24)).toStrictEqual(file.slice(5, 29));
    expect(paged.indexOf(file[20] ?? 0, 4, 24)).toBe(15);
    expect(streamSpans(paged.range(2, 20))).toStrictEqual(streamSpans(byteRange(segmented, 2, 20)));
    expect(streamSpans(paged.range(2, 20))).toStrictEqual([file.subarray(7, 8), file.subarray(8, 16), file.subarray(16, 24), file.subarray(24, 25)]);
  });

  it('runs the hook readAround adds before and after each read of a page', () => {
    const events: Array<string | readonly [number, number]> = [];
    const reads: Array<readonly [number, number]> = [];
    const view = new SpanView(
      dataOf(reads)
        .readAround(() => {
          events.push(`around ${String(reads.length)}`);
        })
        .pagedLayout(),
    );
    view.at(2);
    view.at(3);
    expect(events).toStrictEqual(['around 0', 'around 1', 'around 1', 'around 2']);
  });
});

describe('a copy of data in a source read in pages too long to hold', () => {
  it('throws ResourceLimitError allocation-failed with the bytes of the copy, before reading any of the data', () => {
    // 2^50 bytes, past the memory any engine maps for one array (ECMA-262 16th edition (ES2025), 6.2.9.1), from offset 3 of a source that claims them.
    const reads: Array<readonly [number, number]> = [];
    const source: RandomAccessSource = {
      byteLength: 2 ** 51,
      read(offset, target) {
        reads.push([offset, target.length]);
        return target.length;
      },
    };
    const data = new SourceStreamBytes(new SourcePages(source, { pageBytes: 8, cacheBytes: 16 }), 3, 3 + 2 ** 50);
    const copy = () => copySourceSpans(data, processedBytesBudget(2 ** 52));
    expect(copy).toThrow(ResourceLimitError);
    expect(copy).toThrow(expect.objectContaining({ reason: 'allocation-failed', length: 2 ** 50 }));
    expect(reads).toStrictEqual([]);
  });
});
