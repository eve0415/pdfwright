import { InvalidArgumentError } from '@pdfwright/core';
import { allocateBytes } from '@pdfwright/core/codec';

export interface BackwardBitWriter {
  write: (value: number, bits: number) => void;
  finish: () => Uint8Array;
}

/** Appends little-endian bit groups in the reverse order a Zstandard decoder reads them. */
export const createBackwardBitWriter = (): BackwardBitWriter => {
  let bytes = new Uint8Array(256);
  let length = 0;
  // Bits not yet written to a whole byte, least significant first; fewer than eight between calls.
  let pending = 0;
  let pendingBits = 0;
  const push = (byte: number): void => {
    if (length === bytes.length) {
      const grown = allocateBytes(bytes.length * 2, 'a Zstandard bitstream');
      grown.set(bytes);
      bytes = grown;
    }
    bytes[length++] = byte;
  };
  return {
    write: (value, bits) => {
      if (!Number.isInteger(bits) || bits < 0 || bits > 24 || !Number.isInteger(value) || value < 0 || value >= 2 ** bits) {
        throw new InvalidArgumentError('invalid Zstandard bit group');
      }
      // value < 2 ** 24 and pendingBits < 8, so the shifted value stays below 2 ** 31.
      pending |= value << pendingBits;
      pendingBits += bits;
      while (pendingBits >= 8) {
        push(pending & 255);
        pending >>>= 8;
        pendingBits -= 8;
      }
    },
    finish: () => {
      // RFC 8878, 3.1.1.3.2.1.2: one final 1 bit marks the stream end; high padding bits are zero.
      const output = allocateBytes(length + 1, 'a Zstandard bitstream');
      output.set(bytes.subarray(0, length));
      output[length] = pending | (1 << pendingBits);
      return output;
    },
  };
};
