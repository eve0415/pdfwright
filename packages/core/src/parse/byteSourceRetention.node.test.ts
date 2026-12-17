import type { LexContext } from './lexer.ts';
import type { LoadWarning } from './loadWarning.ts';

import { expect, it } from 'vitest';

import { processedBytesBudget } from '../error/workBudget.ts';

import { ByteSource } from './byteSource.ts';
import { DEFAULT_MAX_TOKEN_BYTES } from './lexer.ts';

const isCollector = (value: unknown): value is () => void => typeof value === 'function';

// The node project starts its workers with --expose-gc.
const collector = (): (() => void) => {
  const gc: unknown = Object.getOwnPropertyDescriptor(globalThis, 'gc')?.value;
  if (!isCollector(gc)) {
    throw new Error('the node project must expose gc');
  }
  return gc;
};

// A WeakRef keeps its target until the job that made or read it has ended, so the references are made in an earlier task than the collection that reads them.
const nextTask = async (): Promise<void> => {
  await new Promise(resolve => {
    setTimeout(resolve, 0);
  });
};

// Gives the parse the pending warnings and lets go of them, in a frame of its own, so that nothing on the caller's stack still reaches them.
const give = (context: LexContext, pending: Array<LoadWarning>): void => {
  for (const warning of pending.splice(0)) {
    context.warn(warning);
  }
};

it('lets go of the warnings of a parse past the first 1,024 and the first of their code while the parse runs', async () => {
  const pending = Array.from({ length: 1027 }, (_, index): LoadWarning => ({ code: 'malformed-name-escape', detail: String(index), offset: index }));
  // The last warning held in order, the first further one, and the two after it.
  const references = [1023, 1024, 1025, 1026].map(index => new WeakRef(pending[index] ?? {}));
  await nextTask();
  let passed = 0;
  const gone = new ByteSource(Uint8Array.of(0x20)).parseAt(
    0,
    {
      warn: () => {
        passed++;
      },
      maxTokenBytes: DEFAULT_MAX_TOKEN_BYTES,
      maxObjectBytes: Number.POSITIVE_INFINITY,
    },
    processedBytesBudget(Number.POSITIVE_INFINITY),
    (_window, _local, context) => {
      give(context, pending);
      collector()();
      return references.map(reference => reference.deref() === undefined);
    },
  );
  expect([gone, passed]).toStrictEqual([[false, false, true, true], 1027]);
});
