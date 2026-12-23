import * as fc from 'fast-check';
import { describe, expect, it, vi } from 'vitest';

import { InvalidArgumentError } from '../error/invalidArgumentError.ts';

import { readColorantName } from './colorantName.ts';

describe('readColorantName', () => {
  it.each([
    ['an ASCII name', [0x43, 0x75, 0x74], { text: 'Cut', encoding: 'utf8' }],
    ['no bytes', [], { text: '', encoding: 'utf8' }],
    // Valid in both encodings, where Shift_JIS reads ﾃｩ: UTF-8 is read first.
    ['UTF-8 that is also Shift_JIS', [0xc3, 0xa9], { text: 'é', encoding: 'utf8' }],
    ['a byte order mark, kept as part of the name', [0xef, 0xbb, 0xbf, 0x41], { text: '﻿A', encoding: 'utf8' }],
    // Valid UTF-8, so the control is read as UTF-8 and never as Shift_JIS.
    ['a control that is valid UTF-8', [0x1a], { text: '\u001A', encoding: 'utf8' }],
    ['a two-byte Shift_JIS character', [0x82, 0x60], { text: 'Ａ', encoding: 'shift_jis' }],
    ['a trail byte 80', [0x81, 0x80], { text: '÷', encoding: 'shift_jis' }],
    ['a Shift_JIS character then a space, the first byte past the controls', [0x82, 0x60, 0x20], { text: 'Ａ ', encoding: 'shift_jis' }],
    ['an NEC special character of Windows-31J', [0x87, 0x40], { text: '①', encoding: 'shift_jis' }],
    // WinAnsi bytes for Réflex: a reading, not a detection.
    ['single-byte Latin text', [0x52, 0xe9, 0x66, 0x6c, 0x65, 0x78], { text: 'R馭lex', encoding: 'shift_jis' }],
  ])('reads %s', (_name, bytes, expected) => {
    expect(readColorantName(Uint8Array.from(bytes))).toStrictEqual(expected);
  });

  it.each([
    // Node's ICU table reads 1A and 7F as other controls where the WHATWG decoder reads each as itself.
    ['a Shift_JIS character then 1A', [0x82, 0x60, 0x1a]],
    ['a Shift_JIS character then 7F', [0x82, 0x60, 0x7f]],
    // Every runtime reads 1F as itself, but a control is refused whether or not runtimes agree on it.
    ['a Shift_JIS character then 1F, the last control', [0x82, 0x60, 0x1f]],
    ['a lead byte with a trail byte outside the trail range', [0x82, 0x20]],
    ['a lone lead byte', [0x82]],
    ['a character then a lone lead byte', [0x82, 0x60, 0x82]],
    // Shift_JIS reads a lone 80 as U+0080, which Node's ICU table refuses.
    ['a lone 80', [0x80]],
    // A user-defined character, read as private use, which workerd refuses in the F9 row.
    ['a user-defined character', [0xf0, 0x40]],
  ])('gives no reading of %s', (_name, bytes) => {
    expect(readColorantName(Uint8Array.from(bytes))).toBeUndefined();
  });

  it.each([
    ['an array of numbers', [0x43]],
    ['a Uint8ClampedArray', Uint8ClampedArray.of(0x43)],
    ['an ArrayBuffer', new ArrayBuffer(1)],
    ['undefined', undefined],
  ])('refuses %s', (_name, bytes: unknown) => {
    // @ts-expect-error A caller without type checking can pass any value.
    const read = () => readColorantName(bytes);
    expect(read).toThrow(InvalidArgumentError);
    expect(read).toThrow(expect.objectContaining({ reason: 'invalid-stream-data', argument: 'bytes' }));
  });

  it('reads only UTF-8 in a runtime without a Shift_JIS decoder', () => {
    const NativeTextDecoder = TextDecoder;
    // A Node built without full ICU throws RangeError when the decoder is constructed.
    vi.stubGlobal(
      'TextDecoder',
      class extends NativeTextDecoder {
        constructor(label?: string, options?: TextDecoderOptions) {
          if (label === 'shift_jis') {
            throw new RangeError('The "shift_jis" encoding is not supported');
          }
          super(label, options);
        }
      },
    );
    expect([readColorantName(Uint8Array.of(0x82, 0x60)), readColorantName(Uint8Array.of(0x43, 0x75, 0x74))]).toStrictEqual([
      undefined,
      { text: 'Cut', encoding: 'utf8' },
    ]);
  });
});

describe('properties', () => {
  it('reads every UTF-8 encoding back as the text it encodes', async () => {
    await fc.assert(
      fc.property(fc.string({ unit: 'binary' }), text => {
        expect(readColorantName(new TextEncoder().encode(text))).toStrictEqual({ text, encoding: 'utf8' });
      }),
    );
  });

  // Byte runs that Shift_JIS reads one at a time, each with its text, or with undefined where a runtime's decoder may read it otherwise.
  const ascii = fc.integer({ min: 0x20, max: 0x7e }).map(byte => ({ bytes: [byte], text: String.fromCharCode(byte) }));
  // WHATWG Encoding, Shift_JIS decoder: a byte from A1 to DF is U+FF61 to U+FF9F.
  const katakana = fc.integer({ min: 0xa1, max: 0xdf }).map(byte => ({ bytes: [byte], text: String.fromCharCode(0xff_61 - 0xa1 + byte) }));
  const pairs = fc.constantFrom(
    { bytes: [0x82, 0x60], text: 'Ａ' },
    { bytes: [0x93, 0xc1], text: '特' },
    { bytes: [0x87, 0x40], text: '①' },
    { bytes: [0xfa, 0x40], text: 'ⅰ' },
    { bytes: [0x81, 0x80], text: '÷' },
  );
  const unshared = fc.constantFrom<{ bytes: Array<number>; text: undefined }>(
    { bytes: [0x1a], text: undefined },
    { bytes: [0x1c], text: undefined },
    { bytes: [0x1f], text: undefined },
    { bytes: [0x7f], text: undefined },
    { bytes: [0x80], text: undefined },
    { bytes: [0xf0, 0x40], text: undefined },
    { bytes: [0xf9, 0x40], text: undefined },
  );
  const runs = fc.array(fc.oneof(ascii, katakana, pairs, unshared), { maxLength: 8 });

  it('reads bytes that are not UTF-8 as Shift_JIS, without the code points runtimes read differently', async () => {
    await fc.assert(
      fc.property(runs, ascii, katakana, ascii, runs, (before, left, kana, right, after) => {
        // An ASCII byte then a byte from A1 to DF is never UTF-8, so every input reaches the Shift_JIS reading.
        const all = [...before, left, kana, right, ...after];
        const texts = all.map(run => run.text);
        const expected = texts.every(text => text !== undefined) ? { text: texts.join(''), encoding: 'shift_jis' } : undefined;
        expect(readColorantName(Uint8Array.from(all.flatMap(run => run.bytes)))).toStrictEqual(expected);
      }),
    );
  });
});
