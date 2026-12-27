import { describe, expect, it } from 'vitest';

import { measurementFields, runNode } from './memoryMeasurement.ts';

describe('conversion memory', () => {
  it('streams ten 300 dpi A4 RGB pages within 120 MB', async () => {
    const { status, output, errors } = await runNode(['scripts/measureConversionMemory.ts']);
    expect([status, errors]).toStrictEqual([0, '']);
    const measured = measurementFields(
      output,
      ['inputBytes', 'pages', 'peakBytes', 'peakResidentBytes', 'loadPolls', 'convertPolls', 'streamedBytes', 'convertedImages'],
      ['streamedKind'],
    );
    expect([measured.pages, measured.convertedImages, measured.streamedKind]).toStrictEqual([10, 10, 'streamed']);
    expect(measured.streamedBytes).toBeGreaterThan(0);
    expect([measured.inputBytes > 80_000_000, measured.inputBytes < 90_000_000]).toStrictEqual([true, true]);
    // The calls are synchronous, so only the samples their polls take see what they hold while they run.
    expect([measured.loadPolls > 0, measured.convertPolls > 0]).toStrictEqual([true, true]);
    expect(measured.peakBytes).toBeLessThanOrEqual(120_000_000);
    expect(measured.peakResidentBytes).toBeLessThanOrEqual(450_000_000);
  }, 600_000);
});
