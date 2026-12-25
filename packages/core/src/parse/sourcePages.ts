import type { ElasticCount } from '../error/heldCount.ts';
import type { RangeReader } from '../object/streamBytes.ts';
import type { CallbackResult } from '../operation/deferredResult.ts';

import { checkAllocationLength } from '../error/allocation.ts';
import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { shownValue } from '../error/shownValue.ts';
import { absorbRejection } from '../operation/deferredResult.ts';

/** A file a document reads on demand: `read` fills all of `target` with the file's bytes from `offset`, synchronously, and returns the number of bytes it wrote, which must be `target.length`. */
export interface RandomAccessSource {
  /** The file's length in bytes, read once when the document is loaded. */
  readonly byteLength: number;
  /** Fills all of `target` with the file's bytes from `offset`, synchronously, and returns the number of bytes written, which must equal `target.length`. Before each call, the document asks its `shouldStop` and that of any budget the call runs in, before `target` is allocated, so a stop leaves without calling it. */
  read(offset: number, target: Uint8Array): number;
  /** The most bytes one read may ask for, read once when the document is loaded: a safe integer of at least `sourcePageBytes`. A longer read is refused with ResourceLimitError reason `max-read-bytes` before its array is allocated; a parse, and a read of the original syntax of an object or trailer, reads a page at a time, so this never bounds either. Absent, reads of any length are made. */
  readonly maxReadBytes?: number;
}

/** How a source read on demand is held: pages of `pageBytes`, at most `cacheBytes` of them kept between reads, each read's length given to `chargeRead`, when present, before its array is allocated. */
export interface SourcePaging {
  readonly pageBytes: number;
  readonly cacheBytes: number;
  readonly chargeRead?: (length: number) => void;
}

/** Whether a load input is offered as a RandomAccessSource: an object with a `read` property, which the load then checks. */
export const isOfferedSource = (input: unknown): boolean => typeof input === 'object' && input !== null && 'read' in input;

// The callback is declared to return a number, which an async function does not, so the read checks whatever it returns.
const isReader = (value: unknown): value is (offset: number, target: Uint8Array) => CallbackResult => typeof value === 'function';

/**
 * The reads of a RandomAccessSource made past its page cache, which hold only the source's read, the page length, its maxReadBytes, whether a read is running and the charge, so that what holds it keeps neither the cache nor the document alive.
 * Every array it reads is new, never reused, so a view of one stays valid however long a reader holds it.
 */
export class SourceReader {
  readonly pageBytes: number;
  /** The most bytes one read may ask for: the source's maxReadBytes, or infinity. */
  readonly maxReadBytes: number;
  private readonly owner: object;
  private readonly reader: (offset: number, target: Uint8Array) => CallbackResult;
  private readonly chargeRead: ((length: number) => void) | undefined;
  private reading = false;

  constructor(
    owner: object,
    reader: (offset: number, target: Uint8Array) => CallbackResult,
    pageBytes: number,
    maxReadBytes: number,
    chargeRead?: (length: number) => void,
  ) {
    this.owner = owner;
    this.reader = reader;
    this.pageBytes = pageBytes;
    this.maxReadBytes = maxReadBytes;
    this.chargeRead = chargeRead;
  }

  /** Whether the source's read is running, during which the document it serves may not be read. */
  get busy(): boolean {
    return this.reading;
  }

  /** The bytes from `start` to `end`, read one new array per page they touch, each read as the iteration reaches it, so that a reader that drops each array holds at most one page of them. */
  *pieces(start: number, end: number): Generator<Uint8Array<ArrayBuffer>, undefined, undefined> {
    for (let offset = start; offset < end;) {
      const next = Math.min(end, (Math.floor(offset / this.pageBytes) + 1) * this.pageBytes);
      yield this.read(offset, next - offset);
      offset = next;
    }
    return undefined;
  }

