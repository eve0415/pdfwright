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
 * A reservation that does not fit first makes the elastic holders, the document's caches and those of the calls it counts in, drop what they keep, least recently used first and in the order they were made, until it fits or they keep nothing; only then is it refused, and a refusal of a reservation one paint owns is marked as such (markPaintRefusal). An elastic holder of the document makes no other holder drop anything for its own growth: it keeps what fits in the room left, but for the caches and the table of shared resources, which make room for each other as holdDocument says. One of a call's own reserves its growth as any holder does, making the others drop what they keep, and drops what it keeps itself only past what they can give back.
 * Without a bound it refuses nothing, so that a sub-limit beneath it, such as `maxRenderBytes`, decides alone. Internal: not exported from the package.
 * A ledger can be nested in the ledger of a call running on the same document (`nestIn`), as the processed-bytes caps chain through enclosing operations: a reservation of its own holders then counts in it and in every ledger it is nested in, and one of the document's holders, which the outermost ledger keeps, counts in that ledger and in every ledger nested in it, so that the outermost bound bounds what the calls hold together and the document's holders are counted once in it, while each nested bound still sees them.
 */
export class HeldBytes {
  private readonly limit: HeldLimit | undefined;
  private readonly made: Array<HeldAccount> = [];
  private readonly elastics: Array<HeldAccount> = [];
  private used = 0;
  private peak = 0;
  // The ledger this one is nested in, the ledger nested in this one, and the outermost ledger of the chain, which keeps the document's holders.
  private outer: HeldBytes | undefined;
  private inner: HeldBytes | undefined;
  private root: HeldBytes = this;

  constructor(limit?: HeldLimit) {
    if (limit !== undefined) {
      checkBytes(limit.maxBytes);
    }
    this.limit = limit;
  }

  /** Whether the ledger has a bound, its own or that of a ledger it is nested in, so that its holders' multipliers are read and holders with no sub-limit are worth counting. */
  get limited(): boolean {
    return this.limit !== undefined || this.outer !== undefined;
  }

  /** Whether the ledger is nested in another, so that the document's holders are kept by the outermost ledger rather than by this one. */
  get nested(): boolean {
    return this.outer !== undefined;
  }

  /**
   * Nests the ledger, which must have counted nothing yet, in `outer`, the ledger of the call it runs inside: from now on a reservation of its own holders also counts in `outer` and in every ledger `outer` is nested in, and it counts the document's holders the outermost ledger keeps, starting from what they count now, until `unnest`.
   */
  nestIn(outer: HeldBytes): void {
    if (this.used !== 0 || this.outer !== undefined || outer.inner !== undefined) {
      throw new RangeError('A held ledger can be nested only before it counts anything, in a ledger with none nested in it.');
    }
    this.outer = outer;
    this.root = outer.root;
    outer.inner = this;
    for (const account of this.root.made) {
      if (account.document) {
        this.used += account.countedBytes;
      }
    }
    this.peak = Math.max(this.peak, this.used);
  }

  /** Ends the nesting `nestIn` began, once the call has given back what its own holders reserved: the document's holders stop counting in this ledger. */
  unnest(): void {
    if (this.outer?.inner === this) {
      this.outer.inner = undefined;
    }
  }

  /** Bytes reserved and not yet released, across every holder. */
  get usedBytes(): number {
    return this.used;
  }

  /** The most bytes reserved at once so far. */
  get peakBytes(): number {
    return this.peak;
  }

  /** The bytes this ledger's own holders can still reserve without an elastic holder dropping anything, in it and in every ledger it is nested in: unbounded without a bound. */
  get room(): number {
    return this.roomFor(false);
  }

  /** The bytes this ledger's own holders can still reserve once every elastic holder has dropped what it keeps: unbounded without a bound. */
  get roomAfterDropping(): number {
    let elastic = 0;
    for (const account of this.elasticsCounted()) {
      elastic += account.countedBytes;
    }
    return this.room + elastic;
  }

  // The elastic holders whose bytes this ledger counts, in the order they were made: those of the document, which the outermost ledger keeps, and the call's own of this ledger and of every ledger nested in it, outermost first.
  private *elasticsCounted(): Generator<HeldAccount> {
    let reached = false;
    for (let ledger: HeldBytes | undefined = this.root; ledger !== undefined; ledger = ledger.inner) {
      reached ||= ledger === this;
      for (const account of ledger.elastics) {
        if (account.document || reached) {
          yield account;
        }
      }
    }
  }

  /** The bytes `account` can still reserve once every elastic holder this ledger counts, other than `account`, has dropped what it keeps: unbounded without a bound. */
  roomAfterDroppingFor(account: HeldAccount): number {
    let elastic = 0;
    for (const other of this.elasticsCounted()) {
      if (other !== account) {
        elastic += other.countedBytes;
      }
    }
    return this.roomFor(account.document) + elastic;
  }

  // The ledgers a reservation counts in, walked with `nextCounted`: for one of the document's holders the outermost ledger and every ledger nested in it, and otherwise this one and every ledger it is nested in.
  private firstCounted(document: boolean): HeldBytes {
    return document ? this.root : this;
  }

  private nextCounted(ledger: HeldBytes, document: boolean): HeldBytes | undefined {
    return document ? ledger.inner : ledger.outer;
  }

