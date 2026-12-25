import type { PdfDirectObject } from '../../object/pdfObject.ts';

import { currentMeter } from '../../operation/operation.ts';
import { VALUE_WEIGHT } from '../../parse/parseObject.ts';

type ArrayObject = Extract<PdfDirectObject, { kind: 'array' }>;

interface Change {
  readonly prior: ArrayObject | undefined;
  readonly added: ReadonlyArray<PdfDirectObject>;
  readonly first: boolean;
  readonly replaced: ReadonlyMap<number, PdfDirectObject>;
}

const changes = new WeakMap<ArrayObject, Change>();
const lengths = new WeakMap<ArrayObject, number>();

/** Reads the length of an array without assembling any pending changes. */
export const layerArrayLength = (array: ArrayObject | undefined): number => (array === undefined ? 0 : (lengths.get(array) ?? array.items.length));

const materialize = (array: ArrayObject): Array<PdfDirectObject> => {
  const pending: Array<Change> = [];
  let base: ArrayObject | undefined = array;
  while (base !== undefined) {
    const change = changes.get(base);
    if (change === undefined) {
      break;
    }
    pending.push(change);
    base = change.prior;
  }
  const result: Array<PdfDirectObject> = [];
  const push = (items: ReadonlyArray<PdfDirectObject>): void => {
    for (const item of items) {
      result.push(item);
    }
  };
  for (const change of pending) {
    if (change.first) {
      push(change.added);
    }
  }
  push(base?.items ?? []);
  for (const change of pending.reverse()) {
    if (!change.first) {
      push(change.added);
    }
    for (const [index, value] of change.replaced) {
      result[index] = value;
    }
  }
  changes.delete(array);
  return result;
};

/** Assembles an owned array on read, so drawing a form does not copy earlier array items. */
export const layerArray = (
  prior: ArrayObject | undefined,
  added: ReadonlyArray<PdfDirectObject>,
  first = false,
  replaced: ReadonlyMap<number, PdfDirectObject> = new Map(),
): ArrayObject => {
  currentMeter().charge((added.length + replaced.size) * VALUE_WEIGHT);
  let resolved: Array<PdfDirectObject> | undefined;
  const result: ArrayObject = {
    kind: 'array',
    get items() {
      return (resolved ??= materialize(result));
    },
  };
  changes.set(result, { prior, added, first, replaced });
  lengths.set(result, layerArrayLength(prior) + added.length);
  return result;
};
