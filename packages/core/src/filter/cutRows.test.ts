import { describe, expect, it } from 'vitest';

import { ParseError } from '../error/parseError.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';

import { cutRows } from './cutRows.ts';

// Rows that `rows` yields until it throws, with what it threw.
const rowsUntilError = (rows: Iterator<Uint8Array>): readonly [Array<Uint8Array>, unknown] => {
  const yielded: Array<Uint8Array> = [];
  try {
    for (let step = rows.next(); step.done !== true; step = rows.next()) {
      yielded.push(step.value);
    }
  } catch (error: unknown) {
    return [yielded, error];
  }
  return [yielded, undefined];
};

describe('cutRows', () => {
  it('throws ResourceLimitError allocation-failed with the bytes asked for when the engine refuses a row', () => {
    expect(() => cutRows([new Uint8Array(4)], Number.MAX_SAFE_INTEGER, 2).next()).toThrow(ResourceLimitError);
    expect(() => cutRows([new Uint8Array(4)], Number.MAX_SAFE_INTEGER, 2).next()).toThrow(
      expect.objectContaining({ reason: 'allocation-failed', length: 2 ** 53 - 1 }),
    );
  });

  it('cuts rows across chunk boundaries that fall inside rows into fresh, distinct arrays', () => {
    const chunks = [Uint8Array.of(1, 2), Uint8Array.of(3, 4, 5, 6, 7), Uint8Array.of(8), Uint8Array.of(9, 10, 11, 12)];
    const rows = [...cutRows(chunks, 3, 4)];
    expect(rows).toStrictEqual([Uint8Array.of(1, 2, 3), Uint8Array.of(4, 5, 6), Uint8Array.of(7, 8, 9), Uint8Array.of(10, 11, 12)]);
    const buffers = new Set<ArrayBufferLike>([...rows, ...chunks].map(array => array.buffer));
    expect(buffers.size).toBe(rows.length + chunks.length);
    expect(rows.map(row => row.buffer.byteLength)).toStrictEqual([3, 3, 3, 3]);
  });

  it('reads data of exactly the rows and throws image-truncated at the length of data one byte shorter', () => {
    const data = Uint8Array.of(1, 2, 3, 4, 5, 6, 7, 8, 9);
    expect(rowsUntilError(cutRows([data.subarray(0, 4), data.subarray(4)], 3, 3))).toStrictEqual([
      [Uint8Array.of(1, 2, 3), Uint8Array.of(4, 5, 6), Uint8Array.of(7, 8, 9)],
      undefined,
    ]);
    const [rows, error] = rowsUntilError(cutRows([data.subarray(0, 4), data.subarray(4, 8)], 3, 3));
    expect(rows).toStrictEqual([Uint8Array.of(1, 2, 3), Uint8Array.of(4, 5, 6)]);
    expect(error).toBeInstanceOf(ParseError);
    expect(error).toStrictEqual(expect.objectContaining({ reason: 'image-truncated', offset: 8 }));
  });
});
