import type { AttemptLog } from './loadLog.ts';

import { describe, expect, it } from 'vitest';

import { LoadLog } from './loadLog.ts';

const isCollector = (value: unknown): value is () => void => typeof value === 'function';

// The node project starts its workers with --expose-gc.
const collect = async (): Promise<void> => {
  const gc: unknown = Object.getOwnPropertyDescriptor(globalThis, 'gc')?.value;
  if (!isCollector(gc)) {
    throw new Error('the node project must expose gc');
  }
  // A WeakRef keeps its target until the job that made or read it has ended, so each collection runs in a later task.
  for (let pass = 0; pass < 5; pass += 1) {
    await new Promise(resolve => {
      setTimeout(resolve, 0);
    });
    gc();
  }
};

// A log that already keeps 1,024 warnings, so that every warning an attempt gives is counted rather than kept.
const fullLog = (): LoadLog => {
  const log = new LoadLog();
  for (let index = 0; index < 1024; index++) {
    log.warn({ code: 'dangling-reference', detail: String(index) });
  }
  return log;
};

describe('the warnings a load log holds for an attempt', () => {
  it.each(['returns', 'throws'] as const)(
    'lets go of them, and of any given to its callbacks later, once the attempt %s, while its callbacks stay reachable',
    async outcome => {
      const log = fullLog();
      let retained: AttemptLog | undefined;
      // Only weak references to the warnings leave this function, as when the object store of a chain read keeps the attempt's callbacks for later reads.
      const given = (): Array<WeakRef<object>> => {
        const warnings = [
          { code: 'duplicate-key', detail: 'warned' },
          { code: 'xref-entry-length', detail: 'noted' },
          { code: 'duplicate-key', detail: 'given later' },
        ] as const;
        try {
          log.attempt(report => {
            retained = report;
            report.warn(warnings[0]);
            report.note(warnings[1]);
            if (outcome === 'throws') {
              throw new RangeError('failed attempt');
            }
          });
        } catch (error: unknown) {
          if (!(error instanceof RangeError)) {
            throw error;
          }
        }
        retained?.warn(warnings[2]);
        return warnings.map(warning => new WeakRef(warning));
      };
      const references = given();
      await collect();
      expect([references.map(reference => reference.deref()), typeof retained?.warn, log.warnings.length]).toStrictEqual([
        [undefined, undefined, undefined],
        'function',
        outcome === 'returns' ? 1025 : 1024,
      ]);
    },
  );
});
