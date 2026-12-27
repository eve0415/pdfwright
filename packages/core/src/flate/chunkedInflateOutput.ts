import type { WorkMeter } from '../error/workBudget.ts';

import { ParseError } from '../error/parseError.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';

const HISTORY = 32_768;
const CHUNK = 65_536;
// RFC 1951, 3.2.5: the longest match is 258 bytes, so a copy that starts inside the chunk ends at most this far past it.
const LONGEST_MATCH = 258;
// Matches up to this long are copied byte by byte, which costs less than a copyWithin call for the short matches image data is mostly made of.
const SHORT_MATCH = 32;

// RFC 1951, 3.2.3: the caller has checked the distance and reserved room for the entire copy.
export const copyMatch = (buffer: Uint8Array, target: number, distance: number, count: number): void => {
  const source = target - distance;
  if (count <= SHORT_MATCH) {
    for (let index = 0; index < count; index++) {
      buffer[target + index] = buffer[source + index] ?? 0;
    }
  } else if (distance >= count) {
    buffer.copyWithin(target, source, source + count);
  } else if (distance === 1) {
    buffer.fill(buffer[source] ?? 0, target, target + count);
  } else {
    // RFC 1951, 3.2.3: a copy that overlaps the bytes it writes repeats the last `distance` bytes, so each step copies the run already written, doubling it.
    for (let copied = 0; copied < count;) {
      const step = Math.min(distance + copied, count - copied);
      buffer.copyWithin(target + copied, source, source + step);
      copied += step;
    }
  }
};

/** The deflate blocks inflated between two runs of a meter's stop checks, which see work the meter is charged for only once the inflate ends, or was charged for before it started. */
export const STOP_POLL_BLOCKS = 256;

// One buffer holds the last 32 KiB of output before the chunk (RFC 1951, 3.2: a distance reaches back at most 32,768 bytes), the 64 KiB chunk being filled and room for one match past it.
export class ChunkedInflateOutput {
  readonly buffer: Uint8Array<ArrayBuffer> = new Uint8Array(HISTORY + CHUNK + LONGEST_MATCH);
  private used = 0;
  private total = 0;
  private readonly ready: Array<Uint8Array<ArrayBuffer>> = [];
  private readonly limit: number;
  private readonly stops: Pick<WorkMeter, 'poll'> | undefined;
  private blocks = 0;

  constructor(limit: number, stops?: Pick<WorkMeter, 'poll'>) {
    this.limit = limit;
    this.stops = stops;
  }

  get length(): number {
    return this.total;
  }

  get target(): number {
    return HISTORY + this.used;
  }

  // Leave the byte that flushes the chunk to push or copy.
  get writable(): number {
    return Math.min(CHUNK - 1 - this.used, this.limit - this.total);
  }

  advance(count: number): void {
    this.used += count;
    this.total += count;
  }

  /** Counts one deflate block inflated, running the stop checks of `stops` after every STOP_POLL_BLOCKS of them. */
  endBlock(): void {
    if (++this.blocks % STOP_POLL_BLOCKS === 0) {
      this.stops?.poll();
    }
  }

  private limitError(): ResourceLimitError {
    return new ResourceLimitError('max-output-bytes', `inflated data exceeds maxOutputBytes (${String(this.limit)} bytes)`);
  }

  // Hands out the full chunk as an array of its own, and keeps its last 32 KiB, followed by any bytes past it, as the history of the next.
  private flush(): void {
    this.ready.push(this.buffer.slice(HISTORY, HISTORY + CHUNK));
    this.buffer.copyWithin(0, CHUNK, HISTORY + this.used);
    this.used -= CHUNK;
  }

  push(byte: number): void {
    if (this.total >= this.limit) {
      throw this.limitError();
    }
    this.buffer[HISTORY + this.used] = byte;
    this.used++;
    this.total++;
    if (this.used === CHUNK) {
      this.flush();
    }
  }

  append(data: Uint8Array): void {
    let offset = 0;
    while (offset < data.length) {
      if (this.total >= this.limit) {
        throw this.limitError();
      }
      const length = Math.min(data.length - offset, CHUNK - this.used, this.limit - this.total);
      this.buffer.set(data.subarray(offset, offset + length), HISTORY + this.used);
      this.used += length;
      this.total += length;
      offset += length;
      if (this.used === CHUNK) {
        this.flush();
      }
    }
  }

  /** Copies `length` bytes from `distance` back, writing those up to the limit and handing out a chunk they fill before it throws `max-output-bytes`, as pushing them one at a time would. */
  copy(distance: number, length: number, offset: number): void {
    if (distance < 1 || distance > this.total || distance > HISTORY) {
      throw new ParseError('invalid backward distance', offset, 'stream-data');
    }
    const count = Math.min(length, this.limit - this.total);
    copyMatch(this.buffer, HISTORY + this.used, distance, count);
    this.used += count;
    this.total += count;
    if (this.used >= CHUNK) {
      this.flush();
    }
    if (count < length) {
      throw this.limitError();
    }
  }

  take(): Uint8Array<ArrayBuffer> | undefined {
    return this.ready.length === 0 ? undefined : this.ready.shift();
  }

  finish(): Uint8Array<ArrayBuffer> {
    return this.buffer.slice(HISTORY, HISTORY + this.used);
  }

  /** The full chunks not yet taken and then the chunk not yet full, if it holds any byte: what was inflated before damage. */
  *unyielded(): Generator<Uint8Array<ArrayBuffer>> {
    for (let chunk = this.take(); chunk !== undefined; chunk = this.take()) {
      yield chunk;
    }
    const rest = this.finish();
    if (rest.length > 0) {
      yield rest;
    }
  }
}
