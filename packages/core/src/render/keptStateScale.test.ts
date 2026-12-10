import { describe, expect, it } from 'vitest';

import { scaledBound, scaledCount } from './keptStateScale.ts';

// The fixed bounds renderPage's keptStateScaleBytes scales: 16 MiB, 4 MiB, 4.5 MiB, 8,192, 1,024, 256, 64 and 32,768.
const BOUNDS = [16_777_216, 4_194_304, 4_718_592, 8192, 1024, 256, 64, 32_768] as const;

describe('scaledBound', () => {
  it('gives each bound itself at the default of 33,554,432', () => {
    expect(BOUNDS.map(bound => scaledBound(bound, 33_554_432))).toStrictEqual([16_777_216, 4_194_304, 4_718_592, 8192, 1024, 256, 64, 32_768]);
  });

  it('gives each bound 0 at 0', () => {
    expect(BOUNDS.map(bound => scaledBound(bound, 0))).toStrictEqual([0, 0, 0, 0, 0, 0, 0, 0]);
  });

  it('doubles each bound at twice the default', () => {
    expect(BOUNDS.map(bound => scaledBound(bound, 67_108_864))).toStrictEqual([33_554_432, 8_388_608, 9_437_184, 16_384, 2048, 512, 128, 65_536]);
  });

  it('rounds the scaled bound down', () => {
    expect([
      // 1,024 × 4,194,304 / 33,554,432 is 128 exactly.
      scaledBound(1024, 4_194_304),
      // 16,777,216 × 33,554,431 / 33,554,432 is 16,777,215.5.
      scaledBound(16_777_216, 33_554_431),
      // 64 × 131,071 / 33,554,432 is 0.249…, and 64 × 524,288 / 33,554,432 is 1 exactly, so 524,287 gives 0.
      scaledBound(64, 131_071),
      scaledBound(64, 524_288),
      scaledBound(64, 524_287),
      // 4,718,592 × 7 / 33,554,432 is 0.984…, and 4,718,592 × 8 / 33,554,432 is 1.125.
      scaledBound(4_718_592, 7),
      scaledBound(4_718_592, 8),
    ]).toStrictEqual([128, 16_777_215, 0, 1, 0, 0, 1]);
  });

  it('scales exactly at the largest safe integers', () => {
    expect([
      // 4,718,592 × (2^53 − 1) / 2^25 = 9 × 2^19 × (2^53 − 1) / 2^25 = 9 × 2^47 − 9 / 64, rounded down to 9 × 2^47 − 1.
      scaledBound(4_718_592, Number.MAX_SAFE_INTEGER),
      // 16,777,216 × (2^53 − 1) / 2^25 = 2^52 − 1/2, rounded down to 2^52 − 1.
      scaledBound(16_777_216, Number.MAX_SAFE_INTEGER),
      // 4,718,592 × (2^53 − 8) / 2^25 = 9 × 2^47 − 72 / 64, rounded down to 9 × 2^47 − 2; the naive Math.floor(4,718,592 × (2^53 − 8) / 2^25) gives 9 × 2^47 − 1, since the product rounds up before it is divided.
      scaledBound(4_718_592, 9_007_199_254_740_984),
    ]).toStrictEqual([1_266_637_395_197_951, 4_503_599_627_370_495, 1_266_637_395_197_950]);
    expect(Math.floor((4_718_592 * 9_007_199_254_740_984) / 33_554_432)).toBe(1_266_637_395_197_951);
  });
});

describe('scaledCount', () => {
  it('gives each count itself at the default and keeps at least 1 where the bound scales to 0', () => {
    expect([
      ...BOUNDS.map(bound => scaledCount(bound, 33_554_432)),
      ...BOUNDS.map(bound => scaledCount(bound, 0)),
      // 64 at 131,071 scales to 0 and 1,024 at 32,767 to 0.999…, both kept at 1; 1,024 at 65,536 scales to 2.
      scaledCount(64, 131_071),
      scaledCount(1024, 32_767),
      scaledCount(1024, 65_536),
    ]).toStrictEqual([16_777_216, 4_194_304, 4_718_592, 8192, 1024, 256, 64, 32_768, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 2]);
  });
});
