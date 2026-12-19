import { memoryUsage } from 'node:process';

import { expect, it } from 'vitest';

import { createFlateRunEncoder } from '../packages/core/src/flate/flateRun.ts';

const isCollector = (value: unknown): value is () => void => typeof value === 'function';

// The node project starts its workers with --expose-gc.
const collect = async (): Promise<void> => {
  const gc: unknown = Object.getOwnPropertyDescriptor(globalThis, 'gc')?.value;
  if (!isCollector(gc)) {
    throw new Error('the node project must expose gc');
  }
  for (let pass = 0; pass < 5; pass += 1) {
    await new Promise(resolve => {
      setTimeout(resolve, 0);
    });
    gc();
  }
};

// A whole block of zeros compresses to a few hundred bytes, while its encoder works in a 256 KiB block and 1 MiB of tokens.
const runOfZeros = () => {
  const encoder = createFlateRunEncoder();
  encoder.push(new Uint8Array(256 * 1024));
  return encoder.finish();
};

it('keeps a run’s compressed bytes and none of its encoder’s buffers', async () => {
  await collect();
  const before = memoryUsage().arrayBuffers;
  const runs = Array.from({ length: 16 }, runOfZeros);
  await collect();
  const held = memoryUsage().arrayBuffers - before;
  expect(runs.reduce((total, run) => total + run.byteLength, 0)).toBe(16 * 256 * 1024);
  // One encoder's block alone is 256 KiB.
  expect(held).toBeLessThan(256 * 1024);
});
