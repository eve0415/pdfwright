import { VALUE_WEIGHT } from '../error/workBudget.ts';

import { currentMeter, operationKey, OperationScopeError, WorkCountError } from './operation.ts';

// Parsing charges an object once, when it is read from the file, but any number of fonts, streams, pages or operators can then name it, so what each of them does with its items costs nothing more unless the reader charges it (CWE-770).
// A reader whose work grows with an array or dictionary of the file therefore uses one of the two functions below, and most readers use both: `operationMemo` around the read, and `chargeItems` inside it.

// `count`, refused unless it is a non-negative safe integer: NaN added to a total makes every later comparison with its limit false, and a negative count takes back what was counted.
const checkedCount = (count: number, what: string): number => {
  if (!Number.isSafeInteger(count) || count < 0) {
    throw new WorkCountError(count, what);
  }
  return count;
};

/**
 * Charges reading `count` items of an array, or entries of a dictionary, that is parsed already to the running operation's meter, at VALUE_WEIGHT for each, the charge of parsing one, and so asks `shouldStop` as every charge does. Throws OperationScopeError outside an operation, and WorkCountError, charging nothing, for a count that is not a non-negative safe integer.
 * Call it before the walk, with the number of items the walk will read: `items.length`, or `size` for a dictionary. Check a length the format fixes first, such as the 4 numbers of a rectangle, so that an array of another length is refused unread and uncharged.
 * It is enough by itself where each read must see every item again. Where the result can be kept, call it inside the read `operationMemo` runs, so that only the first read of an object is charged.
 */
export const chargeItems = (count: number): void => {
  currentMeter().charge(checkedCount(count, 'items to read') * VALUE_WEIGHT);
};

// The bytes the memos of one operation keep together, besides the value kept last.
const MEMO_BYTES = 4_194_304;

// What one kept value counts beside its own bytes, above the 82 bytes its entry held on Node 26.
const ENTRY_BYTES = 128;

// What the memos of one operation keep counts. The tables are kept under this object, so replacing it drops them all.
interface Kept {
  bytes: number;
}

const keptBy = new WeakMap<WeakKey, Kept>();

const keptOf = (operation: WeakKey): Kept => {
  let kept = keptBy.get(operation);
  if (kept === undefined) {
    kept = { bytes: 0 };
    keptBy.set(operation, kept);
  }
  return kept;
};

/** What the references inside an object are resolved through, such as a document's EditedObjects. Its `objectRevision` changes whenever they may resolve to something else, and says nothing about another resolver's, not even a fork's. */
export interface RevisedObjects {
  readonly objectRevision: number;
}

/** The value kept for `object`, an object as parsed, read through `objects` at their present object revision, or else what `read` returns, which is then kept. */
export type OperationMemo<Value> = (object: WeakKey, objects: RevisedObjects, read: () => Value) => Value;

/**
 * A memo of what a reader makes of a parsed object, by the identity of that object and of the objects its references are resolved through, for the rest of the running operation: a second read of the same object costs a few lookups, however many references reach it. `bytesOf` gives the bytes a value holds; for a result that is not a non-negative safe integer the call throws WorkCountError and keeps nothing.
 * Make one for each kind of value, once, at the top of the module. Pass the array, dictionary entries or other object the document gave, never a copy, and the very `objects` that `read` dereferences through, since an edit can change what a reference inside the object resolves to, and a fork shares its parsed objects with the original but not its edits. Whatever else the value depends on, such as the resources a name is looked up in, must not differ between reads of one object. Throws OperationScopeError outside an operation.
 * `read` charges its own work, with `chargeItems` or as it decodes. It runs again when it threw, when the object was parsed again after the document's cache dropped it, and when the memo has dropped the value, so its charge, not the memo, is what bounds the work. The memo does not notice an object that `read` reaches again while it runs: a reader that follows references bounds its own depth.
 * A kept value is returned without dereferencing anything, so what records the objects a read reaches, as a font's ReadSet and `ObjectStore.watch` do, does not see those the value was made from: where they must be recorded, keep only values made without following a reference.
 * The memos of one operation together keep at most 4 MiB as counted: a value that would pass that drops every value kept before it. A kept value is held only while its object and its `objects` are, neither of which the memo holds, and none outlives the operation, or the budgets of the budget scope it runs in.
 */
export const operationMemo = <Value>(bytesOf: (value: Value) => number): OperationMemo<Value> => {
  // By the resolver and then by the object, both held weakly, so that a dropped fork is not kept for the rest of the operation.
  const tables = new WeakMap<Kept, WeakMap<RevisedObjects, WeakMap<WeakKey, { readonly revision: number; readonly value: Value }>>>();
  return (object, objects, read) => {
    const operation = operationKey();
    if (operation === undefined) {
      throw new OperationScopeError();
    }
    // Taken before `read`, so that a value is never kept at the revision of an edit made while it was read.
    const revision = objects.objectRevision;
    const known = tables.get(keptOf(operation))?.get(objects)?.get(object);
    if (known?.revision === revision) {
      return known.value;
    }
    const value = read();
    const bytes = ENTRY_BYTES + checkedCount(bytesOf(value), 'the bytes of a kept value');
    // Read after `read`, which may have kept values of its own.
    let kept = keptOf(operation);
    if (kept.bytes + bytes > MEMO_BYTES) {
      kept = { bytes: 0 };
      keptBy.set(operation, kept);
    }
    kept.bytes += bytes;
    let byResolver = tables.get(kept);
    if (byResolver === undefined) {
      byResolver = new WeakMap();
      tables.set(kept, byResolver);
    }
    let table = byResolver.get(objects);
    if (table === undefined) {
      table = new WeakMap();
      byResolver.set(objects, table);
    }
    table.set(object, { revision, value });
    return value;
  };
};
