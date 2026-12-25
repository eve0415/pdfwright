import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { HeldBytes } from '../operation/heldBytes.ts';

import { ByteWriter } from './byteWriter.ts';

const latin1 = (bytes: Uint8Array): string => new TextDecoder('latin1').decode(bytes);

// 2^50 bytes, a power of two the buffer doubles to from 256, past the memory any engine maps for one array (ECMA-262 16th edition (ES2025), 6.2.9.1).
const writeTooMuch = (): void => {
  new ByteWriter().writeRepeated(0x20, 2 ** 50);
};

describe('growable byte writer', () => {
  it('appends bytes and ASCII past its initial capacity', () => {
    const writer = new ByteWriter();
    writer.writeAscii('ab');
    writer.writeBytes(new Uint8Array(300).fill(0x7a));
    writer.writeAscii('xyz!');
    expect([writer.length, latin1(writer.toUint8Array())]).toStrictEqual([306, `ab${'z'.repeat(300)}xyz!`]);
  });

  it('throws ResourceLimitError allocation-failed with the bytes of the buffer it could not grow to', () => {
    expect(writeTooMuch).toThrow(ResourceLimitError);
    expect(writeTooMuch).toThrow(expect.objectContaining({ reason: 'allocation-failed', length: 2 ** 50 }));
  });

  it('reports the last byte written, and none before the first write or after draining', () => {
    const writer = new ByteWriter();
    const before = writer.last;
    writer.writeAscii('ab');
    const afterAscii = writer.last;
    writer.writeByte(0x63);
    const afterByte = writer.last;
    writer.drain();
    expect([before, afterAscii, afterByte, writer.last]).toStrictEqual([undefined, 0x62, 0x63, undefined]);
  });

  it('drains its content into an array that later writes do not reach', () => {
    const writer = new ByteWriter();
    writer.writeAscii('ab');
    const drained = writer.drain();
    const lengthAfterDrain = writer.length;
    writer.writeAscii('c');
    expect([latin1(drained), lengthAfterDrain, latin1(writer.toUint8Array())]).toStrictEqual(['ab', 0, 'c']);
  });

  it('returns a copy that writing into does not change the writer', () => {
    const writer = new ByteWriter();
    writer.writeAscii('ab');
    const copy = writer.toUint8Array();
    copy[0] = 0x7a;
    writer.writeAscii('c');
    expect(latin1(writer.toUint8Array())).toBe('abc');
  });

  it.each([
    [255, 1],
    [256, 1],
    [256, 257],
    [10, 2000],
  ])('keeps every byte when %i bytes are followed by a write of %i', (first, second) => {
    const head = Uint8Array.from({ length: first }, (_, index) => index % 251);
    const tail = Uint8Array.from({ length: second }, (_, index) => 250 - (index % 241));
    const writer = new ByteWriter();
    writer.writeBytes(head);
    writer.writeBytes(tail);
    expect(writer.toUint8Array()).toStrictEqual(Uint8Array.from([...head, ...tail]));
  });

  it('counts the old and the new buffer together while it grows, and the copy toUint8Array returns beside its buffer', () => {
    const held = new HeldBytes();
    const writer = new ByteWriter(held.account('The written bytes'));
    writer.writeRepeated(1, 300);
    const grown = [held.peakBytes, held.usedBytes];
    writer.toUint8Array();
    const copied = held.usedBytes;
    writer.release();
    expect([...grown, copied, held.usedBytes]).toStrictEqual([256 + 512, 512, 512 + 300, 300]);
  });

  it('leaves the length unchanged for an empty write', () => {
    const writer = new ByteWriter();
    writer.writeAscii('ab');
    writer.writeBytes(new Uint8Array());
    writer.writeAscii('');
    expect([writer.length, latin1(writer.toUint8Array())]).toStrictEqual([2, 'ab']);
  });
});

describe('properties', () => {
  type Step =
    | { readonly kind: 'byte'; readonly byte: number }
    | { readonly kind: 'bytes'; readonly bytes: Uint8Array }
    | { readonly kind: 'ascii'; readonly codes: ReadonlyArray<number> }
    | { readonly kind: 'drain' };

  const step: fc.Arbitrary<Step> = fc.oneof(
    fc.integer({ min: 0, max: 255 }).map(byte => ({ kind: 'byte', byte }) as const),
    fc.uint8Array({ maxLength: 600, size: 'medium' }).map(bytes => ({ kind: 'bytes', bytes }) as const),
    fc.array(fc.integer({ min: 0, max: 127 }), { maxLength: 40, size: 'medium' }).map(codes => ({ kind: 'ascii', codes }) as const),
    fc.constant({ kind: 'drain' } as const),
  );

  it('holds the same bytes as a plain array model after every step', async () => {
    await fc.assert(
      fc.property(fc.array(step, { maxLength: 40, size: 'medium' }), steps => {
        const writer = new ByteWriter();
        let model: Array<number> = [];
        const states: Array<{ readonly written: Uint8Array; readonly expected: Uint8Array }> = [];
        for (const next of steps) {
          if (next.kind === 'byte') {
            writer.writeByte(next.byte);
            model.push(next.byte);
          } else if (next.kind === 'bytes') {
            writer.writeBytes(next.bytes);
            model.push(...next.bytes);
          } else if (next.kind === 'ascii') {
            writer.writeAscii(String.fromCodePoint(...next.codes));
            model.push(...next.codes);
          } else {
            states.push({ written: writer.drain(), expected: Uint8Array.from(model) });
            model = [];
          }
          states.push({ written: writer.toUint8Array(), expected: Uint8Array.from(model) });
        }
        expect(states.map(state => state.written)).toStrictEqual(states.map(state => state.expected));
      }),
    );
  });
});
