import type { ElasticCount, HeldMultiplier } from '../error/heldCount.ts';
import type { ResourceLimitReason } from '../error/resourceLimitError.ts';

import { markPaintRefusal } from '../error/heldCount.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';

/** A bound on the bytes a HeldBytes ledger counts at once, the reason of the ResourceLimitError a reservation past it is refused with, and the call whose bound it is, which the refusal names. */
export interface HeldLimit {
  readonly maxBytes: number;
  readonly reason: ResourceLimitReason;
  readonly call: string;
}

const checkBytes = (bytes: number): void => {
  if (!Number.isSafeInteger(bytes) || bytes < 0) {
    throw new RangeError('A held byte count must be a nonnegative safe integer.');
  }
};

/** Who owns a reservation: one paint, whose refusal skips that paint as `max-render-bytes` does, or the call, whose refusal ends it. */
export type HeldTier = 'paint' | 'call';

/**
 * The bytes one render call holds at once, as its holders count them: the render buffers RenderMemory reserves, the caches kept across paints as they grow and evict, and what the content interpreter takes through its `held` count (CWE-770).
 * It bounds counted bytes, not the heap: each holder counts a deterministic figure computed from what identical input and options give, so that identical input is counted identically, and the engine can hold more than a holder counts, which a holder's multiplier covers while the ledger has a bound.
 * Every byte is given back explicitly, when a cache evicts or drops it and when a paint, a string or a stream ends; no release waits on garbage collection, since a synchronous call runs no finalization callback (ECMA-262, HostEnqueueFinalizationRegistryCleanupJob).
 * A reservation that does not fit first makes the elastic holders, the document's caches, drop what they keep, least recently used first and in the order they were made, until it fits or they keep nothing; only then is it refused, and a refusal of a reservation one paint owns is marked as such (markPaintRefusal). An elastic holder's own growth makes no other holder drop anything: it keeps what fits in the room left.
 * Without a bound it refuses nothing, so that a sub-limit beneath it, such as `maxRenderBytes`, decides alone. Internal: not exported from the package.
 */
export class HeldBytes {
  private readonly limit: HeldLimit | undefined;
  private readonly made: Array<HeldAccount> = [];
  private readonly elastics: Array<HeldAccount> = [];
  private used = 0;
  private peak = 0;

  constructor(limit?: HeldLimit) {
    if (limit !== undefined) {
      checkBytes(limit.maxBytes);
    }
    this.limit = limit;
  }

  /** Whether the ledger has a bound of its own, so that its holders' multipliers are read and holders with no sub-limit are worth counting. */
  get limited(): boolean {
    return this.limit !== undefined;
  }

  /** Bytes reserved and not yet released, across every holder. */
  get usedBytes(): number {
    return this.used;
  }

  /** The most bytes reserved at once so far. */
  get peakBytes(): number {
    return this.peak;
  }

  /** The bytes that can still be reserved without an elastic holder dropping anything: unbounded without a bound. */
  get room(): number {
    return this.limit === undefined ? Number.POSITIVE_INFINITY : this.limit.maxBytes - this.used;
  }

  /** The bytes that can still be reserved once every elastic holder has dropped what it keeps: unbounded without a bound. */
  get roomAfterDropping(): number {
    let elastic = 0;
    for (const account of this.elastics) {
      elastic += account.countedBytes;
    }
    return this.room + elastic;
  }

  /**
   * Throws ResourceLimitError with the bound's reason, naming `holder` and the bound's call, when `bytes` more would not fit beside what is reserved once the elastic holders other than `requester` have dropped what they keep, and counts nothing.
   * The refusal of a reservation of the `paint` tier is marked as one (markPaintRefusal).
   */
  ensure(bytes: number, holder: string, tier: HeldTier = 'call', requester?: HeldAccount): void {
    checkBytes(bytes);
    if (this.limit !== undefined && bytes > this.limit.maxBytes - this.used) {
      this.drop(bytes - (this.limit.maxBytes - this.used), requester);
      if (bytes > this.limit.maxBytes - this.used) {
        const error = new ResourceLimitError(
          this.limit.reason,
          `${holder} would hold more than the ${String(this.limit.maxBytes)} bytes ${this.limit.call} may hold at once.`,
        );
        if (tier === 'paint') {
          markPaintRefusal(error);
        }
        throw error;
      }
    }
    if (!Number.isSafeInteger(this.used + bytes)) {
      throw new RangeError('The held byte count would pass the largest safe integer.');
    }
  }

  /** Counts bytes for `holder` until a matching release, refusing them before counting anything when they do not fit, as `ensure` refuses them. */
  reserve(bytes: number, holder: string, tier: HeldTier = 'call', requester?: HeldAccount): void {
    this.ensure(bytes, holder, tier, requester);
    this.used += bytes;
    this.peak = Math.max(this.peak, this.used);
  }

