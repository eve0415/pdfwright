import type { WorkMeter } from '../error/workBudget.ts';
import type { StreamBytes } from '../object/streamBytes.ts';
import type { LexContext, LexWindow } from './lexer.ts';
import type { LoadWarning } from './loadWarning.ts';

import { borrowBytes, checkByteLength, fixedBytes } from '../bytes/fixedBytes.ts';
import { isUint8Array } from '../bytes/isUint8Array.ts';
import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { streamBytesFromSpans, streamDescriptorBytes } from '../object/streamBytes.ts';

import { isWhitespace } from './characterClass.ts';
import { WindowEndError } from './windowEndError.ts';

const MIN_COPY = 4096;

/** Where a read of white space and comments ended, and whether it ended inside a comment. */
export interface BlankRun {
  readonly end: number;
  readonly comment: boolean;
}

/**
 * The bytes of a file held as one or more segments, such as the chunks of a saved PDF, which are never joined.
 * Parsing runs inside the segment that holds an offset; an object that crosses into the next segment is parsed again from a copied window.
 */
export class ByteSource {
  readonly segments: ReadonlyArray<Uint8Array>;
  readonly length: number;
  private readonly starts: Array<number>;
  private buffers: Set<ArrayBufferLike> | undefined;

  constructor(input: Uint8Array | ReadonlyArray<Uint8Array>) {
    const segments: Array<Uint8Array> = [];
    if (isUint8Array(input)) {
      segments.push(fixedBytes(input));
    } else if (Array.isArray(input)) {
      const supplied: ReadonlyArray<unknown> = input;
      const count = supplied.length;
      for (let index = 0; index < count; index++) {
        if (!(index in supplied)) {
          continue;
        }
        const bytes = supplied[index];
        if (!isUint8Array(bytes)) {
          throw new InvalidArgumentError('input segments must be Uint8Arrays', 'invalid-stream-data');
        }
        const segment = borrowBytes(bytes);
        if (segment.length > 0) {
          segments.push(segment);
        }
      }
    }
    this.segments = segments;
    this.starts = [];
    let length = 0;
    for (const segment of segments) {
      this.starts.push(length);
      length += segment.length;
    }
    this.length = length;
  }

  private segmentIndex(offset: number): number {
    let low = 0;
    let high = this.segments.length - 1;
    while (low < high) {
      const middle = Math.ceil((low + high) / 2);
      if ((this.starts[middle] ?? 0) <= offset) {
        low = middle;
      } else {
        high = middle - 1;
      }
    }
    return low;
  }

  private segment(index: number): Uint8Array {
    const segment = this.segments[index];
    return segment === undefined ? new Uint8Array() : checkByteLength(segment);
  }

  byteAt(offset: number): number | undefined {
    if (offset < 0 || offset >= this.length) {
      return undefined;
    }
    const index = this.segmentIndex(offset);
    return this.segment(index)[offset - (this.starts[index] ?? 0)];
  }

  /**
   * The first occurrence of a non-empty byte pattern that starts at `from` or later and before `to`, including one crossing segment boundaries; -1 when there is none.
   * Bytes from `to` on are read only to complete a match that starts before it.
   */
  indexOf(pattern: ReadonlyArray<number>, from: number, to: number = this.length): number {
    const [first] = pattern;
    const begin = Math.max(from, 0);
    const end = Math.min(to, this.length);
    if (first === undefined || begin >= end) {
      return -1;
    }
    for (let index = this.segmentIndex(begin); index < this.segments.length; index++) {
      const start = this.starts[index] ?? 0;
      if (start >= end) {
        break;
      }
      const segment = this.segment(index);
      const candidates = end - start < segment.length ? segment.subarray(0, end - start) : segment;
      for (let local = candidates.indexOf(first, Math.max(begin - start, 0)); local !== -1; local = candidates.indexOf(first, local + 1)) {
        const inside = local + pattern.length <= segment.length;
        if (pattern.every((byte, offset) => (inside ? segment[local + offset] : this.byteAt(start + local + offset)) === byte)) {
          return start + local;
        }
      }
    }
    return -1;
  }

  /** Every occurrence of a byte pattern in order, including those crossing segment boundaries. */
  indexesOf(pattern: ReadonlyArray<number>): Array<number> {
    const found: Array<number> = [];
    for (let position = this.indexOf(pattern, 0); position !== -1; position = this.indexOf(pattern, position + 1)) {
      found.push(position);
    }
    return found;
  }

  /** Last occurrence of a byte pattern, including one crossing segment boundaries. */
  lastIndexOf(pattern: ReadonlyArray<number>): number {
    if (pattern.length === 0) {
      return this.length;
    }
    let base = this.length;
    for (let index = this.segments.length - 1; index >= 0; index--) {
      const segment = this.segment(index);
      base -= segment.length;
      for (let local = segment.lastIndexOf(pattern[0] ?? 0); local >= 0; local = local === 0 ? -1 : segment.lastIndexOf(pattern[0] ?? 0, local - 1)) {
        const candidate = base + local;
        if (pattern.every((byte, offset) => this.byteAt(candidate + offset) === byte)) {
          return candidate;
        }
      }
    }
    return -1;
  }

