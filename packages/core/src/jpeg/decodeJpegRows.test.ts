import { describe, expect, it } from 'vitest';

import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { dcJpeg } from '../testing/jpegFixture.ts';

import { decodeJpeg, decodeJpegRows } from './decodeJpeg.ts';

// A 24 by 20 DC-only grey JPEG in one sequential scan, 3 by 3 blocks of 8 by 8, each a different flat grey.
const GREY = dcJpeg({ width: 24, height: 20, differences: [12, -5, 9, -20, 3, 7, -11, 4, 15] });
// Three components, the first sampled 2 by 2 and the others 1 by 1, so that one MCU row covers 16 rows: 2 by 2 MCUs of 6 blocks each.
const SAMPLED = dcJpeg({
  width: 24,
  height: 20,
  sampling: [0x22, 0x11, 0x11],
  differences: Array.from({ length: 4 * 6 }, (_, index) => ((index * 7) % 9) - 4),
});

const rowsOf = (rows: Iterable<Uint8Array>): Array<Array<number>> => Array.from(rows, row => [...row]);

describe('decodeJpegRows', () => {
  it('gives the rows decodeJpeg gives, with the same header', () => {
    const { jpeg } = decodeJpegRows(GREY);
    const whole = decodeJpeg(GREY);
    expect(rowsOf(jpeg.rows())).toStrictEqual(rowsOf(whole.rows()));
    expect({ ...jpeg, rows: undefined }).toStrictEqual({ ...whole, rows: undefined });
  });

  it('decodes samples past maxDecodedBytes, which decodeJpeg refuses before any row, since its caller holds one row at a time', () => {
    // 24 × 20 × 1 = 480 output bytes.
    expect(() => decodeJpeg(GREY, { maxDecodedBytes: 479 })).toThrow(expect.objectContaining({ reason: 'max-decoded-bytes' }));
    expect(decodeJpeg(GREY, { maxDecodedBytes: 480 }).height).toBe(20);
    const { jpeg } = decodeJpegRows(GREY, { maxDecodedBytes: 1 });
    expect(rowsOf(jpeg.rows())).toStrictEqual(rowsOf(decodeJpeg(GREY).rows()));
  });

  it('still refuses an MCU row past maxRowBytes', () => {
    // One MCU row of the grey image: 3 MCUs of one 8 by 8 block, 192 bytes of planes, and one output row of 24 bytes.
    expect(decodeJpegRows(GREY, { maxRowBytes: 216 }).bandBytes).toBe(216);
    expect(() => decodeJpegRows(GREY, { maxRowBytes: 215 })).toThrow(ResourceLimitError);
    expect(() => decodeJpegRows(GREY, { maxRowBytes: 215 })).toThrow(expect.objectContaining({ reason: 'max-row-bytes' }));
  });

  it('gives the bytes and the output rows one MCU row holds', () => {
    expect(decodeJpegRows(GREY)).toMatchObject({ bandBytes: 216, bandRows: 8 });
    // Two MCUs across, each 4 blocks of the first component and 1 of each other, 6 × 64 bytes each, and one output row of 24 × 3 bytes; an MCU row covers 2 × 8 rows.
    expect(decodeJpegRows(SAMPLED)).toMatchObject({ bandBytes: 2 * 6 * 64 + 72, bandRows: 16 });
    // At eighth scale a block is one sample: 2 × 6 bytes and one output row of 3 × 3 bytes, over 2 rows.
    expect(decodeJpegRows(SAMPLED, { scale: 'eighth' })).toMatchObject({ bandBytes: 2 * 6 + 9, bandRows: 2 });
  });
});
