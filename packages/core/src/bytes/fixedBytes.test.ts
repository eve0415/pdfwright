import { describe, expect, it } from 'vitest';

import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { processedBytesBudget } from '../error/workBudget.ts';

import { borrowBytes, fixedBytes } from './fixedBytes.ts';

const resizable = (length: number): ArrayBuffer => new ArrayBuffer(length, { maxByteLength: length * 2 });

describe('fixed bytes', () => {
  it('charges every copied byte of resizable input at the budget and one byte past it', () => {
    const bytes = new Uint8Array(resizable(3));
    bytes.set([17, 29, 43]);
    const meter = processedBytesBudget(3);
    expect(fixedBytes(bytes, meter)).toStrictEqual(Uint8Array.of(17, 29, 43));
    expect(meter.used).toBe(3);
    const copy = () => fixedBytes(bytes, processedBytesBudget(2));
    expect(copy).toThrow(ResourceLimitError);
    expect(copy).toThrow(expect.objectContaining({ reason: 'max-processed-bytes' }));
  });

  it.each(['detach', 'shrink'] as const)('refuses an input view made empty by %s', change => {
    const buffer = resizable(4);
    const bytes = new Uint8Array(buffer, 1, 3);
    bytes.set([17, 29, 43]);
    expect(borrowBytes(bytes)).toStrictEqual(Uint8Array.of(17, 29, 43));
    if (change === 'detach') {
      buffer.transfer();
    } else {
      buffer.resize(3);
    }
    for (const read of [() => borrowBytes(bytes), () => fixedBytes(bytes)]) {
      expect(read).toThrow(InvalidArgumentError);
      expect(read).toThrow(expect.objectContaining({ reason: 'detached-input' }));
    }
  });

  it('keeps plain views in fixed-length memory', () => {
    const whole = Uint8Array.of(1, 2, 3, 4);
    const part = whole.subarray(1, 3);
    expect(
      [whole, part].map(bytes => {
        const view = fixedBytes(bytes);
        return [view === bytes, view.buffer === bytes.buffer, view.byteOffset, [...view]];
      }),
    ).toStrictEqual([
      [true, true, 0, [1, 2, 3, 4]],
      [true, true, 1, [2, 3]],
    ]);
  });

  it('borrows the intrinsic range when an input used earlier misreports its length', () => {
    const bytes = Uint8Array.of(5, 11, 19);
    fixedBytes(bytes);
    Object.defineProperty(bytes, 'length', { value: 1 });
    const view = borrowBytes(bytes);
    expect([view.buffer, view.byteOffset, [...view]]).toStrictEqual([bytes.buffer, 0, [5, 11, 19]]);
  });

  it('copies the current bytes of an array whose memory is resizable, a length-tracking one included, into a fixed-length buffer', () => {
    const tracking = new Uint8Array(resizable(4));
    tracking.set([1, 2, 3, 4]);
    const fixedView = new Uint8Array(resizable(4), 1, 2);
    fixedView.set([5, 6]);
    const copies = [fixedBytes(tracking), fixedBytes(fixedView)];
    expect(
      copies.map(copy => [[...copy], copy.buffer === tracking.buffer || copy.buffer === fixedView.buffer, 'resizable' in copy.buffer && copy.buffer.resizable]),
    ).toStrictEqual([
      [[1, 2, 3, 4], false, false],
      [[5, 6], false, false],
    ]);
  });
});

it('borrows and retains fixed input with a custom buffer tag', () => {
  const bytes = Uint8Array.of(17, 29);
  Object.defineProperty(bytes.buffer, Symbol.toStringTag, { value: 'TaggedBuffer' });
  const view = borrowBytes(bytes);
  expect([view.buffer === bytes.buffer, [...view], fixedBytes(bytes) === bytes]).toStrictEqual([true, [17, 29], true]);
});

it('copies resizable input with a shadowed resizable property', () => {
  const buffer = resizable(3);
  const bytes = new Uint8Array(buffer, 1, 2);
  bytes.set([23, 41]);
  Object.defineProperty(buffer, 'resizable', { value: false });
  const copy = fixedBytes(bytes);
  buffer.resize(0);
  expect([...copy]).toStrictEqual([23, 41]);
});
