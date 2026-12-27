import { ResourceLimitError } from '@pdfwright/core';
import { describe, expect, it, vi } from 'vitest';

import { NativeWork } from './nativeWork.ts';

const unbounded = { maxProcessedBytes: Number.POSITIVE_INFINITY, maxHeldBytes: Number.POSITIVE_INFINITY, stop: undefined };

describe('native work', () => {
  it('accepts charges up to maxProcessedBytes and refuses the one that passes it', () => {
    const work = new NativeWork({ ...unbounded, maxProcessedBytes: 100 });
    work.charge(60);
    work.charge(40);
    const over = (): void => {
      work.charge(1);
    };
    expect(over).toThrow(ResourceLimitError);
    expect(over).toThrow(expect.objectContaining({ reason: 'max-processed-bytes' }));
  });

  it('holds up to maxHeldBytes, counting what is released as free and what only needs room not at all', () => {
    const work = new NativeWork({ ...unbounded, maxHeldBytes: 100 });
    work.hold(70);
    work.checkRoom(30);
    work.release(20);
    work.hold(50);
    const over = [
      (): void => {
        work.hold(1);
      },
      (): void => {
        work.checkRoom(1);
      },
    ];
    for (const refused of over) {
      expect(refused).toThrow(ResourceLimitError);
      expect(refused).toThrow(expect.objectContaining({ reason: 'max-held-bytes' }));
    }
  });

  it('gives the smaller of what can still be held and processed as its room, with the refusal of more', () => {
    const work = new NativeWork({ ...unbounded, maxProcessedBytes: 100, maxHeldBytes: 90 });
    work.hold(30);
    work.charge(30);
    const held = work.room();
    work.charge(20);
    const processed = work.room();
    expect([held, processed].map(({ bytes, option, refusal }) => ({ bytes, option, reason: refusal().reason }))).toStrictEqual([
      { bytes: 60, option: 'maxHeldBytes', reason: 'max-held-bytes' },
      { bytes: 50, option: 'maxProcessedBytes', reason: 'max-processed-bytes' },
    ]);
  });

  it('asks to stop once each time the charges reach another 65,536 bytes', () => {
    const stop = vi.fn<() => void>();
    const work = new NativeWork({ ...unbounded, stop });
    const asked = [65_535, 1, 65_535, 1, 200_000, 60_000].map(bytes => {
      work.charge(bytes);
      return stop.mock.calls.length;
    });
    // The last charge leaves the total at 391,072, short of 6 × 65,536.
    expect(asked).toStrictEqual([0, 1, 1, 2, 3, 3]);
  });
});
