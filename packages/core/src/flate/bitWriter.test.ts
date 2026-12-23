import { expect, it } from 'vitest';

import { BitWriter } from './bitWriter.ts';

it('packs 25 bits after seven pending bits across a buffer growth', () => {
  const writer = new BitWriter();
  const prefix = new Uint8Array(255).fill(0x53);
  writer.writeBytes(prefix);
  writer.writeBits(0x35, 7);
  writer.writeBits(0x01_23_45_67, 25);
  writer.writeBits(5, 3);
  expect(writer.finish()).toStrictEqual(Uint8Array.of(...prefix, 0xb5, 0xb3, 0xa2, 0x91, 5));
});
