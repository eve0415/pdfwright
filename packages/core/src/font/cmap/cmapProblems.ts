import { GrowingArray } from './codeMappings.ts';

/** Damage a CMap parse found: `damaged` for an entry or token it skipped, `range-overflow` for a bfrange string destination past the bound of 9.10.3. */
export interface CMapProblem {
  readonly kind: 'damaged' | 'range-overflow';
  readonly detail: string;
}

const hexOf = (bytes: ArrayLike<number>): string => `<${Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('')}>`;

// The code units of the bytes a detail shows, a leading odd byte counted as a unit of its own.
const unitsShown = (shown: ArrayLike<number>): number => Math.ceil(shown.length / 2);

// A destination in a problem's detail: its bytes in hexadecimal, and for one cut to the units shown also its length.
const destinationHex = (shown: ArrayLike<number>, count: number): string =>
  count <= unitsShown(shown) ? hexOf(shown) : `${hexOf(shown)} (the first ${String(unitsShown(shown))} of ${String(count)} code units)`;

// The details of the problems whose text is fixed, by their code in a ProblemLog.
const FIXED_DETAILS = [
  'a codespace range is not two codes of one length',
  'a codespace range has no upper bound',
  'a CID mapping is incomplete',
  'a bfchar entry is not a code and a string',
  'a bfchar entry is incomplete',
  'a bfrange array holds a value that is not a string',
  'a bfrange has malformed bounds',
  'a bfrange destination is not a string or an array',
  'a bfrange entry is incomplete',
  'usecmap is not preceded by a name',
] as const;

/** A problem whose detail is the same wherever it is found. */
export type FixedDetail = (typeof FIXED_DETAILS)[number];

// Each problem is one code in `codes`, after which its kind records values in `values` and bytes in `shown`, written by the ProblemLog method and read by the ProblemReader method of its kind's name:
// - fixed: its index in FIXED_DETAILS;
// - malformedCid: MALFORMED_CID plus the length of its first code, 0 to 4, then the value of that code;
// - destination: UNPAIRED or OVERFLOW, plus 1 for a destination longer than the bytes shown, then the count of bytes shown, the destination's unit count for a longer one, and for OVERFLOW the bfrange's span;
// - shortArray: SHORT_ARRAY, then the array's item count and the bfrange's span.
const MALFORMED_CID = FIXED_DETAILS.length;
const UNPAIRED = MALFORMED_CID + 5;
const UNPAIRED_CUT = UNPAIRED + 1;
const OVERFLOW = UNPAIRED + 2;
const OVERFLOW_CUT = UNPAIRED + 3;
const SHORT_ARRAY = UNPAIRED + 4;

// Reads the records of one file's problems back in the order written.
class ProblemReader {
  private readonly values: Uint32Array;
  private readonly shown: Uint8Array;
  private value = 0;
  private byte = 0;

  constructor(values: Uint32Array, shown: Uint8Array) {
    this.values = values;
    this.shown = shown;
  }

  private next(): number {
    const value = this.values[this.value] ?? 0;
    this.value++;
    return value;
  }

  problem(code: number): CMapProblem {
    if (code < MALFORMED_CID) {
      return this.fixed(code);
    }
    if (code < UNPAIRED) {
      return this.malformedCid(code);
    }
    return code === SHORT_ARRAY ? this.shortArray() : this.destination(code);
  }

  private fixed(code: number): CMapProblem {
    return { kind: 'damaged', detail: FIXED_DETAILS[code] ?? '' };
  }

  private malformedCid(code: number): CMapProblem {
    const length = code - MALFORMED_CID;
    const low = this.next();
    return {
      kind: 'damaged',
      detail: `a CID mapping at ${hexOf(Array.from({ length }, (_, index) => Math.floor(low / 256 ** (length - 1 - index)) % 256))} is malformed`,
    };
  }

  private destination(code: number): CMapProblem {
    const cut = code === UNPAIRED_CUT || code === OVERFLOW_CUT;
    const size = this.next();
    const shown = this.shown.subarray(this.byte, this.byte + size);
    this.byte += size;
    const hex = destinationHex(shown, cut ? this.next() : unitsShown(shown));
    if (code === UNPAIRED || code === UNPAIRED_CUT) {
      return { kind: 'damaged', detail: `the destination ${hex} has an unpaired surrogate` };
    }
    return { kind: 'range-overflow', detail: `the bfrange ${hex} passes byte 255 over ${String(this.next() + 1)} codes` };
  }

