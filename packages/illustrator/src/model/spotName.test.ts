import { describe, expect, it } from 'vitest';

import { decodeSpotName, spotNameKey } from './spotName.ts';

const encoder = new TextEncoder();

describe('decodeSpotName', () => {
  it('replaces the C0 controls and U+007F, keeps the C1 controls and returns the bytes only for a name that lost some', () => {
    const lossy = encoder.encode('\u0000A\u001f\u007fZ');
    expect(decodeSpotName(lossy)).toStrictEqual({ name: '\ufffdA\ufffd\ufffdZ', nameBytes: lossy });
    expect(decodeSpotName(encoder.encode(' ~\u0080\u009f青'))).toStrictEqual({ name: ' ~\u0080\u009f青' });
  });
});

describe('spotNameKey', () => {
  it('gives names of 20,000 bytes different keys when they differ in one byte on either side of a chunk edge', () => {
    const name = new Uint8Array(20_000).fill(0x80);
    const keys = [0, 8191, 8192, 19_999].map(index => spotNameKey(name.with(index, 0x81)));
    expect(new Set([spotNameKey(name), ...keys]).size).toBe(5);
    expect(keys.map(key => key.length)).toStrictEqual([20_000, 20_000, 20_000, 20_000]);
  });
});
