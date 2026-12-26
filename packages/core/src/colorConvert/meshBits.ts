import { ParseError } from '../error/parseError.ts';

export const validateMeshBits = (bits: number): void => {
  if (!Number.isInteger(bits) || bits < 1 || bits > 32) {
    throw new ParseError('mesh field width must be from 1 to 32 bits', 0);
  }
};

// ISO 32000-1:2008, 8.7.4.5.5: a mesh vertex is read from higher-order to lower-order bit positions and padded to a whole byte.
export class MeshBitReader {
  private readonly data: Uint8Array;
  private position = 0;

  constructor(data: Uint8Array) {
    this.data = data;
  }

  get remainingBits(): number {
    return this.data.length * 8 - this.position;
  }

  read(bits: number): number {
    validateMeshBits(bits);
    if (bits > this.remainingBits) {
      throw new ParseError('truncated mesh record', Math.floor(this.position / 8));
    }
    let value = 0;
    for (let left = bits; left > 0;) {
      const unread = 8 - (this.position % 8);
      const taken = Math.min(left, unread);
      const byte = this.data[Math.floor(this.position / 8)] ?? 0;
      // A field of 32 bits does not fit the operands of the shift operators.
      value = value * (1 << taken) + ((byte >> (unread - taken)) & ((1 << taken) - 1));
      this.position += taken;
      left -= taken;
    }
    return value;
  }

  alignByte(): void {
    this.position = Math.ceil(this.position / 8) * 8;
  }
}
