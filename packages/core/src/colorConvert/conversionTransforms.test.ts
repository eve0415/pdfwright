import type { CalRgbSource } from '../color/calibratedSource.ts';
import type { RewriteColorOptions } from './rewriteContent.ts';

import { describe, expect, it } from 'vitest';

import { createColorTransform } from '../color/createColorTransform.ts';
import { iccProfile, lut8 } from '../color/testing/iccProfiles.ts';
import { inOperation } from '../testing/inOperation.ts';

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

const CAL_RGB_PARAMETERS = [
  ['whitePoint.x', 0.9505],
  ['whitePoint.z', 1.089],
  ['gamma[0]', 2.2],
  ['gamma[1]', 1.8],
  ['gamma[2]', 1.6],
  ['matrix[0]', 0.4124],
  ['matrix[1]', 0.2126],
  ['matrix[2]', 0.0193],
  ['matrix[3]', 0.3576],
  ['matrix[4]', 0.7152],
  ['matrix[5]', 0.1192],
  ['matrix[6]', 0.1805],
  ['matrix[7]', 0.0722],
  ['matrix[8]', 0.9505],
] as const;

/** A CalRGB source from the values of CAL_RGB_PARAMETERS, with the one at `nudged` raised by 0.01. */
const calRgbNudged = (nudged?: number): CalRgbSource => {
  const [x = 0, z = 0, gammaR = 0, gammaG = 0, gammaB = 0, m0 = 0, m1 = 0, m2 = 0, m3 = 0, m4 = 0, m5 = 0, m6 = 0, m7 = 0, m8 = 0] = CAL_RGB_PARAMETERS.map(
    ([, value], index) => (index === nudged ? value + 0.01 : value),
  );
  return { kind: 'calRGB', whitePoint: { x, y: 1, z }, gamma: [gammaR, gammaG, gammaB], matrix: [m0, m1, m2, m3, m4, m5, m6, m7, m8] };
};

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

  it.each(CAL_RGB_PARAMETERS.map(([name], index) => [name, index] as const))('keeps CalRGB sources apart that differ only in %s', (_name, index) => {
    const options = conversionOptions();
    withConversionTransforms(options, () => {
      const base = conversionTransform(options, calRgbNudged(), 'relativeColorimetric');
      expect(conversionTransform(options, calRgbNudged(), 'relativeColorimetric')).toBe(base);
      expect(conversionTransform(options, calRgbNudged(index), 'relativeColorimetric')).not.toBe(base);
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

  it('shares transforms within one operation outside a conversion, for the options it asked for last', () => {
    const options = conversionOptions();
    const first = inOperation(() => {
      const transform = conversionTransform(options, iccSource(1), 'relativeColorimetric');
      expect(conversionTransform(options, iccSource(1), 'relativeColorimetric')).toBe(transform);
      expect(conversionTransform(conversionOptions(), iccSource(1), 'relativeColorimetric')).not.toBe(transform);
      return transform;
    });
    expect(inOperation(() => conversionTransform(options, iccSource(1), 'relativeColorimetric'))).not.toBe(first);
  });

  it.each([
    ['a conversion', withConversionTransforms],
    [
      'an operation outside a conversion',
      (_options: RewriteColorOptions, run: () => void): void => {
        inOperation(run);
      },
    ],
  ] as const)('keeps the 32 most recently used transforms of %s and drops the least recently used for the 33rd', (_scope, within) => {
    const options = conversionOptions();
    within(options, () => {
      const first = conversionTransform(options, iccSource(0), 'relativeColorimetric');
      const second = conversionTransform(options, iccSource(1), 'relativeColorimetric');
      const third = conversionTransform(options, iccSource(2), 'relativeColorimetric');
      for (let index = 3; index < 31; index++) {
        conversionTransform(options, iccSource(index), 'relativeColorimetric');
      }
      // Using the first while the cache holds 31 leaves the second least recently used.
      expect(conversionTransform(options, iccSource(0), 'relativeColorimetric')).toBe(first);
      conversionTransform(options, iccSource(31), 'relativeColorimetric');
      conversionTransform(options, iccSource(32), 'relativeColorimetric');
      expect(conversionTransform(options, iccSource(0), 'relativeColorimetric')).toBe(first);
      expect(conversionTransform(options, iccSource(2), 'relativeColorimetric')).toBe(third);
      expect(conversionTransform(options, iccSource(1), 'relativeColorimetric')).not.toBe(second);
    });
  });
});
