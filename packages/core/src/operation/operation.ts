import type { ProcessedBytesOption, StopCheck, WorkBudget, WorkMeter } from '../error/workBudget.ts';
import type { CallbackResult } from './deferredResult.ts';

import { AllocationLengthError } from '../error/allocation.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { CreditedBudget, imageBytesBudget, mustPropagate as mustPropagatePublic, processedBytesBudget, sourceReadBytesBudget } from '../error/workBudget.ts';

import { absorbRejection } from './deferredResult.ts';

/** Library code read the operation's meter outside any operation: an entry point is missing its scope. Internal; never a result of input. */
export class OperationScopeError extends Error {
  constructor() {
    super('document work ran outside an operation scope');
    this.name = 'OperationScopeError';
  }
}

/** Library code counted work or kept bytes with a number that is not a non-negative safe integer: a defect in that code, never a result of input. */
export class WorkCountError extends Error {
  readonly count: number;

  constructor(count: number, what: string) {
    super(`the count ${String(count)} given for ${what} is not a non-negative safe integer`);
    this.name = 'WorkCountError';
    this.count = count;
  }
}

/** Whether an error must pass through every tolerant reader of this library: one the exported `mustPropagate` lets through, or one of the internal errors of a defect in the library, work running outside an operation, or an allocation length or a count of work that is not a non-negative safe integer. */
export const mustPropagate = (error: unknown): boolean =>
  error instanceof OperationScopeError || error instanceof WorkCountError || error instanceof AllocationLengthError || mustPropagatePublic(error);

/** The limits of one operation: bytes processed, decoded image bytes that colour conversion reads, and bytes asked of a RandomAccessSource's read. */
export interface OperationLimits {
  readonly maxProcessedBytes: number;
  readonly maxImageBytes: number;
  // Unbounded when absent.
  readonly maxSourceReadBytes?: number;
  // The option `maxProcessedBytes` was read from, which the exhaustion message names; `maxProcessedBytes` when absent.
  readonly processedBytesOption?: ProcessedBytesOption;
  // The checks of the `shouldStop` callbacks the operation's processed-bytes meter runs; none when absent.
  readonly stops?: ReadonlyArray<StopCheck> | undefined;
}

/** Whether a caller's `shouldStop` option is a function; what it returns is checked when it is called rather than trusted. */
export const isStopCallback = (value: unknown): value is () => CallbackResult => typeof value === 'function';

// The `shouldStop` callbacks running now, each called from inside the one before.
let asking = 0;

/** The number of `shouldStop` callbacks running now, each called from inside the one before; 0 outside any. */
export const askLevel = (): number => asking;

/**
 * The check of a caller's `shouldStop` callback: a result of `false` lets the work go on, and any other result, a promise included, stops it with ResourceLimitError reason `stopped`, as does a throw, whose value is the error's cause.
 * A check run while the callback is running, because the callback called the library, lets the work go on, so that the callback cannot recurse through the meter.
 */
export const stopCheck = (shouldStop: () => CallbackResult): StopCheck => {
  let running = false;
  return () => {
    if (running) {
      return;
    }
    running = true;
    asking++;
    let result: unknown;
    try {
      result = shouldStop();
    } catch (error: unknown) {
      throw new ResourceLimitError('stopped', 'shouldStop threw, which stops the operation', undefined, { cause: error });
    } finally {
      asking--;
      running = false;
    }
    if (result !== false) {
      absorbRejection(result);
      throw new ResourceLimitError('stopped', 'shouldStop asked the operation to stop');
    }
  };
};

/** The budgets one operation, or one read of a streamed save, spends. */
export interface OperationBudgets {
  readonly meter: WorkBudget;
  readonly images: WorkBudget;
  readonly sourceReads: WorkBudget;
  // The images whose conversion has been charged in this operation.
  readonly charged: WeakSet<WeakKey>;
  // The allowance of each RandomAccessSource of a document the operation does not work on that it has read, made at its first read.
  readonly sourceAllowances: WeakMap<SourceAllowance, WorkBudget>;
}

