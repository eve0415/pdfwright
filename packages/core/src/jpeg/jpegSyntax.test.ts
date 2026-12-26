import { describe, expect, it } from 'vitest';

import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { ParseError } from '../error/parseError.ts';
import { byteView, SpanView } from '../object/spanView.ts';
import { atEveryCut } from '../testing/streamCuts.ts';

import { buildHuffmanTable, EntropyReader, entropyReader, segment } from './jpegSyntax.ts';

const zeroCode = () => buildHuffmanTable(Uint8Array.of(1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xc1), 0, 1);

it('accepts the two-byte marker length and refuses a one-byte length', () => {
  const valid = Uint8Array.of(0, 2);
  for (const data of [valid, ...atEveryCut(valid)]) {
    expect(segment(byteView(data), 0)).toStrictEqual({ start: 2, end: 2 });
  }
  const invalid = Uint8Array.of(0, 1);
  for (const data of [invalid, ...atEveryCut(invalid)]) {
    const read = () => segment(byteView(data), 0);
    expect(read).toThrow(ParseError);
    expect(read).toThrow(expect.objectContaining({ reason: 'image-invalid', offset: 0 }));
  }
});

it('extends signed entropy values on both sides of the sign boundary', () => {
  const bytes = Uint8Array.of(0, 0x73, 0);
  for (const data of [bytes, ...atEveryCut(bytes)]) {
    const reader = entropyReader(byteView(data), 1, 2, false);
    expect([reader.signed(0), reader.signed(3), reader.signed(3)]).toStrictEqual([0, -4, 4]);
    reader.finish();
  }
});

it('reads every entropy bit across spans and refuses the first bit past the scan', () => {
  const bytes = Uint8Array.of(0xa6, 0x53, 0x96);
  for (const data of atEveryCut(bytes)) {
    const reader = entropyReader(byteView(data), 0, bytes.length, false);
    expect([reader.bitsOf(5), reader.bitsOf(19)]).toStrictEqual([0x14, 0x06_53_96]);
    reader.finish();
    const read = () => reader.bit();
    expect(read).toThrow(ParseError);
    expect(read).toThrow(expect.objectContaining({ reason: 'image-truncated', offset: 3 }));
  }
});

it('removes stuffed bytes across every entropy span boundary', () => {
  for (const [bytes, expected] of [
    [Uint8Array.of(0xa6, 0xff, 0, 0x53, 0x96), [0xa6, 0xff, 0x53, 0x96]],
    [Uint8Array.of(0xa6, 0x53, 0xff, 0, 0x96), [0xa6, 0x53, 0xff, 0x96]],
  ] as const) {
    for (const data of atEveryCut(bytes)) {
      const reader = entropyReader(byteView(data), 0, bytes.length, false);
      expect([reader.bitsOf(8), reader.bitsOf(8), reader.bitsOf(8), reader.bitsOf(8)]).toStrictEqual(expected);
      reader.finish();
    }
  }
});

it('refuses a restart number without its FF prefix across spans', () => {
  for (const bytes of [Uint8Array.of(0x7f, 0xd0), Uint8Array.of(0x7f, 0, 0xd0, 0xbf)]) {
    for (const data of atEveryCut(bytes)) {
      const reader = entropyReader(byteView(data), 0, bytes.length, false);
      expect(reader.huffman(zeroCode())).toBe(0xc1);
      let failure: unknown;
      try {
        reader.restart(0);
      } catch (error: unknown) {
        failure = error;
      }
      expect(failure).toBeInstanceOf(ParseError);
      expect(failure).toMatchObject({ reason: 'image-invalid', offset: 2 });
    }
  }
});

it.each([
  { name: 'pad bits of 0', bytes: [0x00, 0xff, 0xd0, 0x00], stray: undefined },
  { name: 'fill bytes before the marker', bytes: [0x7f, 0xff, 0xff, 0xff, 0xd0, 0x7f], stray: undefined },
  { name: 'whole bytes before the marker', bytes: [0x7f, 0x35, 0xc1, 0xff, 0xd0, 0x7f], stray: 1 },
  { name: 'a stuffed byte before the marker', bytes: [0x7f, 0xff, 0x00, 0x35, 0xff, 0xd0, 0x7f], stray: 1 },
  { name: 'whole bytes at the end', bytes: [0x7f, 0xff, 0xd0, 0x7f, 0x35, 0xff, 0x00], stray: 4 },
])('passes over $name when tolerant', ({ bytes, stray }) => {
  const whole = Uint8Array.from(bytes);
  for (const data of [whole, ...atEveryCut(whole)]) {
    const reader = entropyReader(byteView(data), 0, whole.length, true);
    const codes = [reader.huffman(zeroCode())];
    reader.restart(0);
    codes.push(reader.huffman(zeroCode()));
    reader.finish();
    expect([codes, reader.stray]).toStrictEqual([[0xc1, 0xc1], stray]);
  }
});

it('refuses a restart marker of another number, or none, when tolerant too', () => {
  for (const [bytes, reason, offset] of [
    [[0x7f, 0x35, 0xff, 0xd1, 0x7f], 'image-invalid', 4],
    [[0x7f, 0x35, 0x7f], 'image-truncated', 3],
  ] as const) {
    const whole = Uint8Array.from(bytes);
    for (const data of [whole, ...atEveryCut(whole)]) {
      const reader = entropyReader(byteView(data), 0, whole.length, true);
      reader.huffman(zeroCode());
      const restart = (): void => {
        reader.restart(0);
      };
      expect(restart).toThrow(expect.objectContaining({ name: 'ParseError', reason, offset }));
    }
  }
});

it('rechecks the entropy span cached before returning control to the caller', () => {
  const first = Uint8Array.of(0xa6, 0x53, 0x96);
  const view = new SpanView({ byteLength: 4, spans: [first, Uint8Array.of(0x7f)] });
  const reader = entropyReader(view, 0, 4, false);
  expect(reader.bitsOf(5)).toBe(0x14);
  reader.checkInput();
  first.buffer.transfer();
  const check = () => {
    reader.checkInput();
  };
  expect(check).toThrow(InvalidArgumentError);
  expect(check).toThrow(expect.objectContaining({ reason: 'detached-input' }));
});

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
