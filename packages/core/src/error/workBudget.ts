import type { ResourceLimitReason } from './resourceLimitError.ts';

import { InvalidArgumentError } from './invalidArgumentError.ts';
import { ResourceLimitError } from './resourceLimitError.ts';

/** The budget a decoder checks before writing output and charges for the bytes it produces, and polls for a stop where it works without charging or charges only once it ends. */
export type WorkMeter = Pick<WorkBudget, 'remaining' | 'charge' | 'refuse' | 'poll' | 'pollWhenDue'>;

/** A check of a caller's `shouldStop`, which throws to stop the work and returns to let it go on. */
export type StopCheck = () => void;

/** The bytes charged to a budget between two runs of its stop checks. */
export const STOP_POLL_BYTES = 65_536;

/** Work charged per value or dictionary key parsed, and per item read again of an array or dictionary already parsed, measured against the bytes of an inflated stream: 61 ns per integer to 2.7 µs per distinct-key entry is 0.5 to 11 ns per charged byte, against 5 ns per inflated byte. */
export const VALUE_WEIGHT = 128;

/** Counts work in steps and throws when charges exceed its limit. */
export class WorkBudget {
  readonly limit: number;
  used: number;

  private readonly reason: ResourceLimitReason;
  private readonly message: string;
  private readonly stops: ReadonlyArray<StopCheck>;
  // The total past which the stop checks run next; never reached without one.
  private nextPoll: number;

  constructor(limit: number, reason: ResourceLimitReason, message: string, stops: ReadonlyArray<StopCheck> = []) {
    this.limit = limit;
    this.used = 0;
    this.reason = reason;
    this.message = message;
    this.stops = stops;
    this.nextPoll = stops.length === 0 ? Number.POSITIVE_INFINITY : STOP_POLL_BYTES;
  }

  /** Steps that can still be charged without exceeding the limit. */
  get remaining(): number {
    return Math.max(0, this.limit - this.used);
  }

  /** Counts `steps` of work in full, for work already done or about to be done whatever happens, and throws once the total exceeds the limit. */
  charge(steps: number): void {
    this.used += steps;
    if (this.used > this.limit) {
      throw new ResourceLimitError(this.reason, this.message);
    }
    this.pollWhenDue();
  }

  /**
   * Runs the stop checks of this budget and of every budget it lies inside, each once its charges, with `pending` bytes of work done and not yet charged, have reached the next multiple of STOP_POLL_BYTES past its last run, or past the start for the first.
   * Work that charges its bytes only once it ends passes the bytes done so far as `pending`, so that it is asked as often as work that charges as it goes, and not again for the same multiple when it charges them.
   */
  pollWhenDue(pending = 0): void {
    this.pollOwnWhenDue(pending);
  }

  /** Runs this budget's own stop checks once its charges and `pending` have reached the next multiple of STOP_POLL_BYTES past the last run. */
  pollOwnWhenDue(pending: number): void {
    const reached = this.used + pending;
    if (reached >= this.nextPoll) {
      this.nextPoll = reached - (reached % STOP_POLL_BYTES) + STOP_POLL_BYTES;
      this.pollOwn();
    }
  }

  /** Runs this budget's own stop checks now. */
  pollOwn(): void {
    for (const stop of this.stops) {
      stop();
    }
  }

  /** Runs the stop checks of this budget and of every budget it lies inside now, for work that charges nothing as it runs. */
  poll(): void {
    this.pollOwn();
  }

  /** Throws the budget's error for work refused before it starts because it needs more than the remaining steps, charging one step past the limit rather than the work that never happened. */
  refuse(): never {
    this.used = Math.max(this.used, this.limit) + 1;
    throw this.error();
  }

  /** The budgets this one lies inside, including those they lie inside, each once, nearest first; none for a budget of its own. */
  get enclosing(): ReadonlyArray<WorkBudget> {
    return [];
  }

  /** This budget, or the nearest budget it lies inside, whose charges have passed its limit; undefined while every one of them is within its limit. */
  exhausted(): WorkBudget | undefined {
    return this.used > this.limit ? this : undefined;
  }

  /** The error this budget throws when a charge exceeds its limit. */
  error(): ResourceLimitError {
    return new ResourceLimitError(this.reason, this.message);
  }
}

/**
 * Refuses work after charging the `produced` steps of it already done, so that the refusal counts those steps once and one step past the room the work started with, rather than one step past the room left and the produced steps on top.
 * A meter whose own limit, not the budget's, is what runs out throws its own error once the produced steps are charged.
 */