/** The allowance of the documents loaded from one RandomAccessSource: their maxSourceReadBytes, which holds neither the source's pages nor a document. */
export interface SourceAllowance {
  readonly maxSourceReadBytes: number;
}

// The allowance of the source each document, and the ByteSource standing for it during its load, reads.
const sourceOwners = new WeakMap<object, SourceAllowance>();

/** Records that `owner`, a loaded document or the ByteSource standing for it during its load, reads the source of `allowance`. */
export const registerSourceOwner = (owner: object, allowance: SourceAllowance): void => {
  sourceOwners.set(owner, allowance);
};

// The operation running now: the documents it works on, its budgets, its base meter, whether it is one public call or a budget scope around several, and the operation it was installed over.
// The base meter is what every operation sharing it charges, with the caps that ran on its documents when it started; its meter adds the caps opened since then on the documents of a call that shares it.
interface Operation {
  readonly owners: ReadonlyArray<object>;
  readonly budgets: OperationBudgets;
  readonly base: WorkBudget;
  readonly kind: 'call' | 'scope';
  readonly outer: Operation | undefined;
}

// The library is synchronous, so one slot holds the operation running now.
let active: Operation | undefined;

// The processed-bytes budgets that budget scopes keep across their entries.
const heldMeters = new WeakSet<WorkBudget>();

// Whether `meter` counts against a budget a budget scope keeps or against a running cap.
const scoped = (meter: WorkBudget): boolean => [meter, ...meter.enclosing].some(budget => heldMeters.has(budget) || caps.some(cap => cap.meter === budget));

// The processed-bytes caps running now, each on the documents it names, innermost last.
const caps: Array<{ readonly owners: ReadonlyArray<object>; readonly meter: WorkBudget }> = [];

// A meter with no limit of its own whose every charge also counts against `meter` and each of `others`; on a tie `meter` throws, as it comes first.
const jointMeter = (meter: WorkBudget, others: ReadonlyArray<WorkBudget>): WorkBudget => processedBytesBudget(Number.POSITIVE_INFINITY, [meter, ...others]);

// `meter`, made to count every charge also against each running cap on any of `owners` that it does not count against already.
const capped = (owners: ReadonlyArray<object>, meter: WorkBudget): WorkBudget => {
  const reached = caps.flatMap(cap =>
    cap.owners.some(owner => owners.includes(owner)) && cap.meter !== meter && !meter.enclosing.includes(cap.meter) ? [cap.meter] : [],
  );
  return reached.length === 0 ? meter : jointMeter(meter, reached);
};

// Whether `meter` counts every charge against `budget`.
const countsAgainst = (meter: WorkBudget, budget: WorkBudget): boolean => meter === budget || meter.enclosing.includes(budget);

// Whether the meter of `operation` counts against every running cap on any of `owners`, and against no other cap that its base meter does not count against.
const cappedFor = (owners: ReadonlyArray<object>, operation: Operation): boolean =>
  caps.every(cap =>
    cap.owners.some(owner => owners.includes(owner))
      ? countsAgainst(operation.budgets.meter, cap.meter)
      : !countsAgainst(operation.budgets.meter, cap.meter) || countsAgainst(operation.base, cap.meter),
  );

const GIBIBYTE = 1024 * 1024 * 1024;

/** The default processed-bytes budget of one operation on a source of `sourceLength` bytes: 1 GiB or 64 times the source, whichever is larger. */
export const defaultMaxProcessedBytes = (sourceLength: number): number => Math.max(GIBIBYTE, 64 * sourceLength);

/** The default image-bytes budget of one operation on a source of `sourceLength` bytes: 4 GiB or 64 times the source, whichever is larger. */
export const defaultMaxImageBytes = (sourceLength: number): number => Math.max(4 * GIBIBYTE, 64 * sourceLength);