  // Reads `length` bytes from `offset` into a new array through the source's read, throwing AllocationLengthError for a length that is not a non-negative safe integer, and refusing a read made while one runs, one longer than the source accepts, one its charge refuses, an array that cannot be allocated, any result other than the count asked for, and a throw.
  read(offset: number, length: number): Uint8Array<ArrayBuffer> {
    // A length that is not a non-negative safe integer is a defect of the caller, refused before it is charged, since a negative charge would credit the budget.
    checkAllocationLength(length, "the source's read");
    if (length === 0) {
      return new Uint8Array(0);
    }
    if (this.reading) {
      throw new InvalidArgumentError("the source's read read the document it serves", 'source-read-reentry');
    }
    // CWE-770: the length the source accepts is checked before the array is allocated.
    if (length > this.maxReadBytes) {
      throw new ResourceLimitError(
        'max-read-bytes',
        `the read of ${String(length)} bytes at offset ${String(offset)} is longer than the source's maxReadBytes (${String(this.maxReadBytes)} bytes)`,
        offset,
        { length },
      );
    }
    // CWE-400: every read is charged, a page the cache dropped read again included, before its array is allocated.
    this.chargeRead?.(length);
    let target: Uint8Array<ArrayBuffer>;
    try {
      target = new Uint8Array(length);
    } catch (error: unknown) {
      // ECMA-262 16th edition (ES2025), 6.2.9.1: CreateByteDataBlock throws a RangeError when it cannot allocate the block. A RangeError from anywhere else is not caught here.
      if (error instanceof RangeError) {
        throw new ResourceLimitError(
          'source-read-allocation-failed',
          `the array for the source's read of ${String(length)} bytes at offset ${String(offset)} could not be allocated`,
          offset,
          { cause: error, length },
        );
      }
      throw error;
    }
    let result: CallbackResult;
    this.reading = true;
    try {
      result = this.reader.call(this.owner, offset, target);
    } catch (error: unknown) {
      throw new ResourceLimitError('source-read-failed', `the source's read of ${String(length)} bytes at offset ${String(offset)} threw`, offset, {
        cause: error,
        length,
      });
    } finally {
      this.reading = false;
    }
    if (result !== length || target.length !== length) {
      absorbRejection(result);
      throw new InvalidArgumentError(
        `the source's read of ${String(length)} bytes at offset ${String(offset)} returned ${shownValue(result)}; it must fill the array synchronously and return its length`,
        'source-read-result',
      );
    }
    return target;
  }
}

/**
 * A RandomAccessSource read in pages [kP, (k + 1)P), the last one shorter, of which the ones read last are kept up to the cache's budget, least recently used dropped first.
 * Every page and every range read past the cache is a new array, never reused, so a view of one stays valid however long a reader holds it.
 */
export class SourcePages implements RangeReader {
  readonly length: number;
  readonly pageBytes: number;
  /** The number of pages: the segments the file has as an array of page-sized segments. */
  readonly count: number;
  /** The source's reads past the cache, through which every page is read too. */
  readonly pastCache: SourceReader;
  private readonly maxPages: number;
  // The pages kept, least recently used first, and their bytes together.
  private readonly pages = new Map<number, Uint8Array<ArrayBuffer>>();
  private keptBytes = 0;
  // The count of the call running that the pages kept take through, and what it has taken.
  private holding: { readonly count: ElasticCount; taken: number } | undefined = undefined;
  // The buffers of ranges that stand for views of the source, which cost what a view costs.
  private readonly held = new WeakSet<ArrayBufferLike>();

  constructor(input: unknown, paging: SourcePaging) {
    if (typeof input !== 'object' || input === null || !('read' in input)) {
      throw new InvalidArgumentError('a random-access source must have byteLength and read', 'random-access-source', 'input');
    }
    const byteLength = 'byteLength' in input ? input.byteLength : undefined;
    const { read } = input;
    if (typeof byteLength !== 'number' || !Number.isSafeInteger(byteLength) || byteLength < 0) {
      throw new InvalidArgumentError(
        `the source's byteLength ${shownValue(byteLength)} is not a non-negative safe integer`,
        'random-access-source',
        'input.byteLength',
      );
    }
    if (!isReader(read)) {
      throw new InvalidArgumentError("the source's read is not a function", 'random-access-source', 'input.read');
    }
    const maxReadBytes = 'maxReadBytes' in input ? input.maxReadBytes : undefined;
    if (maxReadBytes !== undefined && (typeof maxReadBytes !== 'number' || !Number.isSafeInteger(maxReadBytes) || maxReadBytes < paging.pageBytes)) {
      throw new InvalidArgumentError(
        `the source's maxReadBytes ${shownValue(maxReadBytes)} is not a safe integer of at least sourcePageBytes (${String(paging.pageBytes)})`,
        'random-access-source',
        'input.maxReadBytes',
      );
    }
    this.pastCache = new SourceReader(input, read, paging.pageBytes, maxReadBytes ?? Number.POSITIVE_INFINITY, paging.chargeRead);
    this.length = byteLength;
    this.pageBytes = paging.pageBytes;
    this.count = Math.ceil(byteLength / paging.pageBytes);
    this.maxPages = Math.floor(paging.cacheBytes / paging.pageBytes);
  }

