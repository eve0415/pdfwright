import type { WorkMeter } from '../error/workBudget.ts';
import type { ByteSource } from './byteSource.ts';

const ENDSTREAM = [0x65, 0x6e, 0x64, 0x73, 0x74, 0x72, 0x65, 0x61, 0x6d];
const ENDOBJ = [0x65, 0x6e, 0x64, 0x6f, 0x62, 0x6a];

/**
 * Finds the endstream keyword that ends stream data starting at the absolute offset `dataStart`, for a stream whose Length does not hold, and charges `meter` for the bytes of the source it reads; undefined when no endstream follows.
 * Data can contain the bytes "endstream", so of the first two occurrences from `dataStart` on, the one followed by endobj after white space is preferred, else the first, as readers recover such a stream.
 */
export type EndstreamSearch = (dataStart: number, meter: WorkMeter) => number | undefined;

// A part of the source read forward from `start`: every keyword that starts from `start` up to `scanned` is in `found`, in order, as twice its offset plus 1 when endobj follows it after white space.
interface Run {
  readonly start: number;
  scanned: number;
  found: Array<number>;
}

// The index in `run.found` of the first keyword at or after `offset`.
const firstFrom = (run: Run, offset: number): number => {
  let low = 0;
  let high = run.found.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if ((run.found[middle] ?? 0) < 2 * offset) {
      low = middle + 1;
    } else {
      high = middle;
    }
  }
  return low;
};

// Whether the keywords of `run` settle a search whose first keyword is found[index]: endobj follows it, or the one after it is known.
const decided = (run: Run, index: number): boolean => {
  const first = run.found[index];
  return first !== undefined && (first % 2 === 1 || index + 1 < run.found.length);
};

// The keyword a search settled at found[index] takes: the second when endobj follows only it, else the first.
const chosen = (run: Run, index: number): number | undefined => {
  const first = run.found[index];
  if (first === undefined) {
    return undefined;
  }
  const second = run.found[index + 1];
  return Math.floor((first % 2 === 0 && second !== undefined && second % 2 === 1 ? second : first) / 2);
};

/**
 * The endstream keywords of one source, for the searches of every stream whose Length does not hold.
 * It reads the source lazily: backward from the end for the last keyword when the first search is made, then forward from where the first search starts, as far as the searches need, and once, if a later search starts before that, forward from the start of the source up to it. No byte is read forward twice, so however many streams search, the work stays linear in the length of the source.
 * Each read is charged by the bytes it reads, to the meter of the search that makes it, and reads no more than the meter has left but for the keyword and endobj after it; a source whose streams all have Lengths that hold is never read or charged.
 * It keeps an array entry of 8 bytes, about 12 with the array's spare capacity, for each keyword it has passed, at most one for every 9 bytes of the source.
 */
export class EndstreamIndex {
  private readonly source: ByteSource;
  // The offset of the last keyword in the source, -1 when there is none, once read.
  private last: number | undefined;
  // What was read from the start of the first search on, and what was read before it from the start of the source; the two are joined when they meet.
  private main: Run | undefined;
  private head: Run | undefined;

  constructor(source: ByteSource) {
    this.source = source;
  }

  readonly search: EndstreamSearch = (dataStart, meter) => {
    const last = this.lastKeyword(meter);
    // A stream that starts after the last keyword fails without a forward read.
    if (dataStart > last) {
      return undefined;
    }
    this.main ??= { start: dataStart, scanned: dataStart, found: [] };
    if (dataStart < this.main.start) {
      const { main } = this;
      this.head ??= { start: 0, scanned: 0, found: [] };
      const { head } = this;
      let index = firstFrom(head, dataStart);
      while (head.scanned < main.start && !decided(head, index)) {
        this.next(head, meter, main.start);
        index = firstFrom(head, dataStart);
      }
      if (decided(head, index)) {
        return chosen(head, index);
      }
      this.main = { start: 0, scanned: Math.max(head.scanned, main.scanned), found: [...head.found, ...main.found] };
      this.head = undefined;
    }
    const { main } = this;
    let index = firstFrom(main, dataStart);
    while (main.scanned <= last && !decided(main, index)) {
      this.next(main, meter, last + 1);
      index = firstFrom(main, dataStart);
    }
    return chosen(main, index);
  };

  // Reads backward from the end for the last keyword, no further than the meter allows.
  private lastKeyword(meter: WorkMeter): number {
    if (this.last === undefined) {
      const from = Math.max(this.source.length - meter.remaining, 0);
      const last = this.source.lastIndexOf(ENDSTREAM, from);
      if (last === -1 && from > 0) {
        meter.refuse();
      }
      this.last = last;
      meter.charge(this.source.length - Math.max(last, 0));
    }
    return this.last;
  }

  // Reads `run` forward to its next keyword that starts before `to`, and past the white space after it, or else to `to`; no further than the meter allows but for the keyword and endobj after it, and refused, keeping nothing, where that is short.
  private next(run: Run, meter: WorkMeter, to: number): void {
    const limit = run.scanned + meter.remaining + 1;
    const position = this.source.indexOf(ENDSTREAM, run.scanned, Math.min(to, limit));
    if (position === -1) {
      if (to > limit) {
        meter.refuse();
      }
      const read = to - run.scanned;
      run.scanned = to;
      meter.charge(read);
      return;
    }
    const after = this.source.blankEnd(position + ENDSTREAM.length, false, limit);
    if (after >= limit) {
      meter.refuse();
    }
    const endobj = ENDOBJ.every((byte, offset) => this.source.byteAt(after + offset) === byte);
    const read = after - run.scanned;
    run.found.push(2 * position + (endobj ? 1 : 0));
    run.scanned = after;
    meter.charge(read);
  }
}
