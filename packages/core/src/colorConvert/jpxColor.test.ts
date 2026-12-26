import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import cmykProfile from '../../../../tests/fixtures/icc/synthetic-cmyk.icc?icc-bytes';
import { srgbProfileBytes } from '../color/srgbSource.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { currentMeter } from '../operation/operation.ts';
import { gammaCurveTag, iccProfileBytes, withMalformedCopyright } from '../testing/iccProfileBytes.ts';
import { inOperation } from '../testing/inOperation.ts';
import { atCuts, atEveryCut, cutPositions } from '../testing/streamCuts.ts';

import { jpxColorFamily } from './jpxColor.ts';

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

const grayProfile = iccProfileBytes({ profileClass: 'mntr', colorSpace: 'GRAY', pcs: 'XYZ ', tags: [['kTRC', gammaCurveTag(2.2)]] });
const signature = box('jP  ', Uint8Array.of(0x0d, 0x0a, 0x87, 0x0a));
const rgb = box('colr', Uint8Array.of(1, 0, 0, 0, 0, 0, 16));
const enumerated = (space: number): Uint8Array => jpx(box('colr', Uint8Array.of(1, 0, 0, 0, 0, 0, space)));
const jpx = (color: Uint8Array, header: 8 | 16 = 8, before: Uint8Array = new Uint8Array()): Uint8Array => {
  const jp2h = box('jp2h', color, header);
  const data = new Uint8Array(signature.length + before.length + jp2h.length);
  data.set(signature);
  data.set(before, signature.length);
  data.set(jp2h, signature.length + before.length);
  return data;
};

it('reads extended and ordinary JP2 headers at every cut and distinguishes RGB from gray, CMYK, other and truncated headers', () => {
  for (const [data, family] of [
    [jpx(rgb, 16), 'rgb'],
    [jpx(rgb), 'rgb'],
    [enumerated(17), 'gray'],
    [enumerated(12), 'cmyk'],
    [enumerated(18), undefined],
    [jpx(rgb).subarray(0, -1), undefined],
  ] as const) {
    for (const split of atEveryCut(data)) {
      expect(jpxColorFamily(split, 0)).toBe(family);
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
  expect(inOperation(() => jpxColorFamily(split, profile.length))).toBe('rgb');
  const read = () => jpxColorFamily(split, profile.length - 1);
  expect(read).toThrow(ResourceLimitError);
  expect(read).toThrow(expect.objectContaining({ reason: 'image-working-bytes' }));
});

it('charges one copy of a split ICC profile and none for a profile that fits in one span', () => {
  const profile = srgbProfileBytes();
  const payload = Uint8Array.from([2, 0, 0, ...profile]);
  const bytes = jpx(box('colr', payload));
  const profileStart = bytes.length - profile.length;
  for (const [cut, expected] of [
    [signature.length, 0],
    [profileStart + 1, profile.length],
  ] as const) {
    const used = inOperation(() => {
      expect(jpxColorFamily(atCuts(bytes, [cut - 1]), profile.length)).toBe('rgb');
      return currentMeter().used;
    });
    expect(used).toBe(expected);
  }
});

describe('properties', () => {
  it('skips unrecognized boxes and reads the same colr probe at arbitrary cuts', async () => {
    await fc.assert(
      fc.property(fc.uint8Array({ maxLength: 256 }), cutPositions, (payload, cuts) => {
        const input = jpx(rgb, 16, box('free', payload));
        expect(jpxColorFamily(input, 0)).toBe('rgb');
        expect(jpxColorFamily(atCuts(input, cuts), 0)).toBe('rgb');
      }),
    );
  });
});

it('uses all four bytes of a box length when skipping a large box', () => {
  const before = box('free', new Uint8Array(0x1_00_00_00 - 8));
  expect(jpxColorFamily(jpx(rgb, 8, before), 0)).toBe('rgb');
});

it('requires each ordinary box to hold its eight-byte header', () => {
  expect(jpxColorFamily(jpx(rgb, 8, box('free', new Uint8Array())), 0)).toBe('rgb');
  const short = new Uint8Array(7);
  new DataView(short.buffer).setUint32(0, 7);
  short.set(new TextEncoder().encode('fre'), 4);
  expect(jpxColorFamily(jpx(rgb, 8, short), 0)).toBeUndefined();
});

it('rejects a header box one byte beyond the data even when its colour box is complete', () => {
  const bytes = jpx(rgb);
  expect(jpxColorFamily(bytes, 0)).toBe('rgb');
  new DataView(bytes.buffer).setUint32(signature.length, bytes.length - signature.length + 1);
  expect(jpxColorFamily(bytes, 0)).toBeUndefined();
});

it('takes the family of an embedded ICC profile from its colour space', () => {
  const families = [srgbProfileBytes(), grayProfile, cmykProfile].map(profile =>
    jpxColorFamily(jpx(box('colr', Uint8Array.from([2, 0, 0, ...profile]))), profile.length),
  );
  expect(families).toStrictEqual(['rgb', 'gray', 'cmyk']);
});

it('accepts an embedded ICC profile only for colour method 2', () => {
  const profile = srgbProfileBytes();
  const payload = Uint8Array.from([2, 0, 0, ...profile]);
  expect(jpxColorFamily(jpx(box('colr', payload)), profile.length)).toBe('rgb');
  payload[0] = 3;
  expect(jpxColorFamily(jpx(box('colr', payload)), profile.length)).toBeUndefined();
});

it('accepts an embedded RGB profile whose copyright tag is malformed', () => {
  const profile = withMalformedCopyright(srgbProfileBytes());
  expect(jpxColorFamily(jpx(box('colr', Uint8Array.from([2, 0, 0, ...profile]))), profile.length)).toBe('rgb');
});

it('gives no family for invalid and unsupported embedded ICC profiles', () => {
  for (const [offset, value] of [
    [36, 0],
    [8, 5],
  ] as const) {
    const profile = srgbProfileBytes();
    profile[offset] = value;
    const payload = Uint8Array.from([2, 0, 0, ...profile]);
    expect(jpxColorFamily(jpx(box('colr', payload)), profile.length)).toBeUndefined();
  }
});

it('refuses colour boxes shorter than the method, precedence and approximation fields across spans', () => {
  for (const payload of [Uint8Array.of(2, 0, 0), Uint8Array.of(2, 0), Uint8Array.of(2), new Uint8Array()]) {
    const bytes = jpx(box('colr', payload));
    expect(jpxColorFamily(bytes, 0)).toBeUndefined();
    for (const split of atEveryCut(bytes)) {
      expect(jpxColorFamily(split, 0)).toBeUndefined();
    }
  }
});
