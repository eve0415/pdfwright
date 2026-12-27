import { describe, expect, it } from 'vitest';

import { measurementFields, runNode } from './memoryMeasurement.ts';

describe('image conversion in Node', () => {
  it('converts the shared performance fixture through a streamed save in a Node child process', async () => {
    const { status, output, errors } = await runNode(['scripts/measureImageConversion.ts']);
    expect([status, errors]).toStrictEqual([0, '']);
    const result = measurementFields(output, ['pixels', 'converted', 'savedBytes'], ['kind']);
    expect([result.converted, result.kind, result.pixels]).toStrictEqual([1, 'streamed', 524_288]);
    expect(result.savedBytes).toBeGreaterThan(0);
  }, 120_000);
});
