import { memoryUsage } from 'node:process';

import { expect, it } from 'vitest';

import { InlineImageEnds } from '../packages/core/src/content/inlineImageData.ts';
import { SpanView } from '../packages/core/src/object/spanView.ts';

const isCollector = (value: unknown): value is () => void => typeof value === 'function';

// The node project starts its workers with --expose-gc.
const heldBytes = (): number => {
  const gc: unknown = Object.getOwnPropertyDescriptor(globalThis, 'gc')?.value;
  if (!isCollector(gc)) {
    throw new Error('the node project must expose gc');
  }
  gc();
  const { heapUsed, arrayBuffers } = memoryUsage();
  return heapUsed + arrayBuffers;
};

// ITU-T T.81 (1992), B.1.1.2 and B.1.1.3: a marker is any number of 0xFF bytes and a code, and TEM, 0xFF01, stands alone, so either run is a JPEG's markers without end.
it.each([
  ['fill bytes', [0xff, 0xff]],
  ['markers without a length', [0xff, 0x01]],
])('holds one bit for each byte at most while it follows a JPEG of %s to the end of the content', (_, [first, second]) => {
  const run = new Uint8Array(4 * 1024 * 1024);
  for (let index = 0; index < run.length; index += 2) {
    run[index] = first ?? 0;
    run[index + 1] = second ?? 0;
  }
  run.set([0xff, 0xd8]);
  const last = Uint8Array.of(0x20, 0x20);
  const held: Array<number> = [];
  // The last two bytes lie in a span of their own, which is located as the walk reaches the end of the run.
  const view = new SpanView({
    byteLength: run.length + last.length,
    locateSpan: position => {
      if (position < run.length) {
        return { bytes: run, start: 0 };
      }
      held.push(heldBytes());
      return { bytes: last, start: run.length };
    },
  });
  const before = heldBytes();
  expect(new InlineImageEnds(view).jpegEi(0)).toBeUndefined();
  expect(held.length).toBeGreaterThan(0);
  // One bit a byte is 512 KiB, and a table of the ends of white-space or scan runs a sixteenth of the bytes.
  expect(Math.max(...held) - before).toBeLessThan(1024 * 1024);
});
