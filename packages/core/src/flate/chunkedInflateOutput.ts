import type { WorkBudget } from '../error/workBudget.ts';

import { ParseError } from '../error/parseError.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';

export class ChunkedInflateOutput {
  private readonly window = new Uint8Array(32_768);
  private chunk = new Uint8Array(65_536);
  private used = 0;
  private total = 0;
  private readonly ready: Array<Uint8Array> = [];
  private readonly limit: number;
  private readonly meter: WorkBudget | undefined;

  /** With a meter, each chunk is charged to it as it fills, and the last when the output finishes. */
  constructor(limit: number, meter: WorkBudget | undefined) {
    this.limit = limit;
    this.meter = meter;
  }

  push(byte: number): void {
    if (this.total >= this.limit) {
      throw new ResourceLimitError('max-output-bytes', `inflated data exceeds maxOutputBytes (${String(this.limit)} bytes)`);
    }
    this.window[this.total & 32_767] = byte;
    this.total++;
    this.chunk[this.used++] = byte;
    if (this.used === this.chunk.length) {
      this.meter?.charge(this.used);
      this.ready.push(this.chunk);
      this.chunk = new Uint8Array(65_536);
      this.used = 0;
    }
  }

  copy(distance: number, length: number, offset: number): void {
    if (distance < 1 || distance > this.total || distance > 32_768) {
      throw new ParseError('invalid backward distance', offset);
    }
    for (let index = 0; index < length; index++) {
      this.push(this.window[(this.total - distance) & 32_767] ?? 0);
    }
  }

  take(): Uint8Array | undefined {
    return this.ready.shift();
  }

  finish(): Uint8Array {
    this.meter?.charge(this.used);
    return this.chunk.slice(0, this.used);
  }
}
