import { ByteWriter } from '../bytes/byteWriter.ts';
import { ParseError } from '../error/parseError.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';

import { validateMeshBits } from './meshBits.ts';

/** The refusal of a mesh whose conversion would hold more than `maxBytes`. */
export const meshCeilingExceeded = (maxBytes: number): ResourceLimitError =>
  new ResourceLimitError('mesh-working-bytes', `converted mesh exceeds the in-memory ceiling (${String(maxBytes)} bytes)`);

/** Packs mesh fields into bytes, refusing the first byte past `maxBytes` as it is written. */
export class MeshBitWriter {
  private readonly bytes = new ByteWriter();
  private readonly maxBytes: number;
  /** The bits of the byte begun, `used` of them, from its high-order bit down. */
  private begun = 0;
  private used = 0;

  constructor(maxBytes: number = Number.POSITIVE_INFINITY) {
    this.maxBytes = maxBytes;
  }

  write(bits: number, value: number): void {
    validateMeshBits(bits);
    if (!Number.isSafeInteger(value) || value < 0 || value >= 2 ** bits) {
      throw new ParseError('mesh field value exceeds its bit width', 0);
    }
    for (let left = bits; left > 0;) {
      const taken = Math.min(left, 8 - this.used);
      left -= taken;
      // A field of 32 bits does not fit the operands of the shift operators.
      const part = Math.floor(value / 2 ** left) % (1 << taken);
      this.begun |= part << (8 - this.used - taken);
      this.used += taken;
      if (this.used === 8) {
        this.alignByte();
      }
    }
  }

  alignByte(): void {
    if (this.used > 0) {
      if (this.bytes.length >= this.maxBytes) {
        throw meshCeilingExceeded(this.maxBytes);
      }
      this.bytes.writeByte(this.begun);
      this.begun = 0;
      this.used = 0;
    }
  }

  /** The bytes written, the last one padded with zero bits. */
  finish(): Uint8Array {
    this.alignByte();
    return this.bytes.toUint8Array();
  }
}
