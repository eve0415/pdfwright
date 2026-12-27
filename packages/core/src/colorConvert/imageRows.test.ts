import { describe, expect, it } from 'vitest';

import { createColorTransform } from '../color/createColorTransform.ts';
import { iccProfile, lut8 } from '../color/testing/iccProfiles.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { currentMeter } from '../operation/operation.ts';
import { inOperation } from '../testing/inOperation.ts';

import { convertImageRow, imageByteRows, readImageSample } from './imageRows.ts';

// ICC.1:2022, 10.11: matching XYZ lookup tables preserve the first three channels and complement the first in the fourth.
const source = iccProfile({ deviceToPcs: { 0: lut8(3, 3, bits => bits.map(value => value * 255)) } });
const destination = iccProfile({
  header: { colorSpace: 'CMYK', profileClass: 'output' },
  pcsToDevice: { 0: lut8(3, 4, ([red = 0, green = 0, blue = 0]) => [red * 255, green * 255, blue * 255, (1 - red) * 255]) },
});
const transform = createColorTransform({ kind: 'icc', profile: source }, destination, { intent: 'relativeColorimetric', blackPointCompensation: false });

// 2^48 pixels of four output bytes each, 2^50 bytes, past the memory any engine maps for one array (ECMA-262 16th edition (ES2025), 6.2.9.1).
const convertTooMuch = (): void => {
  convertImageRow(new Uint8Array(0), { width: 2 ** 48, channels: 3, bits: 8, transform, decode: undefined });
};

describe('image row samples', () => {
  // ISO 32000-1:2008, 8.9.3: samples occupy the high-order bits first, including both bytes of a 16-bit component.
  it('reads every component across byte boundaries at each image bit depth', () => {
    for (const [bits, bytes, expected] of [
      [1, [0xb2, 0x69], [1, 0, 1, 1, 0, 0, 1, 0, 0, 1, 1, 0, 1, 0, 0, 1]],
      [2, [0x1b, 0xe4], [0, 1, 2, 3, 3, 2, 1, 0]],
      [4, [0x1e, 0xa3], [1, 14, 10, 3]],
      [8, [17, 203, 5, 128], [17, 203, 5, 128]],
      [16, [0x12, 0x34, 0xab, 0xcd, 0x00, 0xff], [0x12_34, 0xab_cd, 0x00_ff]],
    ] as const) {
      const row = Uint8Array.from(bytes);
      expect(expected.map((_, index) => readImageSample(row, index, bits))).toStrictEqual(expected);
    }
  });

  it('converts every 16-bit pixel and writes both bytes of each output channel', () => {
    const input = Uint8Array.of(0x12, 0x34, 0xab, 0xcd, 0x56, 0x78, 0x01, 0x02, 0x89, 0xab, 0xfe, 0xdc);
    expect(convertImageRow(input, { width: 2, channels: 3, bits: 16, transform, decode: undefined })).toStrictEqual(
      Uint8Array.of(0x12, 0x34, 0xab, 0xcd, 0x56, 0x78, 0xed, 0xcb, 0x01, 0x02, 0x89, 0xab, 0xfe, 0xdc, 0xfe, 0xfd),
    );
  });

  // ISO 32000-1:2008, 8.9.5: each component has its own Decode interval, which can be reversed.
  it('decodes distinct channel intervals before rounding 8-bit output', () => {
    expect(
      convertImageRow(Uint8Array.of(0, 85, 170, 255, 204, 51), {
        width: 2,
        channels: 3,
        bits: 8,
        transform,
        decode: [0.12, 0.88, 0.75, 0.25, 0.2, 0.8],
      }),
    ).toStrictEqual(Uint8Array.of(31, 149, 153, 224, 224, 89, 82, 31));
  });

  it('rounds decoded 16-bit channels before splitting their high and low bytes', () => {
    expect(
      convertImageRow(Uint8Array.of(0x12, 0x34, 0xab, 0xcd, 0x56, 0x78), {
        width: 1,
        channels: 3,
        bits: 16,
        transform,
        decode: [1, 0, 0.125, 0.875, 0.25, 0.75],
      }),
    ).toStrictEqual(Uint8Array.of(0xed, 0xcb, 0xa0, 0xda, 0x6b, 0x3c, 0x12, 0x34));
  });

  // ISO 32000-1:2008, 11.6.5.3: unblend each component using its matte, retain fully transparent pixels, and clamp recovered colours.
  it('unblends each pixel with its own alpha and clamps both ends of the component range', () => {
    expect(
      convertImageRow(Uint8Array.of(51, 102, 153, 70, 130, 190, 0, 255, 64, 17, 34, 51), {
        width: 4,
        channels: 3,
        bits: 8,
        transform,
        decode: undefined,
        matte: { values: [0.2, 0.4, 0.6], alpha: Float64Array.of(0, 0.5, 0.25, 1) },
      }),
    ).toStrictEqual(Uint8Array.of(51, 102, 153, 204, 89, 158, 227, 166, 0, 255, 0, 255, 17, 34, 51, 238));
  });

  // A decoded component is no 8-bit sample, so no cache holds it, and only the pixel before gives a colour again.
  it('charges a row that Decode maps 32 bytes for each pixel of another colour than the one before', () => {
    const row = Uint8Array.of(9, 9, 9, 9, 9, 9, 200, 9, 9, 200, 9, 9, 200, 9, 8, 9, 9, 9);
    const read = (decode: ReadonlyArray<number> | undefined) =>
      inOperation(() => [convertImageRow(row, { width: 6, channels: 3, bits: 8, transform, decode }), currentMeter().used] as const);
    const [identity, charged] = read([0, 1, 0, 1, 0, 1]);
    expect(charged).toBe(4 * 32);
    expect(identity).toStrictEqual(read(undefined)[0]);
  });

  it('throws ResourceLimitError allocation-failed with the bytes of a converted row the engine cannot allocate', () => {
    expect(convertTooMuch).toThrow(ResourceLimitError);
    expect(convertTooMuch).toThrow(expect.objectContaining({ reason: 'allocation-failed', length: 2 ** 50 }));
  });

  it('borrows complete rows and assembles rows split across spans without changing their bytes', () => {
    const data = Uint8Array.of(1, 2, 3, 4, 5, 6, 7, 8, 9);
    const contiguous = [...imageByteRows(data, 3)];
    const segmented = [...imageByteRows({ byteLength: data.length, spans: [data.subarray(0, 4), data.subarray(4, 5), data.subarray(5)] }, 3)];
    const expected = [Uint8Array.of(1, 2, 3), Uint8Array.of(4, 5, 6), Uint8Array.of(7, 8, 9)];
    expect(contiguous).toStrictEqual(expected);
    expect(segmented).toStrictEqual(expected);
    expect(contiguous.map(row => row.buffer === data.buffer)).toStrictEqual([true, true, true]);
    expect(segmented.map(row => row.buffer === data.buffer)).toStrictEqual([true, false, true]);
  });
});