/** Fresh budgets for one operation or one read of a streamed save. */
export const operationBudgets = (limits: OperationLimits): OperationBudgets => ({
  meter: processedBytesBudget(limits.maxProcessedBytes, [], limits.processedBytesOption, limits.stops),
  images: imageBytesBudget(limits.maxImageBytes),
  sourceReads: sourceReadBytesBudget(limits.maxSourceReadBytes ?? Number.POSITIVE_INFINITY),
  charged: new WeakSet(),
  sourceAllowances: new WeakMap(),
});

const running = (): Operation => {
  if (active === undefined) {
    throw new OperationScopeError();
  }
  return active;
};

/** The meter of the running operation; throws OperationScopeError outside one, so a path without a scope fails rather than going uncharged. */
export const currentMeter = (): WorkBudget => running().budgets.meter;

/** The source-read budget and the allowances of other documents' sources of the running operation, for work run under budgets of its own whose reads of a RandomAccessSource still count against the operation's allowances; throws OperationScopeError outside one. */
export const currentSourceReads = (): Pick<OperationBudgets, 'sourceReads' | 'sourceAllowances'> => {
  const { sourceReads, sourceAllowances } = running().budgets;
  return { sourceReads, sourceAllowances };
};

/** What the running operation has charged so far: the processed bytes its base meter counts, without the caps a call on its documents adds, and the bytes asked of a RandomAccessSource's read; throws OperationScopeError outside one. */
export const operationSpent = (): { readonly processedBytes: number; readonly sourceReadBytes: number } => {
  const { base, budgets } = running();
  return { processedBytes: base.used, sourceReadBytes: budgets.sourceReads.used };
};

/**
 * Runs `run` with every charge to the running operation's meter counted against `budget` as well, so that the work `run` does stops at whichever runs out first.
 * The joint meter has no limit of its own, and on a tie the operation's meter throws, so `budget` refuses only work the operation's meter has room for.
 */
export const withinBudget = <T>(budget: WorkBudget, run: () => T): T => {
  const { owners, budgets, base, kind } = running();
  const meter = jointMeter(budgets.meter, [budget]);
  // The running meter already counts every cap the operation is under, so no cap is added here, not even one on another document of the operation.
  return installed({ owners, budgets: { ...budgets, meter }, base: base === budgets.meter ? meter : jointMeter(base, [budget]), kind }, run, []);
};

/**
 * Runs `run` on `args` with the first `credit` processed bytes it charges to the running operation's meter left uncharged (CreditedBudget), for work that repeats work the operation was charged for already.
 * Its base stays the running operation's, so that a call made inside it under a meter of its own is charged in full.
 */
export const withCredit = <A extends ReadonlyArray<unknown>, T>(credit: number, run: (...args: A) => T, ...args: A): T => {
  const { owners, budgets, base, kind } = running();
  return installed({ owners, budgets: { ...budgets, meter: new CreditedBudget(budgets.meter, credit) }, base, kind }, () => run(...args), []);
};

// The budget of `allowance` in the running operation when it works on no document that reads that source, made at its first read, or undefined when it works on one or the allowance is unbounded.
const foreignAllowance = (owners: ReadonlyArray<object>, budgets: OperationBudgets, allowance: SourceAllowance | undefined): WorkBudget | undefined => {
  if (allowance === undefined || allowance.maxSourceReadBytes === Number.POSITIVE_INFINITY || owners.some(owner => sourceOwners.get(owner) === allowance)) {
    return undefined;
  }
  let budget = budgets.sourceAllowances.get(allowance);
  if (budget === undefined) {
    budget = sourceReadBytesBudget(allowance.maxSourceReadBytes);
    budgets.sourceAllowances.set(allowance, budget);
  }
  return budget;
};

