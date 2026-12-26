import { describe, expect, it } from 'vitest';

import { arrayBufferBytes } from '../testing/heldHeap.ts';
import { latin1Bytes } from '../testing/pdfBuilder.ts';

import { readContent } from './contentOperations.ts';

// The ArrayBuffer bytes allocated while the first operation of `text` is read.
const allocated = (text: string): readonly [number, number] => {
  const content = latin1Bytes(text);
  const before = arrayBufferBytes();
  const reader = readContent(content, 256);
  reader.next();
  const after = arrayBufferBytes();
  reader.return([]);
  return [after - before, content.length];
};

const MEBIBYTE = 1024 * 1024;

describe('memory for the ends of inline images', () => {
  it.each([
    // The walk scans to the end of the stream and finds no end marker, so both its scan table and its record of failed walks are needed.
    ['a DCT image whose scan data runs to the end of the stream', `BI /F /DCT ID ÿØÿÚ\u0000\u0002${' '.repeat(4 * MEBIBYTE)}`],
    ['measured samples that a long run of white space follows', `BI /W 1 /H 1 /BPC 8 /CS /G ID x${' '.repeat(4 * MEBIBYTE)}EI`],
  ])('takes at most a quarter of the stream length for %s', (_, text) => {
    const [bytes, length] = allocated(text);
    expect(bytes <= length / 4).toBe(true);
  });

  it('takes no table for content whose inline images end without one', () => {
    const [bytes] = allocated(`BI /F /DCT ID ÿØÿÙ\nEI ${'0 0 m '.repeat(MEBIBYTE)}`);
    expect(bytes < 4096).toBe(true);
  });
});
