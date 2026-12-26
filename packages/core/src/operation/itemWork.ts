import { VALUE_WEIGHT } from '../error/workBudget.ts';

import { currentMeter, operationKey, OperationScopeError } from './operation.ts';

// Parsing charges an object once, when it is read from the file, but any number of fonts, streams, pages or operators can then name it, so what each of them does with its items costs nothing more unless the reader charges it (CWE-770).
// A reader whose work grows with an array or dictionary of the file therefore uses one of the two functions below, and most readers use both: `operationMemo` around the read, and `chargeItems` inside it.

/**
 * Charges reading `count` items of an array, or entries of a dictionary, that is parsed already to the running operation's meter, at VALUE_WEIGHT for each, the charge of parsing one, and so asks `shouldStop` as every charge does. Throws OperationScopeError outside an operation.
 * Call it before the walk, with the number of items the walk will read: `items.length`, or `size` for a dictionary. Check a length the format fixes first, such as the 4 numbers of a rectangle, so that an array of another length is refused unread and uncharged.
 * It is enough by itself where each read must see every item again. Where the result can be kept, call it inside the read `operationMemo` runs, so that only the first read of an object is charged.
 */
export const chargeItems = (count: number): void => {
  currentMeter().charge(count * VALUE_WEIGHT);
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

/** The value kept for `object`, an object as parsed, at the object revision `revision`, or else what `read` returns, which is then kept. */
export type OperationMemo<Value> = (object: WeakKey, revision: number, read: () => Value) => Value;

/**
 * A memo of what a reader makes of a parsed object, by the identity of that object, for the rest of the running operation: a second read of the same object costs one lookup, however many references reach it. `bytesOf` gives the bytes a value holds, at least 0.
 * Make one for each kind of value, once, at the top of the module. Pass the array, dictionary entries or other object the document gave, never a copy, and the document's `objectRevision`, since an edit can change what a reference inside the object resolves to. Whatever else the value depends on, such as the resources a name is looked up in, must not differ between reads of one object. Throws OperationScopeError outside an operation.
 * `read` charges its own work, with `chargeItems` or as it decodes. It runs again when it threw, when the object was parsed again after the document's cache dropped it, and when the memo has dropped the value, so its charge, not the memo, is what bounds the work. The memo does not notice an object that `read` reaches again while it runs: a reader that follows references bounds its own depth.
 * The memos of one operation together keep at most 4 MiB as counted: a value that would pass that drops every value kept before it. A kept value is held only while its object is, and none outlives the operation, or the budgets of the budget scope it runs in.
 */
export const operationMemo = <Value>(bytesOf: (value: Value) => number): OperationMemo<Value> => {
  const tables = new WeakMap<Kept, WeakMap<WeakKey, { readonly revision: number; readonly value: Value }>>();
  return (object, revision, read) => {
    const operation = operationKey();
    if (operation === undefined) {
      throw new OperationScopeError();
    }
    const known = tables.get(keptOf(operation))?.get(object);
    if (known?.revision === revision) {
      return known.value;
    }
    const value = read();
    const bytes = ENTRY_BYTES + bytesOf(value);
    // Read after `read`, which may have kept values of its own.
    let kept = keptOf(operation);
    if (kept.bytes + bytes > MEMO_BYTES) {
      kept = { bytes: 0 };
      keptBy.set(operation, kept);
    }
    kept.bytes += bytes;
    let table = tables.get(kept);
    if (table === undefined) {
      table = new WeakMap();
      tables.set(kept, table);
    }
    table.set(object, { revision, value });
    return value;
  };
};
