import { describe, expect, it } from 'vitest';

import { ParseError } from '../error/parseError.ts';

import { buildHuffmanTable, EntropyReader } from './jpegSyntax.ts';

const zeroCode = () => buildHuffmanTable(Uint8Array.of(1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xc1), 0, 1);

describe('JPEG entropy reader', () => {
  it('looks up a six-bit code and decodes a seven-bit code by extending its prefix', () => {
    const table = buildHuffmanTable(Uint8Array.of(0, 0, 0, 0, 0, 2, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0x7d, 0xf2), 0, 3);
    const reader = new EntropyReader(Uint8Array.of(0x04, 0x27), 0, 2);

    expect(table.codes[1]).toBe((6 << 8) | 0x7d);
    expect(table.codes[2]).toBe(0);
    expect([reader.huffman(table), reader.huffman(table), reader.bitsOf(3)]).toStrictEqual([0x7d, 0xf2, 7]);
    reader.finish();
  });

  it('refills three ordinary bytes at once and serves later reads from them', () => {
    const reads: Array<string> = [];
    const data = new Proxy(Uint8Array.of(0xa6, 0x53, 0x96), {
      get(target, property: string | symbol): number | undefined {
        if (typeof property !== 'string') {
          return undefined;
        }
        reads.push(property);
        return target[Number(property)];
      },
    });
    const reader = new EntropyReader(data, 0, 3);

    expect(reader.bitsOf(8)).toBe(0xa6);
    expect(reads).toStrictEqual(['0', '1', '2']);
    expect(reader.bitsOf(16)).toBe(0x53_96);
    expect(reads).toStrictEqual(['0', '1', '2']);
    reader.finish();
  });

  it('leaves a restart marker at the refill boundary unread until the interval ends', () => {
    const table = zeroCode();
    const reader = new EntropyReader(Uint8Array.of(0xa6, 0x53, 0xff, 0xff, 0xd0, 0x7f), 0, 6);

    expect([reader.bitsOf(13), reader.huffman(table)]).toStrictEqual([0x14_ca, 0xc1]);
    reader.restart(0);
    expect(reader.huffman(table)).toBe(0xc1);
    reader.finish();

    const earlyRestart = Uint8Array.of(0xa6, 0x53, 0xff, 0xd0);
    const readAcrossMarker = (): number => {
      const atMarker = new EntropyReader(earlyRestart, 0, earlyRestart.length);
      atMarker.bitsOf(13);
      return atMarker.bitsOf(4);
    };
    expect(readAcrossMarker).toThrow(ParseError);
    expect(readAcrossMarker).toThrow(expect.objectContaining({ reason: 'image-invalid', offset: 2 }));
  });

  it('drops a zero stuffed after FF at the refill boundary', () => {
    const table = buildHuffmanTable(Uint8Array.of(0, 0, 0, 4, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0x63, 0x00, 0x12, 0xf4), 0, 4);
    const reader = new EntropyReader(Uint8Array.of(0xb4, 0x94, 0xff, 0x00, 0x55, 0xc8), 0, 6);

    expect([reader.bitsOf(14), reader.huffman(table), reader.bitsOf(6), reader.bitsOf(16)]).toStrictEqual([0x2d_25, 0xf4, 0x3f, 0x55_c8]);
    reader.finish();
  });

  it('decodes a symbol from the last bits without borrowing bits from the next marker', () => {
    const table = zeroCode();
    const reader = new EntropyReader(Uint8Array.of(0xba, 0x95, 0x52, 0xff, 0xd9), 0, 3);

    expect([reader.bitsOf(16), reader.bitsOf(5), reader.huffman(table), reader.bit(), reader.huffman(table)]).toStrictEqual([0xba_95, 0xa, 0xc1, 1, 0xc1]);
    reader.finish();
    expect(() => reader.bit()).toThrow(ParseError);
    expect(() => reader.bit()).toThrow(expect.objectContaining({ reason: 'image-truncated', offset: 3 }));
  });

  it('counts whole buffered bytes as trailing data at the end of the scan', () => {
    const table = zeroCode();
    const reader = new EntropyReader(Uint8Array.of(0x7f, 0x6e, 0x1e), 0, 3);

    expect(reader.huffman(table)).toBe(0xc1);
    const finish = (): void => {
      reader.finish();
    };
    expect(finish).toThrow(ParseError);
    expect(finish).toThrow(expect.objectContaining({ reason: 'image-invalid', offset: 1 }));
  });
});
