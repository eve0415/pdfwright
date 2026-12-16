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
