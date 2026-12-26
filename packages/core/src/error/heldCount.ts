/**
 * Takes the bytes a holder is about to keep, before it keeps them, and gives them back when it drops them, so that a ledger can bound what one call holds at once (CWE-770).
 * Each holder takes a deterministic figure of its own, at least what it holds in the engine, computed from what identical input and options give, so that identical input is counted identically; the holder documents its figure beside the constants it is computed from.
 * A holder that is given no count does no counting work. Internal: not exported from the package.
 */
export interface HeldCount {
  reserve(bytes: number): void;
  release(bytes: number): void;
}

/**
 * How much more a holder holds in the engine than it counts, as a ratio of positive safe integers at least 1, so that a ledger bounding held memory can count the holder at `ceil(counted × numerator / denominator)` and every runtime computes the same figure.
 * A ledger reads it only while it has a bound of its own, so that the counts a holder takes and the work it is charged for do not depend on it.
 */
export interface HeldMultiplier {
  readonly numerator: number;
  readonly denominator: number;
}

/** Keeps what a cache has taken through a HeldCount equal to the bytes it counts, taking or giving back the difference at each change, so that the cache reserves as it grows and releases as it evicts or drops; with no HeldCount it does nothing. */
export class HeldMirror {
  private readonly held: HeldCount | undefined;
  private taken = 0;

  constructor(held?: HeldCount) {
    this.held = held;
  }

  /** The bytes taken and not given back. */
  get bytes(): number {
    return this.taken;
  }

  /** Takes or gives back the difference between `bytes` and what is taken, so that `bytes` are taken. */
  to(bytes: number): void {
    if (this.held === undefined) {
      return;
    }
    if (bytes > this.taken) {
      this.held.reserve(bytes - this.taken);
    } else if (bytes < this.taken) {
      this.held.release(this.taken - bytes);
    }
    this.taken = bytes;
  }
}

/** Passes each reservation and release to `held` and keeps what it has taken and not given back, so that its owner can give back at once what one load or one decode took. */
export class TakenCount implements HeldCount {
  private readonly held: HeldCount;
  bytes = 0;

  constructor(held: HeldCount) {
    this.held = held;
  }

  reserve(bytes: number): void {
    this.held.reserve(bytes);
    this.bytes += bytes;
  }

  release(bytes: number): void {
    this.held.release(bytes);
    this.bytes -= bytes;
  }
}

/**
 * A HeldCount for a holder that can drop what it keeps and read it again, such as a document's caches: it takes no more than `room` beyond what it has taken, so that its own growth never makes the ledger refuse, and the ledger asks it to drop what it keeps before refusing another holder.
 */
export interface ElasticCount extends HeldCount {
  /** The bytes that can still be taken without the ledger dropping what another holder keeps or refusing: unbounded without a bound. */
  readonly room: number;
}

/**
 * What a cache that can drop what it keeps has taken through the ElasticCount of the call running, and, while a call runs inside another, the counts attached before, each returned to when the one attached after it is released.
 * While the cache is being brought within a count or drops what it keeps, it is not brought within one again nor asked to drop anything more.
 */
export class ElasticHolding {
  // The bytes the cache keeps.
  private readonly kept: () => number;
  // Drops what it can of what the cache keeps past `limit`, the most the count attached has room for.
  private readonly fit: (limit: number) => void;
  private attached: { readonly count: ElasticCount; readonly taken: HeldMirror } | undefined = undefined;
  private busy = false;

  constructor(kept: () => number, fit: (limit: number) => void) {
    this.kept = kept;
    this.fit = fit;
  }

  /** Takes the bytes the cache keeps through `count`, dropping first what does not fit in its room, until the function returned is called, which gives them back and returns to the count attached before. */
  holdIn(count: ElasticCount): () => void {
    const previous = this.attached;
    this.attached = { count, taken: new HeldMirror(count) };
    this.settle();
    return () => {
      const own = this.attached;
      this.attached = previous;
      own?.taken.to(0);
      this.settle();
    };
  }

  /** Takes `bytes` more before the cache keeps them; false, taking nothing, when they do not fit the count's room, and true with no count attached. */
  take(bytes: number): boolean {
    const { attached } = this;
    if (attached === undefined) {
      return true;
    }
    if (bytes > attached.count.room) {
      return false;
    }
    attached.taken.to(attached.taken.bytes + bytes);
    return true;
  }

  /** Brings what the count attached has taken to the bytes the cache keeps, dropping first what does not fit in its room. */
  settle(): void {
    const { attached } = this;
    if (attached === undefined || this.busy) {
      return;
    }
    this.whileBusy(() => {
      this.fit(attached.taken.bytes + attached.count.room);
      attached.taken.to(this.kept());
    });
  }

  /** Runs `drop`, which drops what another holder needs room for, and gives it back to the count attached; `drop` is not run with no count attached, or while the cache is busy. */
  drop(drop: () => void): void {
    if (this.attached === undefined || this.busy) {
      return;
    }
    this.whileBusy(drop);
    this.settle();
  }

  private whileBusy(run: () => void): void {
    this.busy = true;
    try {
      run();
    } finally {
      this.busy = false;
    }
  }
}

// The count the strings of each parse in progress take through, while the operation `applies` says is the one it was set for runs.
let parseStrings: { readonly count: HeldCount; readonly applies: () => boolean } | undefined;

/** The count the strings a lexer decodes take through, set by countParseStrings, or undefined, so that only the parses of the call that set it count. */
export const parseStringsCount = (): HeldCount | undefined => (parseStrings !== undefined && parseStrings.applies() ? parseStrings.count : undefined);

/** Runs `run` with `count` as what parseStringsCount gives while `applies` holds, such as while the operation that set it is the one running, and puts back what was set before when `run` returns or throws. */
export const countParseStrings = <T>(count: HeldCount, applies: () => boolean, run: () => T): T => {
  const outer = parseStrings;
  parseStrings = { count, applies };
  try {
    return run();
  } finally {
    parseStrings = outer;
  }
};

// The refusals of reservations that one paint owns, which skip that paint rather than end the call.
const paintRefusals = new WeakSet<object>();

/** Marks `error` as the refusal of a reservation one paint owns, such as its drawing buffers, which skips that paint as `max-render-bytes` does, where a refusal of anything else ends the call. */
export const markPaintRefusal = (error: object): void => {
  paintRefusals.add(error);
};

/** Whether `error` is a refusal markPaintRefusal marked. */
export const isPaintRefusal = (error: unknown): boolean => typeof error === 'object' && error !== null && paintRefusals.has(error);
