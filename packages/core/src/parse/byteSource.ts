import type { WorkMeter } from '../error/workBudget.ts';
import type { StreamBytes } from '../object/streamBytes.ts';
import type { LexContext, LexWindow } from './lexer.ts';
import type { RandomAccessSource, SourcePaging } from './sourcePages.ts';

import { borrowBytes, checkByteLength, fixedBytes } from '../bytes/fixedBytes.ts';
import { isUint8Array } from '../bytes/isUint8Array.ts';
import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { SourceStreamBytes, streamBytesFromSpans, streamDescriptorBytes } from '../object/streamBytes.ts';

import { isWhitespace } from './characterClass.ts';
import { HeldWarnings } from './loadWarning.ts';
import { isOfferedSource, SourcePages } from './sourcePages.ts';
import { WindowEndError } from './windowEndError.ts';

const MIN_COPY = 4096;

/** Where a read of white space and comments ended, and whether it ended inside a comment. */
export interface BlankRun {
  readonly end: number;
  readonly comment: boolean;
}

/**
 * The bytes of a file held as one or more segments, such as the chunks of a saved PDF, which are never joined, or read on demand from a RandomAccessSource in pages of `paging.pageBytes`, which behave as the segments of the same file split at every page.
 * Parsing runs inside the segment that holds an offset; an object that crosses into the next segment is parsed again from a copied window.
 */
export class ByteSource {
  readonly length: number;
  /** The pages of a source read on demand; undefined for a file held in memory. */
  readonly pages: SourcePages | undefined;
  private readonly segments: ReadonlyArray<Uint8Array>;
  private readonly starts: Array<number>;
  private buffers: Set<ArrayBufferLike> | undefined;

