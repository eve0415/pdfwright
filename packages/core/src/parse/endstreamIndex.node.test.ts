import { expect, it } from 'vitest';

import charges from '../chargeRevisionCharges.json';
import { processedBytesBudget } from '../error/workBudget.ts';

import { ByteSource } from './byteSource.ts';
import { BLOCK_BYTES, EndstreamIndex } from './endstreamIndex.ts';

const denseKeywords = (): Uint8Array => {
  const block = new TextEncoder().encode('endstream'.repeat(113).padEnd(BLOCK_BYTES, 'x'));
  const bytes = new Uint8Array(50_000 * BLOCK_BYTES);
  for (let start = 0; start < bytes.length; start += BLOCK_BYTES) {
    bytes.set(block, start);
  }
  return bytes;
};

it('bounds the index of 50,000 blocks filled with endstream keywords', () => {
  const bytes = denseKeywords();
  const index = new EndstreamIndex(new ByteSource(bytes));
  const scan = processedBytesBudget(bytes.length);
  for (let start = 0; start < bytes.length; start += BLOCK_BYTES) {
    index.search(start, scan);
  }
  // Each block holds 113 two-byte offsets and reserves another 320 bytes for the array and map entry. The backward read keeps the last block first, and the forward searches keep the blocks before the last one that fits.
  const keptBlocks = Math.floor((16 * 1024 * 1024) / 546);
  const again = processedBytesBudget(BLOCK_BYTES);
  const at = (keptBlocks - 2) * BLOCK_BYTES;
  const past = (keptBlocks - 1) * BLOCK_BYTES;
  expect([scan.used, index.keptBytes, index.search(at, again), again.used, index.search(past, again), again.used]).toStrictEqual([
    51_200_000,
    16_776_942,
    at,
    0,
    past,
    charges.nodeCharges['searchEndstream.unkeptBlock'],
  ]);
});

it('keeps the keyword blocks for a reconstruction past the document index bound', () => {
  const bytes = denseKeywords();
  const index = new EndstreamIndex(new ByteSource(bytes), Number.POSITIVE_INFINITY);
  const scan = processedBytesBudget(bytes.length);
  for (let start = 0; start < bytes.length; start += BLOCK_BYTES) {
    index.search(start, scan);
  }
  const again = processedBytesBudget(0);
  const tail = bytes.length - BLOCK_BYTES;
  expect([scan.used, index.search(0, again), index.search(tail, again), index.keptBytes, again.used]).toStrictEqual([bytes.length, 0, tail, 27_300_000, 0]);
});
