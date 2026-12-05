import { expect, it } from 'vitest';

import { ResourceLimitError } from '../error/resourceLimitError.ts';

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
