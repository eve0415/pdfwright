import type { WorkMeter } from '../error/workBudget.ts';
import type { ByteSource } from './byteSource.ts';

const ENDSTREAM = [0x65, 0x6e, 0x64, 0x73, 0x74, 0x72, 0x65, 0x61, 0x6d];
const ENDOBJ = [0x65, 0x6e, 0x64, 0x6f, 0x62, 0x6a];

/**
 * Finds the endstream keyword that ends stream data starting at the absolute offset `dataStart`, for a stream whose Length does not hold, and charges `meter` for the bytes of the source it reads; undefined when no endstream follows.
 * Data can contain the bytes "endstream", so of the first two occurrences from `dataStart` on, the one followed by endobj after white space is preferred, else the first, as readers recover such a stream.
 */
export type EndstreamSearch = (dataStart: number, meter: WorkMeter) => number | undefined;

/**
 * The endstream keywords of one source, for the searches of every stream whose Length does not hold.
 * It reads the source lazily: backward from the end for the last keyword when the first search is made, and forward only as far as the searches made so far need, each byte at most once in each direction, so that however many streams search, the work stays linear in the length of the source.
 * Each read is charged by the bytes it reads, to the meter of the search that makes it; a source whose streams all have Lengths that hold is never read or charged.
 * It keeps 8 bytes for each keyword it has passed, so at most one entry for every 9 bytes of the source.
 */
export class EndstreamIndex {
  private readonly source: ByteSource;
  // Each keyword passed, in order, as twice its offset, plus 1 when endobj follows it after white space.
  private readonly found: Array<number> = [];
  // Where the forward read resumes: every keyword before this offset is in `found`.
  private scanned = 0;
  // The offset of the last keyword in the source, -1 when there is none, once read.
  private last: number | undefined;

  constructor(source: ByteSource) {
    this.source = source;
  }

  readonly search: EndstreamSearch = (dataStart, meter) => {
    const last = this.lastKeyword(meter);
    // A stream that starts after the last keyword fails without a forward read.
    if (dataStart > last) {
      return undefined;
    }
    let index = this.firstFrom(dataStart);
    while (this.scanned <= last && !this.decided(index)) {
      this.next(meter, last);
      index = this.firstFrom(dataStart);
    }
    const first = this.found[index];
    if (first === undefined) {
      return undefined;
    }
    const second = this.found[index + 1];
    const chosen = first % 2 === 0 && second !== undefined && second % 2 === 1 ? second : first;
    return Math.floor(chosen / 2);
  };

  private lastKeyword(meter: WorkMeter): number {
    if (this.last === undefined) {
      this.last = this.source.lastIndexOf(ENDSTREAM);
      meter.charge(this.source.length - Math.max(this.last, 0));
    }
    return this.last;
  }

  // The index in `found` of the first keyword at or after `offset`.
  private firstFrom(offset: number): number {
    let low = 0;
    let high = this.found.length;
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      if ((this.found[middle] ?? 0) < 2 * offset) {
        low = middle + 1;
      } else {
        high = middle;
      }
    }
    return low;
  }

  // Whether the keywords found so far settle a search whose first keyword is found[index]: it is followed by endobj, or the one after it is known.
  private decided(index: number): boolean {
    const first = this.found[index];
    return first !== undefined && (first % 2 === 1 || index + 1 < this.found.length);
  }

  // Reads forward to the next keyword, which exists while `scanned` is at most `last`, and past the white space after it. No more bytes are read than the meter has left, but those of the keyword and of endobj after it.
  private next(meter: WorkMeter, last: number): void {
    const position = this.source.indexOf(ENDSTREAM, this.scanned, Math.min(last + 1, this.scanned + meter.remaining + 1));
    if (position === -1) {
      meter.refuse();
    }
    const after = this.source.blankEnd(position + ENDSTREAM.length, false);
    const endobj = ENDOBJ.every((byte, offset) => this.source.byteAt(after + offset) === byte);
    const read = after - this.scanned;
    this.found.push(2 * position + (endobj ? 1 : 0));
    this.scanned = after;
    meter.charge(read);
  }
}
