import type { StreamBytes } from '../object/streamBytes.ts';
import type { RandomAccessSource } from '../parse/sourcePages.ts';

import { expect, it } from 'vitest';

import { SourceStreamBytes } from '../object/streamBytes.ts';
import { SourcePages } from '../parse/sourcePages.ts';
import { latin1Bytes } from '../testing/pdfBuilder.ts';
import { atEveryCut } from '../testing/streamCuts.ts';

import { decodeAscii85 } from './ascii85.ts';
import { BoundedOutput } from './boundedOutput.ts';

const end = (data: StreamBytes): number | undefined => decodeAscii85(data, new BoundedOutput(1024, 'ASCII85Decode', undefined)).end;

it('finds the ASCII85 terminator at byte zero across a span boundary', () => {
  const bytes = latin1Bytes('~>');
  for (const input of [bytes, ...atEveryCut(bytes)]) {
    expect(end(input)).toBe(2);
  }
  expect(end(latin1Bytes('~'))).toBeUndefined();
});

it('finds no end at a tilde followed by a byte other than the ASCII85 terminator', () => {
  const bytes = latin1Bytes('zz~x~>');
  for (const input of [bytes, ...atEveryCut(bytes)]) {
    expect(end(input)).toBeUndefined();
  }
});

it('reads no page of a source past the one that holds the tilde, and finds the end only within that page', () => {
  const bytes = latin1Bytes('zz~>');
  for (const [pageBytes, pagesRead, expected] of [
    [3, 1, undefined],
    [4, 1, 4],
  ] as const) {
    const reads: Array<number> = [];
    const source: RandomAccessSource = {
      byteLength: bytes.length,
      read(offset, target) {
        reads.push(offset);
        target.set(bytes.subarray(offset, offset + target.length));
        return target.length;
      },
    };
    const data = new SourceStreamBytes(new SourcePages(source, { pageBytes, cacheBytes: 2 * pageBytes }), 0, bytes.length);
    expect([end(data), reads.length]).toStrictEqual([expected, pagesRead]);
  }
});
