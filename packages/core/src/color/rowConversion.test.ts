import { describe, expect, it } from 'vitest';

import { createColorTransform } from './createColorTransform.ts';
import { createRowConverters } from './rowConversion.ts';
import { iccProfile, lut8 } from './testing/iccProfiles.ts';

const inks = [37, 79, 142, 208] as const;

const rgbToCmyk = () =>
  createColorTransform(
    { kind: 'icc', profile: iccProfile() },
    iccProfile({
      header: { profileClass: 'output', colorSpace: 'CMYK' },
      pcsToDevice: { 1: lut8(3, 4, () => [...inks]) },
    }),
    { intent: 'relativeColorimetric', blackPointCompensation: false },
  );

describe('colour row conversion', () => {
  it('converts each repeated RGB8 pixel once, including a cached zero CMYK value', () => {
    const { convert, inputChannels, outputChannels } = rgbToCmyk();
    let conversions = 0;
    const { convertRow8 } = createRowConverters(
      (input, output) => {
        conversions++;
        convert(input, output);
      },
      inputChannels,
      outputChannels,
    );
    const output = new Uint8Array(16);
    convertRow8(Uint8Array.of(10, 90, 50, 10, 90, 50, 255, 255, 255, 255, 255, 255), output, 4);
    expect({ conversions, output: [...output] }).toStrictEqual({ conversions: 2, output: [...inks, ...inks, 0, 0, 0, 0, 0, 0, 0, 0] });
  });

  it('preserves the first output sample after an RGB16 row', () => {
    const { convert, inputChannels, outputChannels } = rgbToCmyk();
    const { convertRow16 } = createRowConverters(convert, inputChannels, outputChannels);
    const output = new Uint16Array(9).fill(0xa5_a5);
    convertRow16(Uint16Array.of(0, 2000, 4000, 65_535, 65_535, 65_535), output, 2);
    expect([...output]).toStrictEqual([...inks.map(ink => ink * 257), 0, 0, 0, 0, 0xa5_a5]);
  });
});