/**
 * Runs the stop checks of the running operation's meter, then charges `length` bytes that a read of a RandomAccessSource is about to ask for to the running operation's source-read budget, refusing the read before its array is allocated when they do not fit.
 * A read of the source of `allowance` made by an operation on no document loaded from it, such as a save of a target holding a page's stream data copied by view, also counts against that source's maxSourceReadBytes, an allowance of its own for each such operation (CWE-770); the read is refused when either has no room, before either is charged.
 * CWE-770: the bytes are counted before the read allocates them. A stop leaves before anything is charged, so the read it ends costs nothing against the allowance.
 */
export const chargeSourceRead = (length: number, allowance?: SourceAllowance): void => {
  const { owners, budgets } = running();
  const { meter, sourceReads } = budgets;
  meter.poll();
  const foreign = foreignAllowance(owners, budgets, allowance);
  if (length > sourceReads.remaining) {
    sourceReads.refuse();
  }
  if (foreign !== undefined && length > foreign.remaining) {
    foreign.refuse();
  }
  sourceReads.charge(length);
  foreign?.charge(length);
};

/** Runs the stop checks of the running operation's meter and of every budget it counts against, for work that charges nothing as it runs; nothing outside an operation. */
export const pollStop = (): void => {
  active?.budgets.meter.poll();
};

/**
 * A key for state kept for the rest of the running operation, as `charged` keeps the images charged in it; undefined outside an operation.
 * It is the operation's image budget, which stays the same through `withinBudget`, `withCredit` and a cap opened inside the operation, is shared by a call nested in a call on the same documents, by every call and entry of a budget scope that charges the scope alone and by the steps of one read run in steps outside a scope, and differs between separate calls, so that state kept under it lives as long as the operation, the scope's budgets or the read.
 */
export const operationKey = (): WeakKey | undefined => active?.budgets.images;

/** The running operation's meter, when a helper can also be called independently of a document. */
export const optionalCurrentMeter = (): WorkBudget | undefined => active?.budgets.meter;

/**
 * Charges `bytes`, the decoded size an image's dictionary declares, to the running operation's image budget the first time the conversion of `image` reads it in this operation.
 * Every later reading of the same conversion in the operation is free, since a conversion reads an image's rows a fixed number of times.
 */
export const chargeImage = (image: WeakKey, bytes: number): void => {
  const { budgets } = running();
  if (budgets.charged.has(image)) {
    return;
  }
  // The declared size is charged before any of the image is decoded, so a size past the room is refused as work that never starts rather than counted as work done.
  if (bytes > budgets.images.remaining) {
    budgets.images.refuse();
  }
  budgets.charged.add(image);
  budgets.images.charge(bytes);
};

/** What a document does when a call on it begins: it returns what to run when the call ends, given the error that ended it, or undefined when the call returned. */
export type CallObserver = () => (ended: { readonly error: unknown } | undefined) => void;

const callObservers = new WeakMap<object, CallObserver>();

/** Records that every call on `owner` that does not run as part of a running call on it begins and ends with `observer`. */
export const observeCalls = (owner: object, observer: CallObserver): void => {
  callObservers.set(owner, observer);
};

// Runs `run` as a call on `owners`, telling the observer of each document it names, once however often it is named, that the call begins, and then how it ended, the document named last first.
const observed = <T>(owners: ReadonlyArray<object>, run: () => T): T => {
  const ends = [...new Set(owners)].flatMap(owner => {
    const begin = callObservers.get(owner);
    return begin === undefined ? [] : [begin()];
  });
  if (ends.length === 0) {
    return run();
  }
  let result: T;
  try {
    result = run();
  } catch (error: unknown) {
    for (const end of ends.toReversed()) {
      end({ error });
    }
    throw error;
  }
  for (const end of ends.toReversed()) {
    end(undefined);
  }
  return result;
};

// Runs `run` with an operation of these parts as the running one, installed over whatever ran before, and puts that back afterwards.
// Its meter also counts against every running cap on `capOwners`, its own documents unless a call on some of them shares it, and that meter is its base unless one is given.
const installed = <T>(
  operation: Omit<Operation, 'outer' | 'base'> & { readonly base?: WorkBudget },
  run: () => T,
  capOwners: ReadonlyArray<object> = operation.owners,
): T => {
  const outer = active;
  const meter = capped(capOwners, operation.budgets.meter);
  active = { ...operation, budgets: { ...operation.budgets, meter }, base: operation.base ?? meter, outer };
  try {
    return run();
  } finally {
    active = outer;
  }
};

