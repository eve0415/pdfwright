import type { LoadWarning } from '../parse/loadWarning.ts';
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

// Collects now, inside the job that runs it; an object that a WeakRef made or read in an earlier job names is then gone unless something still reaches it.
const collectNow = (): void => {
  const gc: unknown = Object.getOwnPropertyDescriptor(globalThis, 'gc')?.value;
  if (!isCollector(gc)) {
    throw new Error('the node project must expose gc');
  }
  gc();
};

// Gives the attempt the pending warnings and lets go of them, in a frame of its own, so that nothing on the caller's stack still reaches them.
const give = (report: AttemptLog, pending: Array<LoadWarning>): void => {
  for (const warning of pending.splice(0)) {
    report.warn(warning);
  }
};

describe('the keys of the warnings a load log holds for an attempt', () => {
  it.each([
    { length: 256, released: false },
    { length: 257, released: true },
  ])('holds a repeated key of $length bytes only when the log would keep it, while the attempt runs', async ({ length, released }) => {
    const pending: Array<LoadWarning> = [{ code: 'duplicate-key', detail: 'repeated', key: Uint8Array.from({ length }, (_, index) => index % 251) }];
    const key = new WeakRef(pending[0]?.key ?? new Uint8Array());
    await collect();
    const log = new LoadLog();
    const gone = log.attempt(report => {
      give(report, pending);
      collectNow();
      return key.deref() === undefined;
    });
    expect([gone, log.warnings.length]).toStrictEqual([released, 1]);
  });
});