  // Asks the elastic holders other than `requester`, in the order they were made, to drop what they keep until `bytes` are given back or they keep nothing.
  private drop(bytes: number, requester: HeldAccount | undefined): void {
    const target = this.used - bytes;
    for (const account of this.elastics) {
      if (this.used <= target) {
        return;
      }
      if (account !== requester) {
        account.drop(this.used - target);
      }
    }
  }

  /** Gives back bytes an earlier reservation counted. */
  release(bytes: number): void {
    checkBytes(bytes);
    if (bytes > this.used) {
      throw new RangeError('A held release exceeds the reserved bytes.');
    }
    this.used -= bytes;
  }

  /** A count for one holder, named `holder` in a refusal, counted at its `multiplier` while the ledger has a bound. */
  account(holder: string, multiplier?: HeldMultiplier): HeldAccount {
    const account = new HeldAccount(this, holder, multiplier);
    this.made.push(account);
    return account;
  }

  /** A count for an elastic holder, named `holder`, which `drop` asks to give back at least the bytes it is passed, as far as it can, by dropping what it keeps. */
  elastic(holder: string, drop: (bytes: number) => void): HeldAccount {
    const account = new HeldAccount(this, holder, undefined, drop);
    this.made.push(account);
    this.elastics.push(account);
    return account;
  }

  /** The counts `account` made, in the order it made them. */
  get accounts(): ReadonlyArray<HeldAccount> {
    return this.made;
  }
}

/**
 * One holder's count in a HeldBytes ledger: it keeps the bytes the holder reserved and gives the ledger their multiplied figure, recomputed from the holder's total at each change, so that releasing everything a holder reserved, in any steps, gives the ledger back exactly what it took.
 */
export class HeldAccount implements ElasticCount {
  private readonly ledger: HeldBytes;
  /** What a refusal names the holder as. */
  readonly holder: string;
  private readonly multiplier: HeldMultiplier | undefined;
  private readonly dropper: ((bytes: number) => void) | undefined;
  private raw = 0;
  private counted = 0;
  private peak = 0;

  constructor(ledger: HeldBytes, holder: string, multiplier?: HeldMultiplier, drop?: (bytes: number) => void) {
    if (multiplier !== undefined) {
      const { numerator, denominator } = multiplier;
      if (!Number.isSafeInteger(numerator) || !Number.isSafeInteger(denominator) || denominator <= 0 || numerator < denominator) {
        throw new RangeError('A held multiplier must be a ratio of positive safe integers of at least 1.');
      }
    }
    this.ledger = ledger;
    this.holder = holder;
    this.multiplier = multiplier;
    this.dropper = drop;
  }

  /** The bytes the ledger can still count without an elastic holder dropping anything, which an elastic holder keeps its growth within. */
  get room(): number {
    return this.ledger.room;
  }

  /** Asks the holder, when it is elastic, to give back at least `bytes` by dropping what it keeps. */
  drop(bytes: number): void {
    this.dropper?.(bytes);
  }

  /** The bytes the holder reserved and has not released, before its multiplier. */
  get rawBytes(): number {
    return this.raw;
  }

  /** What the ledger counts for the holder: its bytes at its multiplier while the ledger has a bound, and its bytes otherwise. */
  get countedBytes(): number {
    return this.counted;
  }

  /** The most bytes the holder reserved at once, before its multiplier. */
  get peakBytes(): number {
    return this.peak;
  }

  // The figure the ledger counts for `raw` bytes of the holder, past the largest safe integer only when no ledger bound could admit it.
  private scaled(raw: number): number {
    if (this.multiplier === undefined || !this.ledger.limited) {
      return raw;
    }
    return Math.ceil((raw * this.multiplier.numerator) / this.multiplier.denominator);
  }

  reserve(bytes: number): void {
    checkBytes(bytes);
    const raw = this.raw + bytes;
    const counted = this.scaled(raw);
    // A multiplied figure past the largest safe integer is past every bound, and is refused as one that does not fit.
    this.ledger.reserve(Number.isSafeInteger(counted) ? counted - this.counted : Number.MAX_SAFE_INTEGER, this.holder, 'call', this);
    this.raw = raw;
    this.counted = counted;
    this.peak = Math.max(this.peak, raw);
  }

  release(bytes: number): void {
    checkBytes(bytes);
    if (bytes > this.raw) {
      throw new RangeError('A held release exceeds the bytes the holder reserved.');
    }
    const raw = this.raw - bytes;
    const counted = this.scaled(raw);
    this.ledger.release(this.counted - counted);
    this.raw = raw;
    this.counted = counted;
  }
}