// For each of `owners`, the nearest running operation that `accepts` and that works on it, each operation once, nearest first.
const nearestOwners = (owners: ReadonlyArray<object>, accepts: (operation: Operation) => boolean): Array<Operation> => {
  const found: Array<Operation> = [];
  for (const owner of owners) {
    for (let operation = active; operation !== undefined; operation = operation.outer) {
      if (accepts(operation) && operation.owners.includes(owner)) {
        if (!found.includes(operation)) {
          found.push(operation);
        }
        break;
      }
    }
  }
  return found;
};

// Budgets of `limits` that lie inside the budgets of each of `enclosing`, with an image set of their own.
const nestedBudgets = (limits: OperationLimits, enclosing: ReadonlyArray<Operation>): OperationBudgets => ({
  meter: processedBytesBudget(
    limits.maxProcessedBytes,
    enclosing.map(operation => operation.base),
    limits.processedBytesOption,
    limits.stops,
  ),
  images: imageBytesBudget(
    limits.maxImageBytes,
    enclosing.map(operation => operation.budgets.images),
  ),
  sourceReads: sourceReadBytesBudget(
    limits.maxSourceReadBytes ?? Number.POSITIVE_INFINITY,
    enclosing.map(operation => operation.budgets.sourceReads),
  ),
  charged: new WeakSet(),
  sourceAllowances: new WeakMap(),
});

// Runs one public call on `owners` against the budget scopes running on them, or under fresh budgets of `limits` when none is.
// A single scope that works on every one of the documents lends the call its budgets; otherwise the call's budgets of `limits` lie inside those of the nearest scope on each document. Either way the call keeps an image set of its own, so an image converted again in another call counts again.
const withinScopes = <T>(owners: ReadonlyArray<object>, limits: OperationLimits, run: () => T): T => {
  const scopes = nearestOwners(owners, operation => operation.kind === 'scope');
  const [scope] = scopes;
  const budgets: OperationBudgets =
    scope === undefined
      ? operationBudgets(limits)
      : scopes.length === 1 && owners.every(owner => scope.owners.includes(owner))
        ? {
            meter: scope.budgets.meter,
            images: scope.budgets.images,
            sourceReads: scope.budgets.sourceReads,
            charged: new WeakSet(),
            sourceAllowances: new WeakMap(),
          }
        : nestedBudgets(limits, scopes);
  // A scope it would charge, a budget that scope lies inside, or a running cap on its documents that has run out of processed bytes refuses the call before it starts, even when the call is reached through a call on another document. An image budget that has run out is left to refuse the next image charge itself, so a call that converts no image still runs.
  const meter = capped(owners, budgets.meter);
  const exhausted = meter.exhausted();
  if (exhausted !== undefined) {
    throw exhausted.error();
  }
  // A shouldStop that asks to stop refuses the call before it starts too.
  meter.poll();
  return observed(owners, () => installed({ owners, budgets: { ...budgets, meter }, kind: 'call' }, run, []));
};

/**
 * Runs one public operation on the documents `owners` names under fresh budgets.
 * Called from a running call on the same documents, it shares that call's budgets; when they count against a budget scope's budget or a running cap, it is refused before it starts once they, a budget they lie inside or a running cap they count against have run out of processed bytes, as when a callback catches the refusal and calls again; called from one on other documents, such as a callback of another document's call, it runs under its own budgets and the outer ones resume after it.
 * Inside a budget scope on any of its documents, wherever the scope is among the running operations, it charges the scope instead (see `withScope`).
 */
