import type { WorkBudget, WorkMeter } from '../error/workBudget.ts';
import type { LocatedSpan } from '../object/spanView.ts';
import type { StreamBytes } from '../object/streamBytes.ts';
import type { LexContext, LexWindow } from './lexer.ts';
import type { RandomAccessSource, SourcePaging } from './sourcePages.ts';

import { borrowBytes, checkByteLength, fixedBytes } from '../bytes/fixedBytes.ts';
import { isUint8Array } from '../bytes/isUint8Array.ts';
import { allocateBytes } from '../error/allocation.ts';
import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { SpanView } from '../object/spanView.ts';
import { SourceStreamBytes, streamBytesFromSpans, streamDescriptorBytes } from '../object/streamBytes.ts';

import { isWhitespace } from './characterClass.ts';
import { HeldWarnings } from './loadWarning.ts';
import { isOfferedSource, SourcePages } from './sourcePages.ts';
import { StagedBudget } from './stagedBudget.ts';
import { WindowEndError } from './windowEndError.ts';

const EMPTY = new Uint8Array();

// A span of the source with the index of the segment it lies in.
interface KeptSpan extends LocatedSpan {
  readonly index: number;
}

// Runs `run` with the warnings it reports held as HeldWarnings holds them, and replays them once it returns, so that those of a run that throws are dropped, with LexContext.poll asking `meter` for its stop checks, and with LexContext.checkPending throwing `meter`'s error once the work pending passes what `meter` has left.
const heldWarnings = <T>(context: LexContext, meter: WorkBudget, run: (context: LexContext) => T): T => {
  const warnings = new HeldWarnings();
  const result = run({
    ...context,
    warn: warning => {
      warnings.add(warning);
    },
    poll: pending => {
      meter.pollWhenDue(pending);
    },
    checkPending: pending => {
      if (pending > meter.remaining) {
        throw meter.error();
      }
    },
  });
  warnings.replay(warning => {
    context.warn(warning);
  });
  return result;
};

/** Where a read of white space and comments ended, and whether it ended inside a comment. */
export interface BlankRun {
  readonly end: number;
  readonly comment: boolean;
}

