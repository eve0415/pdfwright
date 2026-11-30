import type { WorkBudget } from '../error/workBudget.ts';

import { ByteWriter } from '../bytes/byteWriter.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';

/**
 * Decoder output that throws ResourceLimitError instead of growing past a limit: `max-decoded-bytes` past `limit`, or the meter's own error past what the meter has left.
 * The meter is not charged here; the decoder's caller charges `length` once the decoder returns or throws.
 */
export class BoundedOutput {
  private readonly writer = new ByteWriter();
  private readonly limit: number;
  private readonly cap: number;
  private readonly meter: WorkBudget | undefined;
  private readonly filter: string;

  constructor(limit: number, filter: string, meter: WorkBudget | undefined) {
    this.limit = limit;
    this.meter = meter;
    this.cap = meter === undefined ? limit : Math.min(limit, meter.remaining);
    this.filter = filter;
  }

  /** Bytes written so far. */
  get length(): number {
    return this.writer.length;
  }

  private refuse(count: number): never {
    if (this.writer.length + count > this.limit || this.meter === undefined) {
      throw new ResourceLimitError('max-decoded-bytes', `${this.filter} output exceeds maxDecodedBytes (${String(this.limit)} bytes)`);
    }
    return this.meter.refuse();
  }

  push(byte: number): void {
    if (this.writer.length + 1 > this.cap) {
      this.refuse(1);
    }
    this.writer.writeByte(byte);
  }

  pushBytes(bytes: Uint8Array): void {
    if (this.writer.length + bytes.length > this.cap) {
      this.refuse(bytes.length);
    }
    this.writer.writeBytes(bytes);
  }

  toUint8Array(): Uint8Array {
    return this.writer.toUint8Array();
  }
}