  /** The segment that holds `offset`, without copying. */
  window(offset: number): LexWindow {
    const index = this.segmentIndex(Math.min(Math.max(offset, 0), this.length - 1));
    const bytes = this.segment(index);
    const base = this.starts[index] ?? 0;
    return { bytes, base, final: base + bytes.length >= this.length, sourceLength: this.length };
  }

  /** A copy of the bytes from `start` to `end` (clipped to the source), for parsing across segment boundaries. */
  copy(start: number, end: number): LexWindow {
    const from = Math.max(start, 0);
    const to = Math.min(end, this.length);
    const bytes = new Uint8Array(Math.max(to - from, 0));
    let offset = 0;
    for (const view of this.views(from, to)) {
      bytes.set(view, offset);
      offset += view.length;
    }
    return { bytes, base: from, final: to >= this.length, sourceLength: this.length, copied: true };
  }

  /** How many segments hold the bytes from `start` to `end`: the number of views `views` returns for them, without making them. */
  segmentsSpanned(start: number, end: number): number {
    const first = Math.max(start, 0);
    const last = Math.min(end, this.length) - 1;
    if (first > last || this.segments.length === 0) {
      return 0;
    }
    return this.segmentIndex(last) - this.segmentIndex(first) + 1;
  }

  /** Views of the original segments covering `start` to `end`. */
  views(start: number, end: number): Array<Uint8Array> {
    const views: Array<Uint8Array> = [];
    if (start >= end || this.segments.length === 0) {
      return views;
    }
    for (let index = this.segmentIndex(start); index < this.segments.length; index++) {
      const segment = this.segment(index);
      const base = this.starts[index] ?? 0;
      if (base >= end) {
        break;
      }
      const from = Math.max(start - base, 0);
      const to = Math.min(end - base, segment.length);
      views.push(from === 0 && to === segment.length ? segment : segment.subarray(from, to));
    }
    return views;
  }

  /**
   * The offset of the first byte from `offset` on and before `to` that is not white space, nor, with `comments`, part of a comment, or else `to` or the source's length, whichever is smaller; each byte is read once, across segments.
   * ISO 32000-1:2008, 7.2.3: a comment runs from % to the end of the line, and the end-of-line marker is white space.
   */
  blankEnd(offset: number, comments: boolean, to: number = this.length): number {
    return this.blankRun(offset, comments, to, false).end;
  }

  /** As `blankEnd`, starting inside a comment when `comment` is true, with whether the bytes read end inside a comment, so that a read stopped at `to` can go on from there. */
  blankRun(offset: number, comments: boolean, to: number, comment: boolean): BlankRun {
    const end = Math.min(to, this.length);
    let inside = comment;
    for (let index = this.segmentIndex(Math.max(offset, 0)); index < this.segments.length; index++) {
      const base = this.starts[index] ?? 0;
      if (base >= end) {
        break;
      }
      const segment = this.segment(index);
      const stop = Math.min(segment.length, end - base);
      for (let local = Math.max(offset - base, 0); local < stop; local++) {
        const byte = segment[local] ?? 0;
        if (inside && byte !== 0x0a && byte !== 0x0d) {
          continue;
        }
        inside = false;
        if (comments && byte === 0x25) {
          inside = true;
        } else if (!isWhitespace(byte)) {
          return { end: base + local, comment: false };
        }
      }
    }
    return { end: Math.max(offset, end), comment: inside };
  }

  /** Whether `bytes` lies in the memory of a segment, so that holding it keeps no memory alive beyond the source's. */
  holds(bytes: Uint8Array): boolean {
    this.buffers ??= new Set(this.segments.map(segment => segment.buffer));
    return this.buffers.has(bytes.buffer);
  }

  /** The stream bytes in this range, as views of the segments that hold them. */
  streamBytes(start: number, end: number, meter: WorkMeter): StreamBytes {
    const { bytes, base } = this.window(start);
    if (end <= base + bytes.length || start >= end) {
      return bytes.subarray(Math.max(0, start - base), Math.max(0, end - base));
    }
    meter.charge(streamDescriptorBytes(this.segmentsSpanned(start, end)));
    return streamBytesFromSpans(this.views(start, end), Math.min(end, this.length) - Math.max(start, 0));
  }

  /**
   * Runs `parse` at `offset` in the segment that holds it, and again over larger copied windows while it reaches the end of a window before the end of the source.
   * Warnings from an attempt that ran out of bytes are dropped, so each is reported once.
   */
  parseAt<T>(offset: number, context: LexContext, parse: (window: LexWindow, local: number, context: LexContext) => T): T {
    let window = this.window(offset);
    let size = Math.max(MIN_COPY, 2 * (window.base + window.bytes.length - offset));
    for (;;) {
      const warnings: Array<LoadWarning> = [];
      const buffered: LexContext = {
        names: context.names,
        maxNames: context.maxNames,
        maxTokenBytes: context.maxTokenBytes,
        warn: warning => {
          warnings.push(warning);
        },
        ...(context.irregularToken === undefined ? undefined : { irregularToken: context.irregularToken }),
      };
      try {
        const result = parse(window, offset - window.base, buffered);
        for (const warning of warnings) {
          context.warn(warning);
        }
        return result;
      } catch (error: unknown) {
        if (!(error instanceof WindowEndError) || window.final) {
          throw error;
        }
      }
      window = this.copy(offset, offset + size);
      size *= 2;
    }
  }
}
