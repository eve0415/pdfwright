import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { md5 } from '../hash/md5.ts';

import { createInverseDctScratch, inverseDctInto } from './jpegInverseDct.ts';
import { inverseDct } from './testing/inverseDct.ts';

const coefficients = (): Int32Array => Int32Array.from(Array.from({ length: 64 }, (_, index) => (index === 0 ? 128 : ((index * 37) % 23) - 11)));

const clamped = (value: number): number => Math.max(0, Math.min(255, Math.round(value)));

// cos((2x + 1) × u × π / 16) for x of 0 to 3, written as the decoder fixes them so that its rounding repeats across runtimes; the other four positions mirror these.
const REFERENCE_COSINES = [
  [1, 0.98078528040323043, 0.92387953251128674, 0.83146961230254524, Math.SQRT1_2, 0.55557023301960229, 0.38268343236508984, 0.19509032201612833],
  [1, 0.83146961230254524, 0.38268343236508984, -0.19509032201612819, -Math.SQRT1_2, -0.98078528040323043, -0.92387953251128685, -0.55557023301960218],
  [1, 0.55557023301960229, -0.38268343236508973, -0.98078528040323043, -Math.SQRT1_2, 0.1950903220161283, 0.92387953251128652, 0.83146961230254546],
  [1, 0.19509032201612833, -0.92387953251128674, -0.55557023301960218, Math.SQRT1_2, 0.83146961230254546, -0.38268343236508989, -0.98078528040323065],
];

const referenceBasis = (position: number, frequency: number): number => {
  const value = REFERENCE_COSINES[position < 4 ? position : 7 - position]?.[frequency] ?? Number.NaN;
  return position < 4 || frequency % 2 === 0 ? value : -value;
};

// ITU-T T.81 (1992), A.3.3: the direct sum over the 64 coefficients, with the sums taken in order of increasing frequency.
const referenceInverseDct = (block: Int32Array): Uint8Array => {
  const intermediate = new Float64Array(64);
  const output = new Uint8Array(64);
  for (let row = 0; row < 8; row++) {
    for (let x = 0; x < 8; x++) {
      let sum = 0;
      for (let frequency = 0; frequency < 8; frequency++) {
        sum += (frequency === 0 ? Math.SQRT1_2 : 1) * (block[row * 8 + frequency] ?? 0) * referenceBasis(x, frequency);
      }
      intermediate[row * 8 + x] = sum;
    }
  }
  for (let y = 0; y < 8; y++) {
    for (let x = 0; x < 8; x++) {
      let sum = 0;
      for (let frequency = 0; frequency < 8; frequency++) {
        sum += (frequency === 0 ? Math.SQRT1_2 : 1) * (intermediate[frequency * 8 + x] ?? 0) * referenceBasis(y, frequency);
      }
      output[y * 8 + x] = clamped(128 + sum / 4);
    }
  }
  return output;
};

describe('jpeg inverse DCT', () => {
  it('pins the inverse DCT output across runtimes', () => {
    const digest = [...md5(inverseDct(coefficients()))].map(value => value.toString(16).padStart(2, '0')).join('');
    expect(digest).toBe('114740e0166b329fff476c007e2d1a59');
  });
});

describe('properties', () => {
  it('writes the samples of the direct inverse DCT, into any place of a destination and with a scratch reused across blocks', async () => {
    // Mostly zeros, as dequantized blocks are, with magnitudes from a single step up to the whole Int32 range, which saturates the samples.
    const coefficient = fc.oneof(
      { weight: 6, arbitrary: fc.constant(0) },
      { weight: 3, arbitrary: fc.integer({ min: -300, max: 300 }) },
      { weight: 1, arbitrary: fc.integer({ min: -(2 ** 31), max: 2 ** 31 - 1 }) },
    );
    const block = fc.array(coefficient, { minLength: 64, maxLength: 64 }).map(values => Int32Array.from(values));
    await fc.assert(
      fc.property(block, block, fc.integer({ min: 0, max: 8 }), fc.integer({ min: 0, max: 8 }), (first, second, column, row) => {
        const scratch = createInverseDctScratch();
        const stride = 24;
        const destination = new Uint8Array(stride * 24).fill(7);
        const expected = new Uint8Array(stride * 24).fill(7);
        inverseDctInto(first, scratch, destination, row * stride + column, stride);
        inverseDctInto(second, scratch, destination, row * stride + column + 8 * stride + 8, stride);
        for (const [offset, source] of [
          [row * stride + column, first],
          [row * stride + column + 8 * stride + 8, second],
        ] as const) {
          const samples = referenceInverseDct(source);
          for (let y = 0; y < 8; y++) {
            expected.set(samples.subarray(y * 8, y * 8 + 8), offset + y * stride);
          }
        }
        expect(destination).toStrictEqual(expected);
        expect(inverseDct(first)).toStrictEqual(referenceInverseDct(first));
      }),
    );
  });

  it('turns a DC-only block into the uniform sample 128 + DC / 8', async () => {
    // ITU-T T.81 (1992), A.3.3: with only S00 nonzero, every sample is S00 × (1/√2)² / 4 plus the level shift of 128. Exact halves are left out, because T.81 does not fix how the IDCT rounds them.
    await fc.assert(
      fc.property(fc.integer({ min: -256, max: 255 }), fc.integer({ min: -3, max: 3 }), (eighth, remainder) => {
        const block = new Int32Array(64);
        block[0] = eighth * 8 + remainder;
        expect(inverseDct(block)).toStrictEqual(new Uint8Array(64).fill(clamped(128 + (eighth * 8 + remainder) / 8)));
      }),
    );
  });
});
