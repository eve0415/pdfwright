import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { srgbProfileBytes } from '../color/srgbSource.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { atCuts, atEveryCut, cutPositions } from '../testing/streamCuts.ts';

import { jpxHasRgbColor } from './jpxColor.ts';

const box = (type: string, payload: Uint8Array, header: 8 | 16 = 8): Uint8Array => {
  const bytes = new Uint8Array(header + payload.length);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, header === 16 ? 1 : bytes.length);
  bytes.set(new TextEncoder().encode(type), 4);
  if (header === 16) {
    view.setUint32(12, bytes.length);
  }
  bytes.set(payload, header);
  return bytes;
};

const signature = box('jP  ', Uint8Array.of(0x0d, 0x0a, 0x87, 0x0a));
const rgb = box('colr', Uint8Array.of(1, 0, 0, 0, 0, 0, 16));
const gray = box('colr', Uint8Array.of(1, 0, 0, 0, 0, 0, 17));
const jpx = (color: Uint8Array, header: 8 | 16 = 8, before: Uint8Array = new Uint8Array()): Uint8Array => {
  const jp2h = box('jp2h', color, header);
  const data = new Uint8Array(signature.length + before.length + jp2h.length);
  data.set(signature);
  data.set(before, signature.length);
  data.set(jp2h, signature.length + before.length);
  return data;
};

it('reads extended and ordinary JP2 headers at every cut and distinguishes RGB from grey and truncated headers', () => {
  for (const [data, accepted] of [
    [jpx(rgb, 16), true],
    [jpx(rgb), true],
    [jpx(gray), false],
    [jpx(rgb).subarray(0, -1), false],
  ] as const) {
    for (const split of atEveryCut(data)) {
      expect(jpxHasRgbColor(split, 0)).toBe(accepted);
    }
  }
});

it('bounds the ICC payload before reading it across spans', () => {
  const profile = srgbProfileBytes();
  const colr = new Uint8Array(3 + profile.length);
  colr[0] = 2;
  colr.set(profile, 3);
  const data = jpx(box('colr', colr));
  const split = { byteLength: data.length, spans: Array.from(data, (_, i) => data.subarray(i, i + 1)) };
  expect(jpxHasRgbColor(split, profile.length)).toBe(true);
  const read = () => jpxHasRgbColor(split, profile.length - 1);
  expect(read).toThrow(ResourceLimitError);
  expect(read).toThrow(expect.objectContaining({ reason: 'image-working-bytes' }));
});

describe('properties', () => {
  it('skips unrecognized boxes and reads the same colr probe at arbitrary cuts', () => {
    fc.assert(
      fc.property(fc.uint8Array({ maxLength: 256 }), cutPositions, (payload, cuts) => {
        const input = jpx(rgb, 16, box('free', payload));
        expect(jpxHasRgbColor(atCuts(input, cuts), 0)).toBe(jpxHasRgbColor(input, 0));
      }),
    );
  });
});
