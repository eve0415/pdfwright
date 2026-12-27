import type { HeldCount } from '../error/heldCount.ts';
import type { WorkMeter } from '../error/workBudget.ts';
import type { SpanCursor } from '../object/spanCursor.ts';

import { ByteWriter } from '../bytes/byteWriter.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { refuseAfter } from '../error/workBudget.ts';

/** One filter's output, and the offset in its input after its end-of-data marker, or undefined where the input ends without one. */
export interface FilterOutput {
  readonly data: Uint8Array<ArrayBuffer>;
  readonly end: number | undefined;
}

/**
 * Decoder output that throws ResourceLimitError instead of growing past a limit: `max-decoded-bytes` past `limit`, or the meter's own error past what the meter has left.
 * The decoder's caller charges `uncharged` to the meter once the decoder returns or throws; a refusal by the meter charges the bytes written before it refuses.
 * Given `held`, the buffer is taken through it as ByteWriter takes it, and the caller calls `release` once the decoder returns or throws.
 */
export class BoundedOutput {
  private readonly writer: ByteWriter;
  private readonly limit: number;
  private cap: number;
  private readonly meter: WorkMeter | undefined;
  private readonly filter: string;
  private charged = 0;

  constructor(limit: number, filter: string, meter: WorkMeter | undefined, held?: HeldCount) {
    this.writer = new ByteWriter(held, limit);
    this.limit = limit;
    this.meter = meter;
    this.cap = meter === undefined ? limit : Math.min(limit, meter.remaining);
    this.filter = filter;
  }

  /** Bytes written so far. */
  get length(): number {
    return this.writer.length;
  }

  /** Bytes written and not yet charged to the meter. */
  get uncharged(): number {
    return this.writer.length - this.charged;
  }

  /** Charges the bytes written and not yet charged, and takes the meter's room again, for a decoder whose meter other work can charge while it runs. */
  settle(): void {
    if (this.meter === undefined) {
      return;
    }
    const produced = this.uncharged;
    this.charged = this.writer.length;
    this.meter.charge(produced);
    this.cap = Math.min(this.limit, this.charged + this.meter.remaining);
  }

  private refuse(count: number): never {
    if (this.writer.length + count > this.limit || this.meter === undefined) {
      throw new ResourceLimitError('max-decoded-bytes', `${this.filter} output exceeds its byte limit (${String(this.limit)} bytes)`);
    }
    const produced = this.uncharged;
    this.charged = this.writer.length;
    return refuseAfter(this.meter, produced);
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

  /** Keeps the part of a repeated run that fits before refusing the next byte. */
  pushRepeated(byte: number, count: number): void {
    const length = Math.min(count, this.cap - this.writer.length);
    this.writer.writeRepeated(byte, length);
    if (length < count) {
      this.refuse(1);
    }
  }

  /** Writes a complete literal run, checking its whole size before consuming any of it. */
  pushSpans(first: Uint8Array, cursor: SpanCursor, count: number): void {
    if (this.writer.length + count > this.cap) {
      this.refuse(count);
    }
    this.writer.writeBytes(first);
    let remaining = count - first.length;
    while (remaining > 0) {
      const bytes = cursor.take(remaining);
      this.writer.writeBytes(bytes);
      remaining -= bytes.length;
    }
  }

  toUint8Array(): Uint8Array<ArrayBuffer> {
    return this.writer.toUint8Array();
  }

  /** Gives back the buffer taken through `held`, once the output is dropped. */
  release(): void {
    this.writer.release();
  }
}