/**
 * The bytes of a file held as one or more segments, such as the chunks of a saved PDF, which are never joined, or read on demand from a RandomAccessSource in pages of `paging.pageBytes`, which behave as the segments of the same file split at every page.
 * Parsing runs inside the segment that holds an offset; an object that crosses into the next segment is parsed again, once, over a view of the segments from its offset, which reads each page of a source read on demand as the lexer reaches it.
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

  /** A new array holding the bytes from `start` to `end`, clipped to the source; for a source read on demand, read past the page cache in reads of a page from `start` on, the last shorter, so that no read is longer than a page and a range no longer than one is read in one. */
  slice(start: number, end: number = this.length): Uint8Array {
    const from = Math.max(start, 0);
    const to = Math.max(from, Math.min(end, this.length));
    const { pages } = this;
    const bytes = allocateBytes(to - from, 'the copy of a range of the file');
    if (pages !== undefined) {
      for (let offset = from; offset < to; offset += pages.pageBytes) {
        bytes.set(pages.readRange(offset, Math.min(to, offset + pages.pageBytes), false), offset - from);
      }
      return bytes;
    }
    let offset = 0;
    for (const view of this.views(from, to)) {
      bytes.set(view, offset);
      offset += view.length;
    }
    return bytes;
  }

  /**
   * A window for a parse at `offset` that lexes the bytes before `end` through a SpanView of the segments that hold them, each clipped to that range, and is final only when `end` is the end of the source.
   * A source read on demand gives a page the cache keeps as it is, without reading it or changing which page the cache drops next, and reads any other page past the cache when the lexer first reaches it, keeping the two read last, so that a parse holds no more than those two beside the cache and reads no page past the one where it stops.
   * Once such a read returns, the lexer is stopped with WindowEndError, and `exhausted` is set, when the bytes from `offset` to the page it read are more than `meter` has left, since the read may have run other work charged to the same budget and the parse charges each of those bytes once it ends (CWE-770).
   */
  private spanWindow(offset: number, end: number, meter: WorkMeter): { readonly window: LexWindow; readonly exhausted: () => boolean } {
    const { pages } = this;
    let exhausted = false;
    let last: KeptSpan | undefined;
    let before: KeptSpan | undefined;
    const span = (index: number): KeptSpan => {
      const base = this.start(index);
      let bytes: Uint8Array;
      if (pages === undefined) {
        bytes = this.segment(index);
      } else {
        const kept = pages.kept(index);
        bytes = kept ?? pages.readRange(base, Math.min(base + pages.pageBytes, this.length), true);
        if (kept === undefined && base - offset > meter.remaining) {
          exhausted = true;
          throw new WindowEndError();
        }
      }
      const from = Math.max(offset - base, 0);
      return { index, bytes: bytes.subarray(from, Math.min(end - base, bytes.length)), start: base + from - offset };
    };
    const spans = new SpanView({
      byteLength: end - offset,
      locateSpan: position => {
        const index = this.segmentIndex(offset + position);
        if (last?.index !== index) {
          [last, before] = [before?.index === index ? before : span(index), last];
        }
        return last;
      },
    });
    return { window: { bytes: EMPTY, spans, base: offset, final: end >= this.length, sourceLength: this.length }, exhausted: () => exhausted };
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
   * Runs `parse` at `offset` in the segment that holds it, and, when it reaches the end of that segment before the end of the source, once more over the bytes from `offset` through a SpanView of the segments that hold them (ISO 32000-1:2008, 7.2: tokens end at white space and delimiters, not at the end of a segment or page).
   * The first attempt is charged to a StagedBudget that charges `meter` only once it is kept, so a parse that crosses a segment is charged what its one parse over the view charges, each byte once.
   * The view ends one byte past what `meter` has left, so that a parse that reaches its end, having read more bytes than `meter` can charge, is refused with `meter`'s error rather than read on, as is one whose read of a page past the cache leaves `meter` less than the bytes before that page (CWE-770); `parse` must therefore charge `meter`, by the time it ends, at least each byte of the source it reads from `offset` on.
   * The warnings of an attempt are held as HeldWarnings holds them and replayed once it returns; those of an attempt that throws are dropped, so each is reported once.
   * The context `parse` gets asks the attempt's budget for its stop checks with LexContext.poll, so that a lexer built on it is asked as it skips a long run of white space and comments or reads a long string, before `parse` charges it, and refuses a long string with LexContext.checkPending once the lexer's work passes what that budget has left, before the string is allocated, which a source held in memory, whose window is final, otherwise reaches only when `parse` charges it.
   */
  parseAt<T>(
    offset: number,
    context: LexContext,
    meter: WorkBudget,
    parse: (window: LexWindow, local: number, context: LexContext, meter: WorkBudget) => T,
  ): T {
    const window = this.window(offset);
    const local = offset - window.base;
    if (window.final) {
      return heldWarnings(context, meter, held => parse(window, local, held, meter));
    }
    const staged = new StagedBudget(meter);
    try {
      const result = heldWarnings(context, staged, held => parse(window, local, held, staged));
      staged.commit();
      return result;
    } catch (error: unknown) {
      if (!(error instanceof WindowEndError)) {
        staged.commit();
        throw error;
      }
    }
    const end = Math.min(this.length, offset + meter.remaining + 1);
    // The attempt read to the end of its segment, so a parse over a view that ends no later would run out of it too.
    if (end <= window.base + window.bytes.length) {
      meter.refuse();
    }
    const { window: view, exhausted } = this.spanWindow(offset, end, meter);
    try {
      return heldWarnings(context, meter, held => parse(view, 0, held, meter));
    } catch (error: unknown) {
      if (error instanceof WindowEndError && (!view.final || exhausted())) {
        meter.refuse();
      }
      throw error;
    }
  }
}
