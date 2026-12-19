import { ValidationError } from '@pdfwright/core';
import { describe, expect, it } from 'vitest';

import { thumbnailBlock } from './thumbnailBlock.ts';

const encoder = new TextEncoder();
const block = (header: ReadonlyArray<string>, rest = ''): string => {
  const prefix = header.map(line => `${line}\r`).join('');
  return new TextDecoder().decode(thumbnailBlock({ bytes: encoder.encode(prefix + rest), metaDataLength: encoder.encode(prefix).length }));
};
const boxes = (box: string): ReadonlyArray<string> => [
  '%!PS-Adobe-3.0 ',
  '%%Title: (題)',
  `%%BoundingBox: ${box}`,
  '%%HiResBoundingBox: 0.25 0 1 2',
  '%%EndComments',
];

// Decodes the pixel data as files saved at compatibility 17 code it: after a 256-entry RGB palette and the letters RLE, FD, a count and an index give a run.
const pixels = (hex: string): { readonly palette: Uint8Array; readonly indexes: ReadonlyArray<number> } => {
  const bytes = Uint8Array.fromHex(hex);
  expect(new TextDecoder().decode(bytes.subarray(768, 771))).toBe('RLE');
  const indexes: Array<number> = [];
  for (let at = 771; at < bytes.length; at += 3) {
    expect(bytes[at]).toBe(0xfd);
    indexes.push(...Array.from({ length: bytes[at + 1] ?? 0 }, () => bytes[at + 2] ?? -1));
  }
  return { palette: bytes.subarray(0, 768), indexes };
};

describe('block 1 of the compatibility 17 container', () => {
  it.each([
    { box: '0 0 100 100', width: 128, height: 128 },
    { box: '-10 5 90 55', width: 128, height: 64 },
    // 128 × 33 / 100 is 42.24 pixels, and the multiple of 4 above it is 44.
    { box: '0 0 33 100', width: 44, height: 128 },
    { box: '0 0 2000 1', width: 128, height: 4 },
    { box: '7 7 7 7', width: 4, height: 4 },
  ])('holds the boxes and a blank $width × $height thumbnail for the box $box', ({ box, width, height }) => {
    const lines = block(boxes(box), '%%BoundingBox: 9 9 9 9\r').split('\r');
    expect(lines.slice(0, 3)).toStrictEqual([
      `%%BoundingBox: ${box}`,
      '%%HiResBoundingBox: 0.25 0 1 2',
      `%AI7_Thumbnail: ${String(width)} ${String(height)} 8`,
    ]);
    expect(lines.slice(-2)).toStrictEqual(['%%EndData', '']);
    const data = lines.slice(4, -2);
    // The count covers the hex lines with their % and CR.
    expect(lines[3]).toBe(`%%BeginData: ${String(data.reduce((total, line) => total + line.length + 1, 0))} Hex Bytes`);
    expect(data.slice(0, -1).every(line => line.length === 61)).toBe(true);
    expect(data.every(line => /^%[0-9A-F]{1,60}$/u.test(line))).toBe(true);
    const { palette, indexes } = pixels(data.map(line => line.slice(1)).join(''));
    expect(indexes).toStrictEqual(Array.from({ length: width * height }, () => 255));
    expect(palette.subarray(255 * 3)).toStrictEqual(Uint8Array.of(255, 255, 255));
  });

  it.each(['%%BoundingBox: 0 0 1 1', '%%HiResBoundingBox: 0 0 1 1'])('refuses a header that holds only %s', line => {
    expect(() => block([line])).toThrow(ValidationError);
    expect(() => block([line])).toThrow(expect.objectContaining({ reason: 'illustrator-model' }));
  });
});
