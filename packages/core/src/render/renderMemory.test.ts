import { describe, expect, it } from 'vitest';

import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { HeldBytes } from '../operation/heldBytes.ts';

import { RenderMemory } from './renderMemory.ts';

it('reserves through the exact working byte limit and releases on failure', () => {
  const memory = new RenderMemory({ maxRenderBytes: 18 });
  const nested = (): number => memory.withBytes(9, () => memory.withBytes(9, () => 42));
  expect(nested()).toBe(42);
  const over = (): number => memory.withBytes(9, () => memory.withBytes(10, () => 42));
  expect(over).toThrow(ResourceLimitError);
  expect(over).toThrow(expect.objectContaining({ reason: 'max-render-bytes' }));
  expect(nested()).toBe(42);
});

it('checks the band size at the pixel limit and one pixel past', () => {
  const memory = new RenderMemory({ maxPixels: 6 });
  expect(() => {
    memory.checkPixels(6);
  }).not.toThrow();
  const over = (): void => {
    memory.checkPixels(7);
  };
  expect(over).toThrow(ResourceLimitError);
  expect(over).toThrow(expect.objectContaining({ reason: 'max-render-pixels' }));
});

it('keeps a reservation past one call up to the byte limit and refuses one byte more without counting it', () => {
  const memory = new RenderMemory({ maxRenderBytes: 30 });
  memory.reserve(12);
  memory.reserve(18);
  expect(memory.usedBytes).toBe(30);
  const over = (): void => {
    memory.reserve(1);
  };
  expect(over).toThrow(ResourceLimitError);
  expect(over).toThrow(expect.objectContaining({ reason: 'max-render-bytes' }));
  expect(memory.usedBytes).toBe(30);
  memory.release(12);
  memory.reserve(11);
  expect(memory.usedBytes).toBe(29);
  memory.release(29);
  expect(memory.usedBytes).toBe(0);
});

it('counts reservations and callback bytes against the same limit', () => {
  const memory = new RenderMemory({ maxRenderBytes: 20 });
  memory.reserve(7);
  expect(memory.withBytes(13, () => memory.usedBytes)).toBe(20);
  const over = (): number => memory.withBytes(14, () => 0);
  expect(over).toThrow(expect.objectContaining({ reason: 'max-render-bytes' }));
  expect(memory.usedBytes).toBe(7);
});

it('releases the bytes of a callback that throws', () => {
  const memory = new RenderMemory({ maxRenderBytes: 20 });
  memory.reserve(5);
  const failing = (): never =>
    memory.withBytes(15, () => {
      throw new SyntaxError('use failed');
    });
  expect(failing).toThrow(SyntaxError);
  expect(memory.usedBytes).toBe(5);
});

it('refuses to release more than is reserved and leaves the count unchanged', () => {
  const memory = new RenderMemory();
  memory.reserve(8);
  const below = (): void => {
    memory.release(9);
  };
  expect(below).toThrow(RangeError);
  expect(memory.usedBytes).toBe(8);
  memory.release(8);
  expect(memory.usedBytes).toBe(0);
});

it.each([-1, 0.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1])('rejects %s bytes before counting anything', bytes => {
  const memory = new RenderMemory();
  memory.reserve(4);
  expect(() => {
    memory.reserve(bytes);
  }).toThrow(RangeError);
  expect(() => {
    memory.release(bytes);
  }).toThrow(RangeError);
  expect(() => memory.withBytes(bytes, () => 0)).toThrow(RangeError);
  expect(memory.usedBytes).toBe(4);
});

it('keeps the most bytes reserved at once, through releases and a refusal', () => {
  const memory = new RenderMemory({ maxRenderBytes: 100 });
  memory.reserve(30);
  memory.reserve(40);
  memory.release(30);
  memory.reserve(50);
  expect(() => {
    memory.reserve(11);
  }).toThrow(expect.objectContaining({ reason: 'max-render-bytes' }));
  memory.release(90);
  // The peak is the 90 bytes of 40 and 50 held together, not the 70 before nor the 101 refused.
  expect([memory.usedBytes, memory.peakBytes]).toStrictEqual([0, 90]);
});

