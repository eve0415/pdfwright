import type { CalRgbSource } from '../color/calibratedSource.ts';
import type { RewriteColorOptions } from './rewriteContent.ts';

import { describe, expect, it } from 'vitest';

import { createColorTransform } from '../color/createColorTransform.ts';
import { iccProfile, lut8 } from '../color/testing/iccProfiles.ts';

import { conversionTransform, withConversionTransforms } from './conversionTransforms.ts';

const conversionOptions = (): RewriteColorOptions => ({
  sourceRgbProfile: iccProfile(),
  outputProfile: iccProfile({
    header: { profileClass: 'output', colorSpace: 'CMYK' },
    pcsToDevice: {
      0: lut8(3, 4, bits => [bits[0] === 1 ? 20 : 200, bits[1] === 1 ? 40 : 160, bits[2] === 1 ? 60 : 120, 90]),
      1: lut8(3, 4, bits => [bits[0] === 1 ? 10 : 210, bits[1] === 1 ? 70 : 140, bits[2] === 1 ? 30 : 180, 50]),
    },
  }),
  blackPointCompensation: false,
});

const calRgb = (gamma: number, matrixFirst = 1): CalRgbSource => ({
  kind: 'calRGB',
  whitePoint: { x: 0.9505, y: 1, z: 1.089 },
  gamma: [gamma, 1, 1],
  matrix: [matrixFirst, 0, 0, 0, 1, 0, 0, 0, 1],
});

const iccSource = (firstIdentityByte: number) =>
  ({ kind: 'icc', profile: iccProfile({ identity: Uint8Array.of(firstIdentityByte, ...new Uint8Array(15)) }) }) as const;

const converted = (transform: ReturnType<typeof conversionTransform>, rgb: ReadonlyArray<number>): Array<number> => {
  const output = new Float64Array(4);
  transform.convert(Float64Array.from(rgb), output);
  return [...output];
};

describe('conversion transforms', () => {
  it('shares one transform per source value and intent within a conversion', () => {
    const options = conversionOptions();
    withConversionTransforms(options, () => {
      const first = conversionTransform(options, iccSource(1), 'relativeColorimetric');
      expect(conversionTransform(options, iccSource(1), 'relativeColorimetric')).toBe(first);
      expect(conversionTransform(options, iccSource(2), 'relativeColorimetric')).not.toBe(first);
      expect(conversionTransform(options, iccSource(1), 'perceptual')).not.toBe(first);
      const calibrated = conversionTransform(options, calRgb(2.2), 'relativeColorimetric');
      expect(conversionTransform(options, calRgb(2.2), 'relativeColorimetric')).toBe(calibrated);
      expect(conversionTransform(options, calRgb(1.8), 'relativeColorimetric')).not.toBe(calibrated);
      expect(conversionTransform(options, { ...calRgb(2.2), whitePoint: { x: 0.9505, y: 1, z: 1.088 } }, 'relativeColorimetric')).not.toBe(calibrated);
      const gray = conversionTransform(options, { kind: 'calGray', whitePoint: { x: 0.9505, y: 1, z: 1.089 }, gamma: 2.2 }, 'relativeColorimetric');
      expect(conversionTransform(options, { kind: 'calGray', whitePoint: { x: 0.9505, y: 1, z: 1.089 }, gamma: 2.2 }, 'relativeColorimetric')).toBe(gray);
      expect(conversionTransform(options, { kind: 'calGray', whitePoint: { x: 0.9505, y: 1, z: 1.089 }, gamma: 1.8 }, 'relativeColorimetric')).not.toBe(gray);
    });
  });

  it('keeps calibrated sources apart that differ only in the sign of a zero', () => {
    const options = conversionOptions();
    withConversionTransforms(options, () => {
      const positive = conversionTransform(options, calRgb(2.2, 0), 'relativeColorimetric');
      expect(conversionTransform(options, calRgb(2.2, -0), 'relativeColorimetric')).not.toBe(positive);
    });
  });

  it('converts with the options, source and intent it was asked for', () => {
    const options = conversionOptions();
    const rgb = [0.2, 0.7, 0.4];
    const expected = (intent: 'perceptual' | 'relativeColorimetric') =>
      converted(createColorTransform(calRgb(2.2), options.outputProfile, { intent, blackPointCompensation: false, lut8LabEncoding: 'icc' }), rgb);
    withConversionTransforms(options, () => {
      const relative = conversionTransform(options, calRgb(2.2), 'relativeColorimetric');
      const perceptual = conversionTransform(options, calRgb(2.2), 'perceptual');
      expect([converted(relative, rgb), converted(perceptual, rgb)]).toStrictEqual([expected('relativeColorimetric'), expected('perceptual')]);
      expect(converted(relative, rgb)).not.toStrictEqual(converted(perceptual, rgb));
    });
  });

  it('builds a new transform outside a conversion and after one ends', () => {
    const options = conversionOptions();
    expect(conversionTransform(options, iccSource(1), 'relativeColorimetric')).not.toBe(conversionTransform(options, iccSource(1), 'relativeColorimetric'));
    const inside = withConversionTransforms(options, () => conversionTransform(options, iccSource(1), 'relativeColorimetric'));
    expect(conversionTransform(options, iccSource(1), 'relativeColorimetric')).not.toBe(inside);
  });

  it('ends the conversion when it throws', () => {
    const options = conversionOptions();
    let inside: ReturnType<typeof conversionTransform> | undefined;
    expect(() =>
      withConversionTransforms(options, () => {
        inside = conversionTransform(options, iccSource(1), 'relativeColorimetric');
        throw new RangeError('stop');
      }),
    ).toThrow(RangeError);
    expect(inside).toBeDefined();
    expect(conversionTransform(options, iccSource(1), 'relativeColorimetric')).not.toBe(inside);
  });

  it('shares nothing between two conversions', () => {
    const first = conversionOptions();
    const second = conversionOptions();
    withConversionTransforms(first, () => {
      withConversionTransforms(second, () => {
        expect(conversionTransform(second, iccSource(1), 'relativeColorimetric')).not.toBe(conversionTransform(first, iccSource(1), 'relativeColorimetric'));
      });
    });
  });

  it('keeps the 32 most recently used transforms and drops the least recently used for the 33rd', () => {
    const options = conversionOptions();
    withConversionTransforms(options, () => {
      const oldest = conversionTransform(options, iccSource(0), 'relativeColorimetric');
      const second = conversionTransform(options, iccSource(1), 'relativeColorimetric');
      for (let index = 2; index < 32; index++) {
        conversionTransform(options, iccSource(index), 'relativeColorimetric');
      }
      expect(conversionTransform(options, iccSource(0), 'relativeColorimetric')).toBe(oldest);
      conversionTransform(options, iccSource(32), 'relativeColorimetric');
      expect(conversionTransform(options, iccSource(1), 'relativeColorimetric')).not.toBe(second);
      expect(conversionTransform(options, iccSource(0), 'relativeColorimetric')).toBe(oldest);
    });
  });
});