  /** Whether the source's read is running, during which the document it serves may not be read. */
  get busy(): boolean {
    return this.pastCache.busy;
  }

  /** Page `index`, from the cache or read now. */
  page(index: number): Uint8Array<ArrayBuffer> {
    const kept = this.pages.get(index);
    if (kept !== undefined) {
      this.pages.delete(index);
      this.pages.set(index, kept);
      return kept;
    }
    const start = index * this.pageBytes;
    const page = this.pastCache.read(start, Math.min(start + this.pageBytes, this.length) - start);
    this.pages.set(index, page);
    this.keptBytes += page.byteLength;
    while (this.pages.size > this.maxPages && this.dropOldest()) {
      // Each step drops one page.
    }
    this.settleHeld();
    return page;
  }

  /**
   * Takes the bytes of the pages kept through `count`, the call's count of what it holds, until the function returned is called, which gives them back and returns to the count attached before.
   * The cache keeps the pages that fit in the count's room: as it grows, and when it is attached, it drops what does not fit, least recently used first, and `dropHeld` drops pages another holder needs room for. A page dropped is read again, and counted against `maxSourceReadBytes` again, when it is next needed.
   */
  holdIn(count: ElasticCount): () => void {
    const previous = this.holding;
    this.holding = { count, taken: 0 };
    this.settleHeld();
    return () => {
      const own = this.holding;
      this.holding = previous;
      if (own !== undefined && own.taken > 0) {
        own.count.release(own.taken);
      }
      this.settleHeld();
    };
  }

  /** Drops the pages used least recently until the cache keeps `bytes` fewer or none, and gives back what it dropped. */
  dropHeld(bytes: number): void {
    if (this.holding === undefined) {
      return;
    }
    const target = this.keptBytes - bytes;
    while (this.keptBytes > target && this.dropOldest()) {
      // Each step drops one page.
    }
    this.settleHeld();
  }

  // Drops the page used least recently; false when none is kept.
  private dropOldest(): boolean {
    const [oldest] = this.pages;
    if (oldest === undefined) {
      return false;
    }
    this.pages.delete(oldest[0]);
    this.keptBytes -= oldest[1].byteLength;
    return true;
  }

  // Brings what the count has taken to the bytes of the pages kept, dropping first the pages that do not fit in its room.
  private settleHeld(): void {
    const holding = this.holding;
    if (holding === undefined) {
      return;
    }
    while (this.keptBytes - holding.taken > holding.count.room && this.dropOldest()) {
      // Each step drops one page.
    }
    if (this.keptBytes > holding.taken) {
      holding.count.reserve(this.keptBytes - holding.taken);
    } else if (this.keptBytes < holding.taken) {
      holding.count.release(holding.taken - this.keptBytes);
    }
    holding.taken = this.keptBytes;
  }

  /** Page `index` when the cache keeps it, without reading it or changing which page the cache drops next; undefined otherwise. */
  kept(index: number): Uint8Array<ArrayBuffer> | undefined {
    return this.pages.get(index);
  }

  readRange(start: number, end: number, held: boolean): Uint8Array<ArrayBuffer> {
    const bytes = this.pastCache.read(start, end - start);
    if (held) {
      this.held.add(bytes.buffer);
    }
    return bytes;
  }

  /** Whether `bytes` is a range read in place of a view of the source, which costs the document no more than the view would. */
  holds(bytes: Uint8Array): boolean {
    return this.held.has(bytes.buffer);
  }
}