export const withOperation = <T>(owners: ReadonlyArray<object>, limits: OperationLimits, run: () => T): T => {
  const outer = active;
  if (outer?.kind === 'call' && owners.every(owner => outer.owners.includes(owner))) {
    // A cap on these documents opened inside the outer call since it started, or one on only the outer call's other documents, needs a meter of its own that counts against the caps on these; everything else stays shared.
    const shared = cappedFor(owners, outer);
    const meter = shared ? outer.budgets.meter : capped(owners, outer.base);
    // Only when the shared meter counts against a budget scope's budget or a running cap: otherwise a call that shares a budget which has run out starts, and is refused at its first charge.
    const exhausted = meter.exhausted();
    if (exhausted !== undefined && scoped(meter)) {
      throw exhausted.error();
    }
    return shared ? run() : installed({ owners: outer.owners, budgets: { ...outer.budgets, meter }, base: outer.base, kind: outer.kind }, run, owners);
  }
  return withinScopes(owners, limits, run);
};

/**
 * Runs `run` with a cap of `limit` processed bytes on `owners`: the meter of the running operation, and of every operation on any of `owners` started while `run` is on the stack, also counts against the cap, so that their charges together cannot pass it.
 * Only the processed bytes are capped: the operations' budgets, image budgets and images already charged are what they are without the cap.
 * When `run` returns after the cap has run out, because a callback caught a refusal, the cap's error is thrown instead of the result, also when the refusal caught was another budget's: a refused charge counts in full against every budget it reaches, the cap included.
 */
export const withCap = <T>(owners: ReadonlyArray<object>, limit: number, run: () => T): T => {
  const cap = { owners, meter: processedBytesBudget(limit) };
  caps.push(cap);
  let result: T;
  try {
    result = run();
  } finally {
    caps.pop();
  }
  // A callback that caught the cap's refusal does not turn the capped call into a success.
  if (cap.meter.used > cap.meter.limit) {
    throw cap.meter.error();
  }
  return result;
};

/** The budgets a budget scope keeps across its entries: the processed bytes, the image bytes and the source-read bytes every entry charges. */
export type HeldBudgets = Pick<OperationBudgets, 'meter' | 'images' | 'sourceReads'>;

/**
 * Runs `run` as one entry of a budget scope over `owners` that charges `held`, which the caller keeps across entries.
 * When `held`, or a budget or running cap its charges would count against, has run out of processed bytes, the entry is refused before `run` starts.
 * Inside running operations on any of its documents, every charge counts against `held` and against the budgets of the nearest such operation on each document at once, so the entry can never spend more than they have left; otherwise it charges `held` alone.
 * A public call on its documents made while `run` is on the stack charges the entry, even from a callback of a call on another document. Each entry has a set of images already charged of its own.
 */
export const withScope = <T>(owners: ReadonlyArray<object>, held: HeldBudgets, run: () => T): T => {
  const enclosing = nearestOwners(owners, () => true);
  // A joint meter lists `held` first, so that on a tie its own error is thrown, and charges it once however often it is reached, as when an entry runs inside another entry of the same scope.
  const budgets: OperationBudgets =
    enclosing.length === 0
      ? {
          meter: held.meter,
          images: held.images,
          sourceReads: held.sourceReads,
          charged: new WeakSet(),
          sourceAllowances: new WeakMap(),
        }
      : {
          meter: processedBytesBudget(Number.POSITIVE_INFINITY, [held.meter, ...enclosing.map(operation => operation.base)]),
          images: imageBytesBudget(Number.POSITIVE_INFINITY, [held.images, ...enclosing.map(operation => operation.budgets.images)]),
          sourceReads: sourceReadBytesBudget(Number.POSITIVE_INFINITY, [held.sourceReads, ...enclosing.map(operation => operation.budgets.sourceReads)]),
          charged: new WeakSet(),
          sourceAllowances: new WeakMap(),
        };
  // The entry is refused by the meter it would charge, `held` first: a cap running on a document it does not list cannot refuse it.
  const meter = capped(owners, budgets.meter);
  const exhausted = meter.exhausted();
  if (exhausted !== undefined) {
    throw exhausted.error();
  }
  meter.poll();
  heldMeters.add(held.meter);
  return installed({ owners, budgets: { ...budgets, meter }, kind: 'scope' }, run);
};

