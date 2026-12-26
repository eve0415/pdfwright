import { memoryUsage } from 'node:process';

import { expect, it } from 'vitest';

import { createFlateRunEncoder } from '../packages/core/src/flate/flateRun.ts';
import { collect } from '../packages/core/src/testing/heldHeap.ts';

// A whole block of zeros compresses to a few hundred bytes, while its encoder, given it in two pieces, joins them in a 256 KiB block.
const runOfZeros = () => {
  const encoder = createFlateRunEncoder();
  for (const piece of [new Uint8Array(128 * 1024), new Uint8Array(128 * 1024)]) {
    encoder.push(piece);
  }
  return encoder.finish();
};

it('keeps a run’s compressed bytes and none of its encoder’s buffers', async () => {
  // The encoders share one pair of match-finding tables, which the first run allocates.
  runOfZeros();
  await collect();
  const before = memoryUsage().arrayBuffers;
  const runs = Array.from({ length: 16 }, runOfZeros);
  await collect();
  const held = memoryUsage().arrayBuffers - before;
  expect(runs.reduce((total, run) => total + run.byteLength, 0)).toBe(16 * 256 * 1024);
  // One encoder's block alone is 256 KiB.
  expect(held).toBeLessThan(256 * 1024);
});
