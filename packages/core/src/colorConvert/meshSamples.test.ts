import { describe, expect, it } from 'vitest';

import { createColorTransform } from '../color/createColorTransform.ts';
import { iccProfile, lut8 } from '../color/testing/iccProfiles.ts';
import { ParseError } from '../error/parseError.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { inOperationOf } from '../testing/inOperation.ts';

import { convertMeshSamples as convertMeshSamplesRaw } from './meshSamples.ts';

const convertMeshSamples = inOperationOf(convertMeshSamplesRaw);

const convert = (maxBytes: number): ReturnType<typeof convertMeshSamples> =>
  convertMeshSamples(Uint8Array.of(0b1010_0000), {
    type: 5,
    coordinateBits: 1,
    componentBits: 1,
    outputComponentBits: 1,
    flagBits: 0,
    channels: 1,
    outputChannels: 1,
    decode: [0, 1, 0, 1, 0, 1],
    transform: {
      convert: (input, output) => {
        output[0] = input[0] ?? 0;
      },
    },
    maxBytes,
  });

describe('convertMeshSamples', () => {
  it('allows twice the input length at the working limit and refuses a budget one byte smaller', () => {
    expect(convert(2)).toStrictEqual({ data: Uint8Array.of(0b1010_0000), records: 1 });
    expect(() => convert(1)).toThrow(ResourceLimitError);
    expect(() => convert(1)).toThrow(expect.objectContaining({ reason: 'mesh-working-bytes' }));
  });
});

// ICC.1:2022, 10.11: the source and destination tables preserve RGB and write its red complement as the fourth component.
const source = iccProfile({ deviceToPcs: { 0: lut8(3, 3, bits => bits.map(value => value * 255)) } });
const destination = iccProfile({
  header: { colorSpace: 'CMYK', profileClass: 'output' },
  pcsToDevice: { 0: lut8(3, 4, ([red = 0, green = 0, blue = 0]) => [red * 255, green * 255, blue * 255, (1 - red) * 255]) },
});
const transform = createColorTransform({ kind: 'icc', profile: source }, destination, { intent: 'relativeColorimetric', blackPointCompensation: false });
const options = {
  coordinateBits: 8,
  componentBits: 8,
  outputComponentBits: 8,
  flagBits: 8,
  channels: 3,
  outputChannels: 4,
  decode: [0, 1, 0, 1, 0, 1, 0, 1, 0, 1],
  transform,
  maxBytes: 4096,
};

// ISO 32000-1:2008, 8.7.4.5.5: Type 4 uses the low two flag bits, accepts edges 0 through 2, and rejects 3.
it('preserves Type 4 flags and coordinates while decoding and rounding each colour channel', () => {
  const parameters = { ...options, type: 4, decode: [0, 100, 0, 100, 0.125, 0.875, 0.25, 0.75, 0.375, 0.625] } as const;
  const data = Uint8Array.of(2, 17, 33, 0, 85, 170, 6, 42, 97, 255, 204, 51);
  expect(convertMeshSamples(data, parameters)).toStrictEqual({
    data: Uint8Array.of(2, 17, 33, 32, 106, 138, 223, 6, 42, 97, 223, 166, 108, 32),
    records: 2,
  });
  const invalid = Uint8Array.of(3, 17, 33, 0, 85, 170);
  expect(() => convertMeshSamples(invalid, parameters)).toThrow(ParseError);
  expect(() => convertMeshSamples(invalid, parameters)).toThrow(expect.objectContaining({ offset: 0 }));
});

// ISO 32000-1:2008, 8.7.4.5.7–8: a reused edge omits four coordinate pairs and two corner colours in both patch types.
it.each([6, 7] as const)('preserves every Type %i patch coordinate and converts only the stored corner colours', type => {
  const data: Array<number> = [];
  const expected: Array<number> = [];
  for (const [record, flag] of [0, 1, 2, 3, 0].entries()) {
    const pairs = (type === 6 ? 12 : 16) - (flag === 0 ? 0 : 4);
    const coordinates = Array.from({ length: pairs * 2 }, (_, index) => record * 32 + index);
    data.push(flag, ...coordinates);
    expected.push(flag, ...coordinates);
    for (let corner = 0; corner < (flag === 0 ? 4 : 2); corner++) {
      const red = 13 + record * 5 + corner;
      const green = 53 + record * 5 + corner;
      const blue = 91 + record * 5 + corner;
      data.push(red, green, blue);
      expected.push(red, green, blue, 255 - red);
    }
  }
  expect(convertMeshSamples(Uint8Array.from(data), { ...options, type })).toStrictEqual({ data: Uint8Array.from(expected), records: 5 });
});

it.each([6, 7] as const)('rejects a Type %i patch that reuses an edge before any patch has been read', type => {
  const coordinates = Array.from({ length: (type === 6 ? 8 : 12) * 2 }, (_, index) => index + 1);
  const data = Uint8Array.of(1, ...coordinates, 13, 53, 91, 17, 59, 97);
  const read = () => convertMeshSamples(data, { ...options, type });
  expect(read).toThrow(ParseError);
  expect(read).toThrow(expect.objectContaining({ offset: 0 }));
});