/** Runs one read of deferred work on `owners`, such as a read of a streamed save: inside a budget scope on its documents it charges the scope, and anywhere else it has fresh budgets of `limits`, even inside a call on the same documents. */
export const withRead = <T>(owners: ReadonlyArray<object>, limits: OperationLimits, run: () => T): T => withinScopes(owners, limits, run);

/** Runs one step of deferred work under `budgets`, which the caller keeps across the steps of one read. */
export const withBudgets = <T>(budgets: OperationBudgets, run: () => T): T => installed({ owners: [], budgets, kind: 'call' }, run);

/**
 * Runs each step of `produce`, deferred work on `owners`, under budgets of `limits` that the read keeps, installed only while the step runs, so that a read left unfinished holds no operation open; returning the read returns `produce` under them too.
 * A step run inside a budget scope on any of `owners`, or inside a running cap on them, also charges that scope or cap, as `withRead` does, so that the read spends no more than its own budgets and those have left; the scope throws on a tie. Once any of them has run out, a step that reads is refused before it starts, as a call is.
 */
export const readInSteps = function* <T>(produce: () => Generator<T>, owners: ReadonlyArray<object>, limits: OperationLimits): Generator<T> {
  const kept = operationBudgets(limits);
  // The budgets of the last steps run inside scopes, kept while the steps after them run inside the same scopes, as the rows of one entry do.
  let joined: { readonly scopes: ReadonlyArray<Operation>; readonly budgets: OperationBudgets } | undefined;
  const step = <R>(run: () => R, refuse: boolean): R => {
    const scopes = nearestOwners(owners, operation => operation.kind === 'scope');
    if (scopes.length > 0 && (joined?.scopes.length !== scopes.length || scopes.some((scope, index) => joined?.scopes[index] !== scope))) {
      // Listed first, the scopes' budgets throw their own errors on a tie with the read's.
      joined = {
        scopes,
        budgets: {
          meter: processedBytesBudget(Number.POSITIVE_INFINITY, [...scopes.map(scope => scope.budgets.meter), kept.meter]),
          images: imageBytesBudget(Number.POSITIVE_INFINITY, [...scopes.map(scope => scope.budgets.images), kept.images]),
          sourceReads: sourceReadBytesBudget(Number.POSITIVE_INFINITY, [...scopes.map(scope => scope.budgets.sourceReads), kept.sourceReads]),
          charged: kept.charged,
          sourceAllowances: kept.sourceAllowances,
        },
      };
    }
    const budgets = scopes.length === 0 || joined === undefined ? kept : joined.budgets;
    const meter = capped(owners, budgets.meter);
    if (refuse) {
      const exhausted = meter.exhausted();
      if (exhausted !== undefined) {
        throw exhausted.error();
      }
      meter.poll();
    }
    return observed(owners, () => installed({ owners, budgets: { ...budgets, meter }, kind: 'call' }, run, []));
  };
  const iterator = step(produce, false);
  try {
    for (;;) {
      const next = step(() => iterator.next(), true);
      if (next.done === true) {
        return;
      }
      yield next.value;
    }
  } finally {
    step(() => iterator.return(undefined), false);
  }
};

/** A meter that charges, refuses and reports the room of the running operation's meter at each use, for work that keeps one meter across steps run under different budgets. */
export const runningMeter: WorkMeter = {
  get remaining(): number {
    return currentMeter().remaining;
  },
  charge: (steps: number): void => {
    currentMeter().charge(steps);
  },
  refuse: (): never => currentMeter().refuse(),
  poll: (): void => {
    currentMeter().poll();
  },
  pollWhenDue: (pending?: number): void => {
    currentMeter().pollWhenDue(pending);
  },
};