export const refuseAfter = (meter: WorkMeter, produced: number): never => {
  meter.charge(produced);
  return meter.refuse();
};

// The steps a budget can still take, ignoring any budget it lies inside.
const room = (budget: WorkBudget): number => Math.max(0, budget.limit - budget.used);

/**
 * A budget that lies inside other budgets: every charge also counts against each of them at once, and the remaining steps are the fewest any of them has left.
 * A charge counts its steps in full against every budget, since it stands for work done, and throws the error of the budget with the least room when they do not fit, this one on a tie. A refusal, for work that never starts, counts one step more than that least room against every budget, as `refuse` does for one.
 */
export class NestedBudget extends WorkBudget {
  private readonly outers: ReadonlyArray<WorkBudget>;

  constructor(limit: number, reason: ResourceLimitReason, message: string, enclosing: ReadonlyArray<WorkBudget>, stops: ReadonlyArray<StopCheck> = []) {
    super(limit, reason, message, stops);
    const flat: Array<WorkBudget> = [];
    for (const budget of enclosing) {
      for (const member of [budget, ...budget.enclosing]) {
        if (!flat.includes(member)) {
          flat.push(member);
        }
      }
    }
    this.outers = flat;
  }

  override get enclosing(): ReadonlyArray<WorkBudget> {
    return this.outers;
  }

  // The budget with the least room, this one on a tie.
  private binding(): WorkBudget {
    return this.outers.reduce<WorkBudget>((tightest, budget) => (room(budget) < room(tightest) ? budget : tightest), this);
  }

  override get remaining(): number {
    return room(this.binding());
  }

  override exhausted(): WorkBudget | undefined {
    if (this.used > this.limit) {
      return this;
    }
    return this.outers.find(budget => budget.used > budget.limit);
  }

  // Counts `steps` against this budget and every budget it lies inside.
  private count(steps: number): void {
    this.used += steps;
    for (const budget of this.outers) {
      budget.used += steps;
    }
  }

  override charge(steps: number): void {
    const tightest = this.binding();
    const left = room(tightest);
    this.count(steps);
    if (steps > left) {
      throw tightest.error();
    }
    this.pollWhenDue();
  }

  override pollWhenDue(pending = 0): void {
    this.pollOwnWhenDue(pending);
    for (const budget of this.outers) {
      budget.pollOwnWhenDue(pending);
    }
  }

  override poll(): void {
    this.pollOwn();
    for (const budget of this.outers) {
      budget.pollOwn();
    }
  }

  override refuse(): never {
    const tightest = this.binding();
    this.count(room(tightest) + 1);
    throw tightest.error();
  }
}

/**
 * A budget that leaves the first `credit` steps charged to it uncounted and counts every further step against `inner`, and as its own `used`, for work that repeats work `inner` was charged for already, at most that charge.
 * Its remaining steps are those of `inner` and the credit left, and its refusal, exhaustion and error are those of `inner`, which it lies inside, so that a budget made inside it counts against `inner` in full.
 */
export class CreditedBudget extends WorkBudget {
  private readonly inner: WorkBudget;
  private credit: number;

  constructor(inner: WorkBudget, credit: number) {
    super(Number.POSITIVE_INFINITY, 'max-processed-bytes', 'credited work');
    this.inner = inner;
    this.credit = credit;
  }

  override get enclosing(): ReadonlyArray<WorkBudget> {
    return [this.inner, ...this.inner.enclosing];
  }

  override get remaining(): number {
    return this.inner.remaining + this.credit;
  }

  override charge(steps: number): void {
    const free = Math.min(steps, this.credit);
    this.credit -= free;
    this.used += steps - free;
    if (steps > free) {
      this.inner.charge(steps - free);
    }
  }

  override refuse(): never {
    return this.inner.refuse();
  }

  override poll(): void {
    this.inner.poll();
  }

  override pollWhenDue(pending = 0): void {
    this.inner.pollWhenDue(pending);
  }

  override exhausted(): WorkBudget | undefined {
    return this.inner.exhausted();
  }

  override error(): ResourceLimitError {
    return this.inner.error();
  }
}

// A budget of `limit`, lying inside `enclosing` when it names any budget.
const budgetWithin = (
  limit: number,
  reason: ResourceLimitReason,
  message: string,
  enclosing: ReadonlyArray<WorkBudget>,
  stops: ReadonlyArray<StopCheck> = [],
): WorkBudget => (enclosing.length === 0 ? new WorkBudget(limit, reason, message, stops) : new NestedBudget(limit, reason, message, enclosing, stops));

