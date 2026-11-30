import { describe, expect, it } from 'vitest';

import { ResourceLimitError } from '../error/resourceLimitError.ts';

import { convertMeshSamples } from './meshSamples.ts';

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
