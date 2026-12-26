import { describe, expect, it } from 'vitest';

import { measurementFields, runNode } from './memoryMeasurement.ts';

describe('print file memory', () => {
  it('keeps an 80 MB print file under the 120 MB Node memory ceiling', async () => {
    const { status, output, errors } = await runNode(['scripts/measurePrintMemory.ts']);
    expect([status, errors]).toStrictEqual([0, '']);
    const measured = measurementFields(
      output,
      ['inputBytes', 'pages', 'peakBytes', 'peakResidentBytes', 'loadPolls', 'fullSavePolls', 'fullBytes', 'streamedBytes', 'imageBytes'],
      [],
    );
    expect(measured.pages).toBe(10);
    expect([measured.inputBytes > 80_000_000, measured.inputBytes < 90_000_000]).toStrictEqual([true, true]);
    expect(measured.imageBytes).toBeGreaterThan(80_000_000);
    // Both saves keep the ten unmodified image streams, so each output is longer than their total.
    expect([measured.fullBytes > measured.imageBytes, measured.streamedBytes > measured.imageBytes]).toStrictEqual([true, true]);
    // The calls are synchronous, so only the samples their polls take see what they hold while they run.
    expect([measured.loadPolls > 0, measured.fullSavePolls > 0]).toStrictEqual([true, true]);
    expect(measured.peakBytes).toBeLessThanOrEqual(120_000_000);
    expect(measured.peakResidentBytes).toBeLessThanOrEqual(450_000_000);
  }, 120_000);
});