  constructor(input: Uint8Array | ReadonlyArray<Uint8Array> | RandomAccessSource, paging?: SourcePaging) {
    const segments: Array<Uint8Array> = [];
    const given: unknown = input;
    this.pages = undefined;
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
    } else if (paging !== undefined && isOfferedSource(given)) {
      this.pages = new SourcePages(given, paging);
    }
    this.segments = segments;
    this.starts = [];
    let length = 0;
    for (const segment of segments) {
      this.starts.push(length);
      length += segment.length;
    }
    this.length = this.pages?.length ?? length;
  }

  /** The arrays holding a file held in memory, in order; undefined for a source read on demand. */
  inMemory(): ReadonlyArray<Uint8Array> | undefined {
    return this.pages === undefined ? this.segments : undefined;
  }

  // The number of segments: of pages, for a source read on demand.
  private get segmentCount(): number {
    return this.pages?.count ?? this.segments.length;
  }

  // Where segment `index` starts in the file.
  private start(index: number): number {
    return this.pages === undefined ? (this.starts[index] ?? 0) : index * this.pages.pageBytes;
  }

  private segmentIndex(offset: number): number {
    if (this.pages !== undefined) {
      return Math.max(0, Math.min(Math.floor(offset / this.pages.pageBytes), this.pages.count - 1));
    }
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
    if (this.pages !== undefined) {
      return index >= 0 && index < this.pages.count ? this.pages.page(index) : new Uint8Array();
    }
    const segment = this.segments[index];
    return segment === undefined ? new Uint8Array() : checkByteLength(segment);
  }

  byteAt(offset: number): number | undefined {
    if (offset < 0 || offset >= this.length) {
      return undefined;
    }
    const index = this.segmentIndex(offset);
    return this.segment(index)[offset - this.start(index)];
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
    for (let index = this.segmentIndex(begin); index < this.segmentCount; index++) {
      const start = this.start(index);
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

  /**
   * The last occurrence of a byte pattern that starts at `from` or later and before `to`, including one crossing segment boundaries; -1 when there is none, and `to` or the source's length, whichever is smaller, for an empty pattern.
   * Bytes from `to` on are read only to complete a match that starts before it.
   */
  lastIndexOf(pattern: ReadonlyArray<number>, from = 0, to: number = this.length): number {
    const [first] = pattern;
    const begin = Math.max(from, 0);
    const end = Math.min(to, this.length);
    if (first === undefined) {
      return end;
    }
    if (begin >= end) {
      return -1;
    }
    for (let index = this.segmentIndex(end - 1); index >= 0; index--) {
      const start = this.start(index);
      const segment = this.segment(index);
      if (start + segment.length <= begin) {
        break;
      }
      // CWE-407: the search reads only the bytes from `begin` to `end`, so that searching a file block by block reads each byte once.
      const low = Math.max(begin - start, 0);
      const candidates = segment.subarray(low, end - start);
      for (let at = candidates.lastIndexOf(first); at !== -1; at = at === 0 ? -1 : candidates.lastIndexOf(first, at - 1)) {
        const local = low + at;
        const inside = local + pattern.length <= segment.length;
        if (pattern.every((byte, offset) => (inside ? segment[local + offset] : this.byteAt(start + local + offset)) === byte)) {
          return start + local;
        }
      }
    }
    return -1;
  }

  /** The segment that holds `offset`, without copying. */
  window(offset: number): LexWindow {
    const index = this.segmentIndex(Math.min(Math.max(offset, 0), this.length - 1));
    const bytes = this.segment(index);
    const base = this.start(index);
    return { bytes, base, final: base + bytes.length >= this.length, sourceLength: this.length };
  }

  /** A copy of the bytes from `start` to `end` (clipped to the source), for parsing across segment boundaries. */
  copy(start: number, end: number): LexWindow {
    const from = Math.max(start, 0);
    const to = Math.min(end, this.length);
    if (this.pages !== undefined) {
      // Read past the page cache, so that a window never evicts the pages around it.
      return { bytes: this.pages.readRange(from, Math.max(from, to), false), base: from, final: to >= this.length, sourceLength: this.length, copied: true };
    }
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
    if (first > last || this.segmentCount === 0) {
      return 0;
    }
    return this.segmentIndex(last) - this.segmentIndex(first) + 1;
  }

  /** Views of the segments covering `start` to `end`, one at a time, so that a reader of a source read in pages holds only the page it reads. */
  *chunks(start: number, end: number): Generator<Uint8Array, void, undefined> {
    const to = Math.min(end, this.length);
    for (let index = this.segmentIndex(Math.max(start, 0)); start < to && index < this.segmentCount; index++) {
      const base = this.start(index);
      if (base >= to) {
        break;
      }
      const segment = this.segment(index);
      yield segment.subarray(Math.max(start - base, 0), Math.min(to - base, segment.length));
    }
  }

  /** Views of the original segments covering `start` to `end`. */
  views(start: number, end: number): Array<Uint8Array> {
    const views: Array<Uint8Array> = [];
    if (start >= end || this.segmentCount === 0) {
      return views;
    }
    for (let index = this.segmentIndex(start); index < this.segmentCount; index++) {
      const segment = this.segment(index);
      const base = this.start(index);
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
    for (let index = this.segmentIndex(Math.max(offset, 0)); index < this.segmentCount; index++) {
      const base = this.start(index);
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

  /** Whether `bytes` lies in the memory of a segment, so that holding it keeps no memory alive beyond the source's, or, for a source read on demand, was read in place of such a view. */
  holds(bytes: Uint8Array): boolean {
    if (this.pages !== undefined) {
      return this.pages.holds(bytes);
    }
    this.buffers ??= new Set(this.segments.map(segment => segment.buffer));
    return this.buffers.has(bytes.buffer);
  }

  /** The stream bytes in this range, as views of the segments that hold them; for a source read on demand, the range itself, read when a reader asks for it and charged as the views would be. */
  streamBytes(start: number, end: number, meter: WorkMeter): StreamBytes {
    if (this.pages !== undefined) {
      const from = Math.max(start, 0);
      const to = Math.min(end, this.length);
      if (from >= to) {
        return new Uint8Array();
      }
      const spanned = this.segmentsSpanned(from, to);
      if (spanned > 1) {
        meter.charge(streamDescriptorBytes(spanned));
      }
      return new SourceStreamBytes(this.pages, from, to);
    }
    const { bytes, base } = this.window(start);
    if (end <= base + bytes.length || start >= end) {
      return bytes.subarray(Math.max(0, start - base), Math.max(0, end - base));
    }
    meter.charge(streamDescriptorBytes(this.segmentsSpanned(start, end)));
    return streamBytesFromSpans(this.views(start, end), Math.min(end, this.length) - Math.max(start, 0));
  }

  /**
   * Where the next copied window of a parse at `offset` that ran out of `window` ends: `offset + size`, held to the most bytes one read of a source read in pages may ask for while that still holds more than `window`, so that a parse of no more bytes than that is never refused, and to one byte more than `meter` has left.
   * Once `window` reaches the read's limit, the larger read is asked for and refused with ResourceLimitError reason `max-read-bytes`; once it reaches one byte past what `meter` has left, `meter` refuses before any read (CWE-770).
   * The parse must charge `meter`, by the time it ends, at least each byte of the source it reads from `offset` on, so that a parse that runs out of a window holding one byte more than `meter` has left would be refused when it ends.
   */
  nextWindowEnd(offset: number, size: number, window: LexWindow, meter: WorkMeter): number {
    const room = offset + meter.remaining + 1;
    const end = window.base + window.bytes.length;
    if (room <= end) {
      meter.refuse();
    }
    const held = offset + (this.pages?.maxReadBytes ?? Number.POSITIVE_INFINITY);
    return Math.min(held > end ? Math.min(offset + size, held) : offset + size, room);
  }

  /**
   * Runs `parse` at `offset` in the segment that holds it, and again over larger copied windows while it reaches the end of a window before the end of the source.
   * The warnings of an attempt are held as HeldWarnings holds them and replayed once it returns; those of an attempt that ran out of bytes are dropped, so each is reported once.
   * Each copied window ends where nextWindowEnd says, so `parse` must charge `meter` as nextWindowEnd requires.
   */
  parseAt<T>(offset: number, context: LexContext, meter: WorkMeter, parse: (window: LexWindow, local: number, context: LexContext) => T): T {
    let window = this.window(offset);
    let size = Math.max(MIN_COPY, 2 * (window.base + window.bytes.length - offset));
    for (;;) {
      const warnings = new HeldWarnings();
      const buffered: LexContext = {
        ...context,
        warn: warning => {
          warnings.add(warning);
        },
      };
      try {
        const result = parse(window, offset - window.base, buffered);
        warnings.replay(warning => {
          context.warn(warning);
        });
        return result;
      } catch (error: unknown) {
        if (!(error instanceof WindowEndError) || window.final) {
          throw error;
        }
      }
      window = this.copy(offset, this.nextWindowEnd(offset, size, window, meter));
      size *= 2;
    }
  }
}
