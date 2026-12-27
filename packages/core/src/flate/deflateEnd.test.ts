import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { byteView } from '../object/spanView.ts';
import { latin1Bytes } from '../testing/pdfBuilder.ts';
import { atCuts, cutPositions } from '../testing/streamCuts.ts';

import { deflateZlib } from './deflate.ts';
import { deflateDataEnd } from './deflateEnd.ts';
import { inflateZlib } from './inflate.ts';
import { dynamicBlock, lengths, zlib } from './testing/dynamicBlockFixture.ts';
import { concat, seededInput } from './testing/testData.ts';

// A stream's bytes between two that belong to other data, and where the stream starts.
const surrounded = (stream: Uint8Array): Uint8Array => concat([latin1Bytes('ID '), stream, latin1Bytes(' EI Q')]);
const endOf = (stream: Uint8Array): number | undefined => deflateDataEnd(surrounded(stream), 3).end;

describe('deflateDataEnd', () => {
  it('ends the data after a stored block, a block of fixed codes and one of dynamic codes, before the trailer', () => {
    const text = new TextEncoder().encode('abcabcabc'.repeat(200));
    const stored = deflateZlib(latin1Bytes('A EI B'), { level: 0 });
    const fixed = deflateZlib(latin1Bytes('abcabcabc'), { level: 9 });
    const dynamic = deflateZlib(text, { level: 9 });
    expect([stored, fixed, dynamic].map(stream => endOf(stream))).toStrictEqual([stored, fixed, dynamic].map(stream => 3 + stream.length - 4));
  });

  // RFC 1951, 3.2.7: literals A and 256, and the length code 257, with the distance code 1, of 2 bytes, or none at all.
  // Codes near the end of the bytes are read one at a time and those before them together, so each block is read as it is and before 200 literals of one bit.
  it.each([
    ['a distance that reaches the first byte', [65, 65, [257, 1]] as const, { 1: 1 }, true],
    ['a distance before the first byte', [65, [257, 1]] as const, { 1: 1 }, false],
    ['a length in a block with no distance codes', [65, 65, 257] as const, {}, false],
  ])('ends data with %s only where it inflates', (_, symbols, distance, whole) => {
    for (const literals of [0, 200]) {
      const block = dynamicBlock(lengths(258, { 65: 1, 256: 2, 257: 2 }), lengths(2, distance), [
        ...symbols,
        ...Array.from({ length: literals }, () => 65),
        256,
      ]);
      const stream = zlib(block, latin1Bytes('A'.repeat(5 + literals)));
      let inflated = true;
      try {
        inflateZlib(stream);
      } catch {
        inflated = false;
      }
      expect([inflated, endOf(stream)]).toStrictEqual([whole, whole ? 3 + stream.length - 4 : undefined]);
    }
  });

  it.each([
    ['a header that is not one of zlib', '\u0078\u0002\u0003\u0000'],
    ['a preset dictionary', '\u0078\u0020\u0000\u0000\u0000\u0000\u0003\u0000'],
    ['the reserved block type', '\u0078\u0001\u0007'],
    ['a stored block that runs past the bytes', '\u0078\u0001\u0001\u0040\u0000\u00BF\u00FFabc'],
    ['no bytes', ''],
  ])('finds no end for data with %s', (_, text) => {
    expect(endOf(latin1Bytes(text))).toBeUndefined();
  });

  it('reads no further than the data and tells how far it read damaged data', () => {
    const stream = deflateZlib(latin1Bytes('A EI B'), { level: 0 });
    const cut = surrounded(stream.subarray(0, 9));
    expect([deflateDataEnd(surrounded(stream), 3).reached, deflateDataEnd(cut, 3).reached <= cut.length]).toStrictEqual([3 + stream.length - 4, true]);
  });

  describe('properties', () => {
    it('ends generated data at every level before its trailer, whole or cut into spans', async () => {
      await fc.assert(
        fc.property(seededInput(3000, 15), fc.constantFrom(0, 1, 6, 9), cutPositions, (data, level, cuts) => {
          const stream = deflateZlib(data, { level });
          const end = 3 + stream.length - 4;
          const bytes = surrounded(stream);
          expect([deflateDataEnd(bytes, 3).end, deflateDataEnd(byteView(atCuts(bytes, cuts)), 3).end]).toStrictEqual([end, end]);
        }),
      );
    });

    it('finds an end for damaged data only where it inflates', async () => {
      await fc.assert(
        fc.property(seededInput(200, 7), fc.nat(), fc.integer({ min: 1, max: 255 }), (data, at, flip) => {
          const stream = deflateZlib(data, { level: 6 });
          const damaged = stream.slice();
          damaged[at % stream.length] = (damaged[at % stream.length] ?? 0) ^ flip;
          let inflates = true;
          try {
            inflateZlib(damaged);
          } catch {
            inflates = false;
          }
          expect(deflateDataEnd(damaged, 0).end !== undefined).toBe(inflates);
        }),
      );
    });
  });
});