  /** The room left for a reservation of the document's holders when `document`, which counts in the outermost ledger and every ledger nested in it, and otherwise for one of this ledger's own holders. */
  roomFor(document: boolean): number {
    let room = Number.POSITIVE_INFINITY;
    for (let ledger: HeldBytes | undefined = this.firstCounted(document); ledger !== undefined; ledger = this.nextCounted(ledger, document)) {
      if (ledger.limit !== undefined) {
        room = Math.min(room, ledger.limit.maxBytes - ledger.used);
      }
    }
    return room;
  }

  /**
   * Throws ResourceLimitError with the reason of the first bound it does not fit, naming `holder` and that bound's call, when `bytes` more would not fit beside what is reserved once the elastic holders other than `requester` have dropped what they keep, and counts nothing.
   * The bounds are this ledger's and those of the ledgers it is nested in, or, for a reservation of the document's holders, those of the outermost ledger and of the ledgers nested in it. The refusal of a reservation of the `paint` tier is marked as one (markPaintRefusal).
   */
  ensure(bytes: number, holder: string, tier: HeldTier = 'call', requester?: HeldAccount): void {
    checkBytes(bytes);
    const document = requester?.document === true;
    for (let ledger: HeldBytes | undefined = this.firstCounted(document); ledger !== undefined; ledger = this.nextCounted(ledger, document)) {
      ledger.fit(bytes, holder, tier, requester);
    }
  }

  /** Throws what `ensure` throws when `bytes` more would not fit this ledger's own bound, which `ensure` checks in each ledger of the chain. */
  fit(bytes: number, holder: string, tier: HeldTier, requester: HeldAccount | undefined): void {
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

  /** Counts bytes for `holder` until a matching release, in every ledger `ensure` checks, refusing them before counting anything when they do not fit, as `ensure` refuses them. */
  reserve(bytes: number, holder: string, tier: HeldTier = 'call', requester?: HeldAccount): void {
    this.ensure(bytes, holder, tier, requester);
    const document = requester?.document === true;
    for (let ledger: HeldBytes | undefined = this.firstCounted(document); ledger !== undefined; ledger = this.nextCounted(ledger, document)) {
      ledger.used += bytes;
      ledger.peak = Math.max(ledger.peak, ledger.used);
    }
  }

  // Asks the elastic holders this ledger counts, other than `requester`, in the order they were made, to drop what they keep until this ledger has `bytes` given back or they keep nothing.
  private drop(bytes: number, requester: HeldAccount | undefined): void {
    const target = this.used - bytes;
    for (const account of this.elasticsCounted()) {
      if (this.used <= target) {
        return;
      }
      if (account !== requester) {
        account.drop(this.used - target);
      }
    }
  }

  /** Gives back bytes an earlier reservation counted, from every ledger it counted in, `requester` being the holder that reserved them. */
  release(bytes: number, requester?: HeldAccount): void {
    checkBytes(bytes);
    const document = requester?.document === true;
    for (let ledger: HeldBytes | undefined = this.firstCounted(document); ledger !== undefined; ledger = this.nextCounted(ledger, document)) {
      if (bytes > ledger.used) {
        throw new RangeError('A held release exceeds the reserved bytes.');
      }
    }
    for (let ledger: HeldBytes | undefined = this.firstCounted(document); ledger !== undefined; ledger = this.nextCounted(ledger, document)) {
      ledger.used -= bytes;
    }
  }

  /** A count for one holder of the call, named `holder` in a refusal, counted at its `multiplier` while the ledger has a bound. */
  account(holder: string, multiplier?: HeldMultiplier): HeldAccount {
    const account = new HeldAccount(this, holder, multiplier);
    this.made.push(account);
    return account;
  }

  /** A count for one of the document's holders, named `holder` in a refusal, which counts in the outermost ledger and in every ledger nested in it. */
  documentAccount(holder: string): HeldAccount {
    const account = new HeldAccount(this, holder, undefined, undefined, true);
    this.made.push(account);
    return account;
  }

  /**
   * A count for an elastic holder, named `holder`, which `drop` asks to give back at least the bytes it is passed, as far as it can, by dropping what it keeps: of the document, counted as documentAccount counts, by default, or with `call`, one of the call's own, counted as `account` counts at `multiplier`, which this ledger and every ledger it is nested in ask to drop.
   */
  elastic(holder: string, drop: (bytes: number) => void, tier: 'document' | 'call' = 'document', multiplier?: HeldMultiplier): HeldAccount {
    const account = new HeldAccount(this, holder, multiplier, drop, tier === 'document');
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
  /** Whether the holder is the document's, counted in the outermost ledger and in every ledger nested in it, rather than the call's. */
  readonly document: boolean;
  private raw = 0;
  private counted = 0;
  private peak = 0;

  constructor(ledger: HeldBytes, holder: string, multiplier?: HeldMultiplier, drop?: (bytes: number) => void, document = false) {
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
    this.document = document;
  }

  /** The bytes the ledgers the holder counts in can still count without an elastic holder dropping anything, which an elastic holder keeps its growth within. */
  get room(): number {
    return this.ledger.roomFor(this.document);
  }

  /** Whether `bytes` more of the holder, before its multiplier, fit once the other elastic holders its ledger counts have dropped what they keep. */
  fitsAfterDropping(bytes: number): boolean {
    return this.scaled(this.raw + bytes) - this.counted <= this.ledger.roomAfterDroppingFor(this);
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
    this.ledger.release(this.counted - counted, this);
    this.raw = raw;
    this.counted = counted;
  }
}