  private shortArray(): CMapProblem {
    const items = this.next();
    const span = this.next();
    return { kind: 'damaged', detail: `a bfrange array has ${String(items)} strings for ${String(span + 1)} codes` };
  }
}

// The compact record of one file's problems, shared with every CMap that uses it.
class ProblemDetails {
  private readonly codes: Uint8Array;
  private readonly values: Uint32Array;
  private readonly shown: Uint8Array;
  private readonly ending: string | undefined;
  private listed: ReadonlyArray<CMapProblem> | undefined;

  constructor(codes: Uint8Array, values: Uint32Array, shown: Uint8Array, ending: string | undefined) {
    this.codes = codes;
    this.values = values;
    this.shown = shown;
    this.ending = ending;
  }

  list(): ReadonlyArray<CMapProblem> {
    if (this.listed === undefined) {
      const reader = new ProblemReader(this.values, this.shown);
      const problems = Array.from(this.codes, code => reader.problem(code));
      if (this.ending !== undefined) {
        problems.push({ kind: 'damaged', detail: this.ending });
      }
      this.listed = problems;
    }
    return this.listed;
  }
}

/**
 * The problems of a CMap followed by those of the CMaps it uses, in file order.
 * Each file keeps compact problem records and builds its detail strings once, when first listed.
 */
export class CMapProblems implements Iterable<CMapProblem> {
  private readonly entries: ProblemDetails | readonly [CMapProblems, CMapProblems] | undefined;

  constructor(entries: ProblemDetails | readonly [CMapProblems, CMapProblems] | undefined) {
    this.entries = entries;
  }

  /** Whether there are none. */
  get empty(): boolean {
    return this.entries === undefined;
  }

  /** These problems followed by `next`'s, sharing what both keep. */
  followedBy(next: CMapProblems): CMapProblems {
    if (this.empty) {
      return next;
    }
    if (next.empty) {
      return this;
    }
    return new CMapProblems([this, next]);
  }

  *[Symbol.iterator](): Generator<CMapProblem> {
    const pending: Array<CMapProblems> = [this];
    for (let current = pending.pop(); current !== undefined; current = pending.pop()) {
      const { entries } = current;
      if (entries === undefined) {
        continue;
      }
      if ('list' in entries) {
        yield* entries.list();
      } else {
        pending.push(entries[1], entries[0]);
      }
    }
  }
}

/** The problems of a CMap with none. */
export const NO_CMAP_PROBLEMS: CMapProblems = new CMapProblems(undefined);

/** The problems of a CMap file as it is read, each recorded by the method of its kind. */
export class ProblemLog {
  private readonly codes: Array<number> = [];
  private readonly values: Array<number> = [];
  private readonly shown = new GrowingArray(Uint8Array, 16, 'the codes of CMap problems');
  private ending: string | undefined = undefined;

  fixed(detail: FixedDetail): void {
    this.codes.push(FIXED_DETAILS.indexOf(detail));
  }

  /** A CID mapping whose first code, of `length` bytes, has the value `low`. */
  malformedCid(length: number, low: number): void {
    this.codes.push(MALFORMED_CID + length);
    this.values.push(low);
  }

  // `shown` holds the bytes of the destination's first code units, and `count` is how many units the whole destination has.
  private destination(code: number, shown: Uint8Array, count: number): void {
    const cut = count > unitsShown(shown);
    this.codes.push(code + (cut ? 1 : 0));
    this.values.push(shown.length);
    if (cut) {
      this.values.push(count);
    }
    this.shown.push(shown);
  }

  /** A destination with an unpaired surrogate: the bytes of the code units to show, and how many units the destination has. */
  unpaired(shown: Uint8Array, count: number): void {
    this.destination(UNPAIRED, shown, count);
  }

  /** A bfrange string destination past byte 255 over `span` codes after the first: the bytes of the code units to show, and how many units it has. */
  overflow(shown: Uint8Array, count: number, span: number): void {
    this.destination(OVERFLOW, shown, count);
    this.values.push(span);
  }

  shortArray(items: number, span: number): void {
    this.codes.push(SHORT_ARRAY);
    this.values.push(items, span);
  }

  end(detail: string): void {
    this.ending = detail;
  }

  result(): CMapProblems {
    if (this.codes.length === 0 && this.ending === undefined) {
      return NO_CMAP_PROBLEMS;
    }
    return new CMapProblems(new ProblemDetails(Uint8Array.from(this.codes), Uint32Array.from(this.values), this.shown.values(), this.ending));
  }
}