/** The option that sets a processed-bytes budget, which its exhaustion message names. */
export type ProcessedBytesOption = 'maxProcessedBytes' | 'maxLoadProcessedBytes';

/** A budget of the bytes one operation processes: stream bytes read and produced by decoders, and file syntax parsed; it lies inside `enclosing` when that names any budget, and runs `stops` as its charges pass each multiple of STOP_POLL_BYTES. */
export const processedBytesBudget = (
  limit: number,
  enclosing: ReadonlyArray<WorkBudget> = [],
  option: ProcessedBytesOption = 'maxProcessedBytes',
  stops: ReadonlyArray<StopCheck> = [],
): WorkBudget => budgetWithin(limit, 'max-processed-bytes', `the operation processes more than ${option} (${String(limit)} bytes)`, enclosing, stops);

/** A budget of the decoded image bytes that colour conversion reads in one operation; it lies inside `enclosing` when that names any budget. */
export const imageBytesBudget = (limit: number, enclosing: ReadonlyArray<WorkBudget> = []): WorkBudget =>
  budgetWithin(limit, 'max-image-bytes', `the operation converts images of more than maxImageBytes (${String(limit)} bytes) decoded`, enclosing);

/** A budget of the bytes one operation asks a RandomAccessSource's read for; it lies inside `enclosing` when that names any budget. */
export const sourceReadBytesBudget = (limit: number, enclosing: ReadonlyArray<WorkBudget> = []): WorkBudget =>
  budgetWithin(limit, 'max-source-read-bytes', `the operation reads more than maxSourceReadBytes (${String(limit)} bytes) of the source`, enclosing);

/** A budget of the bytes one placement processes reading source objects it does not copy. */
export const structureBytesBudget = (limit: number): WorkBudget =>
  new WorkBudget(limit, 'max-structure-bytes', `the placement processes more than maxStructureBytes (${String(limit)} bytes) reading objects it does not copy`);

/** Whether an error is one of an operation's budgets running out, a placement's structure budget included, a stop a `shouldStop` callback asked for, a read the document's `beforeRead` callback refused, or a read of its RandomAccessSource that threw, was longer than the source accepts, past the operation's `maxSourceReadBytes` or whose array could not be allocated, or any other array the engine could not allocate, or a call's `maxHeldBytes` refusing what the call would hold, which every tolerant reader must let through; the renderer alone skips a paint whose own drawing buffers `maxHeldBytes` refuses (isPaintRefusal). */
export const isExhausted = (error: unknown): error is ResourceLimitError =>
  error instanceof ResourceLimitError &&
  (error.reason === 'max-processed-bytes' ||
    error.reason === 'max-image-bytes' ||
    error.reason === 'max-structure-bytes' ||
    error.reason === 'stopped' ||
    error.reason === 'read-refused' ||
    error.reason === 'max-read-bytes' ||
    error.reason === 'max-source-read-bytes' ||
    error.reason === 'source-read-failed' ||
    error.reason === 'source-read-allocation-failed' ||
    error.reason === 'allocation-failed' ||
    error.reason === 'max-held-bytes');

/** Whether an error is a RandomAccessSource's read returning what it must not, which every tolerant reader lets through as it lets an exhausted budget through. */
export const isSourceRefusal = (error: unknown): boolean => error instanceof InvalidArgumentError && error.reason === 'source-read-result';

/**
 * Whether a reader that tolerates damage must let `error` through rather than report it as damage and go on, as every such reader in this library does.
 * It is true for ResourceLimitError with one of these reasons, each of which ends the operation rather than a part of the input:
 * - `max-processed-bytes`, `max-image-bytes`, `max-source-read-bytes` and `max-structure-bytes`, a budget of the operation or of a placement running out;
 * - `stopped`, a `shouldStop` callback stopping the work;
 * - `read-refused`, the document's `beforeRead` callback refusing a read;
 * - `max-read-bytes`, `source-read-failed` and `source-read-allocation-failed`, a read of the document's RandomAccessSource longer than it accepts, throwing, or whose array could not be allocated;
 * - `allocation-failed`, any other array the engine could not allocate;
 * - `max-held-bytes`, a call's `maxHeldBytes` refusing what the call would hold at once.
 *
 * It is also true for InvalidArgumentError with reason `source-read-result`, a read of the RandomAccessSource returning something other than the number of bytes asked for. It is false for every other value, every other reason of those two classes included.
 * It judges only these two classes, so a reader that skips damaged parts tolerates only a PdfwrightError for which it is false and rethrows every other error, such as a TypeError from a defect.
 */
export const mustPropagate = (error: unknown): boolean => isExhausted(error) || isSourceRefusal(error);
