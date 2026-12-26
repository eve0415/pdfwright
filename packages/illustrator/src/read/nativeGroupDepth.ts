import type { Item } from '../model/illustratorDocument.ts';

import { IllustratorResourceLimitError } from '../error/illustratorResourceLimitError.ts';
import { GROUP_NESTING_LIMIT } from '../model/documentLimits.ts';

const groupDepthError = (offset: number | undefined): IllustratorResourceLimitError => {
  const at = offset === undefined ? '' : ` at native byte ${String(offset)}`;
  return new IllustratorResourceLimitError('native-group-depth', `native group nesting exceeds ${String(GROUP_NESTING_LIMIT)} levels${at}`, offset);
};

// Depth counts the groups and clipping groups around a run of items, as validateDocument counts them, so the reader accepts every nesting the writer can produce and stops hostile nesting before the call stack runs out.
export const checkDepth = (offset: number, depth: number): void => {
  if (depth > GROUP_NESTING_LIMIT) {
    throw groupDepthError(offset);
  }
};

// A clipping group's opacity can add a model level after its native items have been read.
export const checkModelDepth = (items: ReadonlyArray<Item<Uint8Array>>, offsets: WeakMap<Item<Uint8Array>, number>, depth: number): void => {
  for (const item of items) {
    if (item.kind === 'group' || item.kind === 'clipGroup') {
      if (depth === GROUP_NESTING_LIMIT) {
        throw groupDepthError(offsets.get(item));
      }
      checkModelDepth(item.items, offsets, depth + 1);
    }
  }
};