it('ensures bytes up to what is left beside the reservations and refuses one byte more, counting nothing either way', () => {
  const memory = new RenderMemory({ maxRenderBytes: 30 });
  memory.reserve(12);
  memory.ensure(18);
  expect(memory.usedBytes).toBe(12);
  expect(memory.peakBytes).toBe(12);
  const over = (): void => {
    memory.ensure(19);
  };
  expect(over).toThrow(ResourceLimitError);
  expect(over).toThrow(expect.objectContaining({ reason: 'max-render-bytes' }));
  expect(memory.usedBytes).toBe(12);
  expect(memory.peakBytes).toBe(12);
  expect(() => {
    memory.ensure(-1);
  }).toThrow(RangeError);
});

// A kept buffer of `bytes` that writes `name` into `dropped` when it is dropped.
const keptBuffer = (name: string, bytes: number, dropped: Array<string>) => ({
  bytes,
  drop: (): void => {
    dropped.push(name);
  },
});

describe('a kept buffer', () => {
  it('is dropped only by a reservation that does not fit beside it, the one kept first before the others', () => {
    const dropped: Array<string> = [];
    const memory = new RenderMemory({ maxRenderBytes: 100 });
    expect([memory.keep(keptBuffer('first', 30, dropped)), memory.keep(keptBuffer('second', 20, dropped))]).toStrictEqual([true, true]);
    memory.reserve(50);
    expect([memory.usedBytes, [...dropped]]).toStrictEqual([100, []]);
    memory.reserve(1);
    expect([memory.usedBytes, [...dropped]]).toStrictEqual([71, ['first']]);
  });

  it('is kept only where it fits with nothing dropped, and never when a reservation is refused whatever is dropped', () => {
    const dropped: Array<string> = [];
    const memory = new RenderMemory({ maxRenderBytes: 100 });
    memory.reserve(40);
    memory.keep(keptBuffer('first', 30, dropped));
    expect([memory.fits(30), memory.fits(31), memory.keep(keptBuffer('second', 31, dropped))]).toStrictEqual([true, false, false]);
    expect(() => {
      memory.reserve(61);
    }).toThrow(expect.objectContaining({ reason: 'max-render-bytes' }));
    expect([memory.usedBytes, [...dropped]]).toStrictEqual([70, []]);
    memory.reserve(60);
    expect([memory.usedBytes, dropped]).toStrictEqual([100, ['first']]);
  });

  it('is no longer counted once forgotten, and forgetting it again counts nothing', () => {
    const memory = new RenderMemory({ maxRenderBytes: 100 });
    const buffer = keptBuffer('first', 30, []);
    memory.keep(buffer);
    memory.forget(buffer);
    memory.forget(buffer);
    expect(memory.usedBytes).toBe(0);
  });

  it('cannot be given back as a reservation', () => {
    const memory = new RenderMemory({ maxRenderBytes: 100 });
    memory.reserve(10);
    memory.keep(keptBuffer('first', 30, []));
    expect(() => {
      memory.release(11);
    }).toThrow(RangeError);
    expect(memory.usedBytes).toBe(40);
  });

  it('gives its bytes to another holder of the ledger before the ledger refuses it', () => {
    const dropped: Array<string> = [];
    const held = new HeldBytes({ maxBytes: 100, reason: 'max-held-bytes', call: 'renderPage' });
    const memory = new RenderMemory({ maxRenderBytes: 1000 }, held);
    memory.keep(keptBuffer('first', 60, dropped));
    expect([memory.fits(40), memory.fits(41)]).toStrictEqual([true, false]);
    held.account('Another holder').reserve(41);
    expect([memory.usedBytes, held.usedBytes, dropped]).toStrictEqual([0, 41, ['first']]);
  });
});
