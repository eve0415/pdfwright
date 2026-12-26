import { expect, it } from 'vitest';

import { heldHeap } from '../testing/heldHeap.ts';

import { decodePng } from './decodePng.ts';
import { encodeTestPng, pngChunk } from './testing/pngTestEncoder.ts';

const COUNT = 100_000;

it('holds nothing for each IDAT chunk it has read', () => {
  // A grey pixel whose zlib datastream is split over two IDAT chunks, with 100,000 empty ones between them (PNG Third Edition, 11.2.3), 12 bytes each.
  const empty = pngChunk('IDAT');
  const split = encodeTestPng({ width: 1, height: 1, colorType: 0, bitDepth: 8, samples: [200], idatChunks: 2 });
  // The second IDAT chunk begins after the signature, IHDR and the first one, whose length is at offset 33.
  const second = 33 + 12 + new DataView(split.buffer).getUint32(33);
  const png = new Uint8Array(split.length + COUNT * empty.length);
  png.set(split.subarray(0, second));
  for (let index = 0; index < COUNT; index++) {
    png.set(empty, second + index * empty.length);
  }
  png.set(split.subarray(second), second + COUNT * empty.length);

  // The decoder takes views of the file as it reads each chunk, so the heap is measured when it takes the first view of the last chunk, IEND.
  const before = heldHeap();
  let held: number | undefined;
  Object.defineProperty(png, 'subarray', {
    value: (begin: number, end?: number): Uint8Array => {
      if (begin >= png.length - 12) {
        held ??= heldHeap() - before;
      }
      return Uint8Array.prototype.subarray.call(png, begin, end);
    },
  });
  expect([...decodePng(png).samples]).toStrictEqual([200]);
  expect(held).toBeTypeOf('number');
  // A view of each chunk takes 100 bytes or more.
  expect(held).toBeLessThan(COUNT * 10);
});
