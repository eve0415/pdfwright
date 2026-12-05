import { describe, expect, it } from 'vitest';

import { ResourceLimitError } from '../error/resourceLimitError.ts';

import { RenderMemory } from './renderMemory.ts';

// 32 MiB, the live scratch and clip buffer bytes a render holds when no limit is given.
const DEFAULT_BYTES = 33_554_432;

describe.each([
  { name: 'no options', memory: () => new RenderMemory() },
  { name: 'options that give no limit', memory: () => new RenderMemory({}) },
  { name: 'an undefined byte limit', memory: () => new RenderMemory({ maxRenderBytes: undefined }) },
])('the default byte limit of $name', ({ memory }) => {
  it('reserves exactly 32 MiB at once', () => {
    const reserved = memory();
    reserved.reserve(DEFAULT_BYTES);
    expect(reserved.usedBytes).toBe(DEFAULT_BYTES);
  });

  it('refuses one byte past 32 MiB at once without counting it', () => {
    const reserved = memory();
    const over = (): void => {
      reserved.reserve(DEFAULT_BYTES + 1);
    };
    expect(over).toThrow(ResourceLimitError);
    expect(over).toThrow(expect.objectContaining({ reason: 'max-render-bytes' }));
    expect(reserved.usedBytes).toBe(0);
  });

  it('refuses one more byte beside 32 MiB held, and takes it again once a byte is released', () => {
    const reserved = memory();
    reserved.reserve(DEFAULT_BYTES - 1);
    reserved.reserve(1);
    const over = (): void => {
      reserved.reserve(1);
    };
    expect(over).toThrow(expect.objectContaining({ reason: 'max-render-bytes' }));
    expect(reserved.usedBytes).toBe(DEFAULT_BYTES);
    reserved.release(1);
    reserved.reserve(1);
    expect(reserved.usedBytes).toBe(DEFAULT_BYTES);
  });

  it('refuses a callback of one byte past 32 MiB and releases nothing it did not reserve', () => {
    const reserved = memory();
    expect(reserved.withBytes(DEFAULT_BYTES, () => reserved.usedBytes)).toBe(DEFAULT_BYTES);
    const over = (): number => reserved.withBytes(DEFAULT_BYTES + 1, () => 0);
    expect(over).toThrow(expect.objectContaining({ reason: 'max-render-bytes' }));
    expect(reserved.usedBytes).toBe(0);
  });
});
