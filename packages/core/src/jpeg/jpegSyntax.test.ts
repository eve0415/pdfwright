import { describe, expect, it } from 'vitest';

import { ParseError } from '../error/parseError.ts';

import { buildHuffmanTable, EntropyReader } from './jpegSyntax.ts';

const zeroCode = () => buildHuffmanTable(Uint8Array.of(1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xc1), 0, 1);

describe('JPEG entropy reader', () => {
  it('decodes canonical Huffman codes of every length from one to sixteen bits', () => {
    const symbols = Uint8Array.from({ length: 16 }, (_, index) => 0x80 + index);
    const table = buildHuffmanTable(Uint8Array.of(...new Uint8Array(16).fill(1), ...symbols), 0, symbols.length);
    // One code per length gives 0, 10, 110 and so on, ending with fifteen ones and a zero.
    const bits = Array.from(symbols, (_, index) => `${'1'.repeat(index)}0`).join('');
    const bytes: Array<number> = [];
    for (let offset = 0; offset < bits.length; offset += 8) {
      const value = Number.parseInt(bits.slice(offset, offset + 8), 2);
      bytes.push(value);
      if (value === 0xff) {
        bytes.push(0);
      }
    }
    const reader = new EntropyReader(Uint8Array.from(bytes), 0, bytes.length);

    expect(symbols.map(() => reader.huffman(table))).toStrictEqual(symbols);
    reader.finish();
  });

  it('reads each entropy byte once and stops at the scan end', () => {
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
    const reader = new EntropyReader(data, 0, 2);

    expect([reader.bitsOf(5), reader.bitsOf(11)]).toStrictEqual([0x14, 0x06_53]);
    reader.finish();
    expect(() => reader.bit()).toThrow(ParseError);
    expect(() => reader.bit()).toThrow(expect.objectContaining({ reason: 'image-truncated', offset: 2 }));
    expect(reads).toStrictEqual(['0', '1']);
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

  it('checks the restart marker immediately after the pad bits even with whole bytes buffered', () => {
    const table = buildHuffmanTable(Uint8Array.of(1, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xc1, 0x35), 0, 2);
    // The intervals contain codes 0 and 10, each followed by ones to fill the byte.
    const valid = Uint8Array.of(0x7f, 0xff, 0xd0, 0xbf);
    const reader = new EntropyReader(valid, 0, valid.length);
    const before = reader.huffman(table);
    reader.restart(0);
    expect([before, reader.huffman(table)]).toStrictEqual([0xc1, 0x35]);
    reader.finish();

    // Losing the FF makes both former marker bytes ordinary data that can be buffered before the restart.
    const damaged = Uint8Array.of(0x7f, 0x00, 0xd0, 0xbf);
    const restart = (): void => {
      const reader = new EntropyReader(damaged, 0, damaged.length);
      reader.huffman(table);
      reader.restart(0);
    };
    expect(restart).toThrow(ParseError);
    expect(restart).toThrow(expect.objectContaining({ reason: 'image-invalid', offset: 2 }));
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
