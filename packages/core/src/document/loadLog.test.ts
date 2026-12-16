import type { LoadWarning, LoadWarningCode } from '../parse/loadWarning.ts';
import type { AttemptLog } from './loadLog.ts';

import { describe, expect, it } from 'vitest';

import { LoadLog } from './loadLog.ts';

const warning = (code: LoadWarningCode, detail: string = code): LoadWarning => ({ code, detail });

const details = (log: LoadLog): Array<string> => log.warnings.map(entry => entry.detail);

// Warnings with distinct details, so that the kept ones show their order.
const logged = (count: number, code: LoadWarningCode = 'dangling-reference'): LoadLog => {
  const log = new LoadLog();
  for (let index = 0; index < count; index++) {
    log.warn(warning(code, String(index)));
  }
  return log;
};

const numbered = (count: number): Array<string> => Array.from({ length: count }, (_, index) => String(index));

describe('load log', () => {
  it.each(['dangling-reference', 'resources-missing', 'generation-mismatch', 'page-count-mismatch'] as const)(
    'records %s without making the structure tolerated',
    code => {
      const log = new LoadLog();
      log.warn(warning(code));
      expect([details(log), log.tolerated]).toStrictEqual([[code], false]);
    },
  );

  it.each(['startxref-corrected', 'duplicate-key', 'xref-reconstructed'] as const)('makes the structure tolerated for %s', code => {
    const log = new LoadLog();
    log.warn(warning(code));
    expect([details(log), log.tolerated]).toStrictEqual([[code], true]);
  });

  it('records a note without making the structure tolerated', () => {
    const log = new LoadLog();
    log.note(warning('startxref-corrected'));
    expect([details(log), log.tolerated]).toStrictEqual([['startxref-corrected'], false]);
  });

  it('discards the warnings of an attempt that throws', () => {
    const log = new LoadLog();
    log.warn(warning('dangling-reference', 'before'));
    expect(() =>
      log.attempt(({ warn }) => {
        warn(warning('startxref-corrected', 'held'));
        throw new RangeError('failed attempt');
      }),
    ).toThrow(RangeError);
    expect([details(log), log.tolerated]).toStrictEqual([['before'], false]);
  });

  it('keeps the warnings of an attempt that returns, in order after earlier ones, and logs later calls directly', () => {
    const log = new LoadLog();
    log.warn(warning('dangling-reference', 'before'));
    let retained: ((entry: LoadWarning) => void) | undefined;
    const result = log.attempt(({ warn }) => {
      retained = warn;
      warn(warning('dangling-reference', 'first'));
      warn(warning('startxref-corrected', 'second'));
      expect(details(log)).toStrictEqual(['before']);
      return 7;
    });
    retained?.(warning('dangling-reference', 'after'));
    expect([result, details(log), log.tolerated]).toStrictEqual([7, ['before', 'first', 'second', 'after'], true]);
  });

  it('applies the tolerated rule to a warning logged after an attempt returns', () => {
    const log = new LoadLog();
    let retained: ((entry: LoadWarning) => void) | undefined;
    log.attempt(({ warn }) => {
      retained = warn;
    });
    const before = log.tolerated;
    retained?.(warning('startxref-corrected', 'late'));
    expect([before, details(log), log.tolerated]).toStrictEqual([false, ['late'], true]);
  });

  it.each([
    { count: 1023, kept: 1023, truncated: [] },
    { count: 1024, kept: 1024, truncated: [] },
    { count: 1025, kept: 1024, truncated: ['1 further warnings were not kept past the first 1024'] },
    { count: 1027, kept: 1024, truncated: ['3 further warnings were not kept past the first 1024'] },
  ])('keeps the first 1,024 of $count warnings in order and counts the rest in one final warning', ({ count, kept, truncated }) => {
    const { warnings } = logged(count);
    expect([warnings.slice(0, kept).map(entry => entry.detail), warnings.slice(kept)]).toStrictEqual([
      numbered(kept),
      truncated.map(detail => ({ code: 'warnings-truncated', detail })),
    ]);
  });

  it('counts a repeated warning past the first 1,024 each time it is given', () => {
    const log = logged(1024);
    const repeated = warning('dangling-reference', 'repeated');
    log.warn(repeated);
    log.note(repeated);
    expect(log.warnings.at(-1)).toStrictEqual({ code: 'warnings-truncated', detail: '2 further warnings were not kept past the first 1024' });
  });

  it.each([
    { code: 'startxref-corrected', given: 'warn', tolerated: true },
    { code: 'dangling-reference', given: 'warn', tolerated: false },
    { code: 'startxref-corrected', given: 'note', tolerated: false },
  ] as const)('applies the tolerated rule to $code given to $given past the first 1,024', ({ code, given, tolerated }) => {
    const log = logged(1024);
    log[given](warning(code));
    expect([log.warnings.length, log.tolerated]).toStrictEqual([1025, tolerated]);
  });

  it('names every unreadable object, kept or not, in the order reported', () => {
    const log = logged(1023);
    log.warn({ code: 'recovery-unreadable-object', detail: 'kept', objectNumber: 8 });
    log.warn({ code: 'recovery-unreadable-object', detail: 'not kept', objectNumber: 5 });
    log.note({ code: 'recovery-unreadable-object', detail: 'not kept either', objectNumber: 9 });
    log.warn({ code: 'recovery-unreadable-object', detail: 'no object' });
    expect([log.unreadableObjects, log.warnings.at(-2)?.detail, log.warnings.at(-1)?.detail]).toStrictEqual([
      [8, 5, 9],
      'kept',
      '3 further warnings were not kept past the first 1024',
    ]);
  });

  // Each warning keeps its position in the log as its detail, the attempt's last being an unreadable object, so that the kept details show the order and the count of those past the first 1,024.
  it.each([
    { before: 0, held: 1024, truncated: [] },
    { before: 0, held: 1025, truncated: ['1 further warnings were not kept past the first 1024'] },
    { before: 1, held: 1024, truncated: ['1 further warnings were not kept past the first 1024'] },
    { before: 1, held: 1025, truncated: ['2 further warnings were not kept past the first 1024'] },
  ])('keeps the first 1,024 of $before earlier warnings and $held an attempt holds, and counts the rest with their effects', ({ before, held, truncated }) => {
    const log = logged(before);
    log.attempt(({ warn }) => {
      for (let index = before; index < before + held - 1; index++) {
        warn(warning('dangling-reference', String(index)));
      }
      warn({ code: 'recovery-unreadable-object', detail: String(before + held - 1), objectNumber: 4 });
    });
    expect([log.warnings.slice(0, 1024).map(entry => entry.detail), log.warnings.slice(1024), log.tolerated, log.unreadableObjects]).toStrictEqual([
      numbered(1024),
      truncated.map(detail => ({ code: 'warnings-truncated', detail })),
      true,
      [4],
    ]);
  });

  it('discards every warning of an attempt that throws, counted ones included', () => {
    const log = logged(1);
    expect(() =>
      log.attempt(({ warn }) => {
        for (let index = 0; index < 1100; index++) {
          warn({ code: 'recovery-unreadable-object', detail: 'held', objectNumber: index });
        }
        throw new RangeError('failed attempt');
      }),
    ).toThrow(RangeError);
    expect([details(log), log.tolerated, log.unreadableObjects]).toStrictEqual([['0'], false, []]);
  });

  it.each([
    { given: 'warn', held: 1024 },
    { given: 'warn', held: 1025 },
    { given: 'note', held: 1024 },
    { given: 'note', held: 1025 },
  ] as const)('leaves the structure intact for $held warnings an attempt gives to $given that tolerate nothing', ({ given, held }) => {
    const log = new LoadLog();
    log.attempt(report => {
      for (let index = 0; index < held; index++) {
        report[given](warning(given === 'warn' ? 'dangling-reference' : 'startxref-corrected', String(index)));
      }
    });
    expect([log.warnings.length, log.tolerated]).toStrictEqual([held === 1024 ? 1024 : 1025, false]);
  });

  it('keeps the notes and warnings of an attempt in the order reported, the notes leaving the structure intact', () => {
    const log = new LoadLog();
    log.warn(warning('dangling-reference', 'before'));
    log.attempt(({ warn, note }) => {
      warn(warning('dangling-reference', 'first'));
      note(warning('xref-entry-length', 'second'));
      warn(warning('generation-mismatch', 'third'));
      expect(details(log)).toStrictEqual(['before']);
    });
    expect([details(log), log.tolerated]).toStrictEqual([['before', 'first', 'second', 'third'], false]);
  });

  it('counts a note an attempt gives after 1,024 warnings rather than letting it displace one', () => {
    const log = new LoadLog();
    log.attempt(({ warn, note }) => {
      for (let index = 0; index < 1024; index++) {
        warn(warning('duplicate-key', String(index)));
      }
      note(warning('xref-entry-length', 'note'));
    });
    expect([details(log).slice(0, 1024), log.warnings.slice(1024)]).toStrictEqual([
      numbered(1024),
      [{ code: 'warnings-truncated', detail: '1 further warnings were not kept past the first 1024' }],
    ]);
  });

  it('discards the notes of an attempt that throws, and whatever its callbacks are given afterwards', () => {
    const log = logged(1);
    let retained: AttemptLog | undefined;
    expect(() =>
      log.attempt(report => {
        retained = report;
        report.note(warning('xref-entry-length', 'held note'));
        throw new RangeError('failed attempt');
      }),
    ).toThrow(RangeError);
    retained?.note(warning('xref-entry-length', 'late note'));
    retained?.warn(warning('startxref-corrected', 'late warning'));
    expect([details(log), log.tolerated]).toStrictEqual([['0'], false]);
  });

  it('logs a note given to the callback of an attempt that returned without making the structure tolerated', () => {
    const log = new LoadLog();
    let retained: AttemptLog | undefined;
    log.attempt(report => {
      retained = report;
    });
    retained?.note(warning('startxref-corrected', 'late'));
    expect([details(log), log.tolerated]).toStrictEqual([['late'], false]);
  });

  it('hands out a copy of its warnings, so that changing it leaves the log as it was', () => {
    const log = logged(1);
    const first = log.warnings;
    first.length = 0;
    first.push(warning('startxref-corrected', 'pushed'));
    expect(details(log)).toStrictEqual(['0']);
  });

  // Details one code unit within and past the limit, and with an emoji, two code units, that ends at the cut or crosses it.
  it.each([
    { label: 'at the limit', detail: 'a'.repeat(512), kept: 'a'.repeat(512) },
    { label: 'one past it', detail: `${'b'.repeat(511)}cd`, kept: `${'b'.repeat(511)}…` },
    { label: 'with a character that ends at the cut', detail: `${'e'.repeat(509)}\u{1F600}fg`, kept: `${'e'.repeat(509)}\u{1F600}…` },
    { label: 'with a character across the cut', detail: `${'h'.repeat(510)}\u{1F600}i`, kept: `${'h'.repeat(510)}…` },
  ])('keeps a detail of at most 512 code units, cut at a character boundary and marked ($label)', ({ detail, kept }) => {
    const log = new LoadLog();
    log.warn({ code: 'invalid-token', detail, offset: 3 });
    log.attempt(({ note }) => {
      note({ code: 'invalid-token', detail, offset: 4 });
    });
    expect(log.warnings).toStrictEqual([
      { code: 'invalid-token', detail: kept, offset: 3 },
      { code: 'invalid-token', detail: kept, offset: 4 },
    ]);
  });

  it.each([
    { length: 256, kept: true },
    { length: 257, kept: false },
  ])('keeps the key of a duplicate-key warning only up to 256 bytes ($length bytes)', ({ length, kept }) => {
    const key = Uint8Array.from({ length }, (_, index) => index % 251);
    const log = new LoadLog();
    log.warn({ code: 'duplicate-key', detail: 'repeated', offset: 5, objectNumber: 9, key });
    log.attempt(({ warn }) => {
      warn({ code: 'duplicate-key', detail: 'held', key });
    });
    expect(log.warnings).toStrictEqual(
      kept
        ? [
            { code: 'duplicate-key', detail: 'repeated', offset: 5, objectNumber: 9, key },
            { code: 'duplicate-key', detail: 'held', key },
          ]
        : [
            { code: 'duplicate-key', detail: 'repeated', offset: 5, objectNumber: 9 },
            { code: 'duplicate-key', detail: 'held' },
          ],
    );
  });

  it('holds the warnings of a call until it ends, keeps them in order after earlier ones when kept, and drops them, naming their objects, when dropped', () => {
    const log = new LoadLog();
    log.warn(warning('dangling-reference', 'before'));
    const kept = log.call();
    log.warn({ code: 'startxref-corrected', detail: 'first', objectNumber: 4 });
    log.note(warning('dangling-reference', 'second'));
    const held = [details(log), log.tolerated];
    const keptNames = kept('keep');
    const dropped = log.call();
    log.warn({ code: 'duplicate-key', detail: 'third', objectNumber: 7 });
    log.warn({ code: 'duplicate-key', detail: 'fourth', objectNumber: 2 });
    log.warn({ code: 'duplicate-key', detail: 'fifth', objectNumber: 7 });
    log.note(warning('dangling-reference', 'sixth'));
    const droppedNames = dropped('drop');
    expect([held, keptNames, [...droppedNames], details(log), log.tolerated]).toStrictEqual([
      [['before'], false],
      new Set(),
      [7, 2],
      ['before', 'first', 'second'],
      true,
    ]);
  });

  it('keeps the warnings of a call nested in another in the outer one, which drops them when it is dropped, and drops those of a nested call that is dropped', () => {
    const log = new LoadLog();
    const outer = log.call();
    log.warn(warning('dangling-reference', 'outer'));
    const kept = log.call();
    log.warn({ code: 'startxref-corrected', detail: 'kept', objectNumber: 3 });
    kept('keep');
    const dropped = log.call();
    log.warn(warning('dangling-reference', 'dropped'));
    dropped('drop');
    const inOuter = details(log);
    const names = outer('drop');
    const again = log.call();
    log.warn(warning('dangling-reference', 'outer again'));
    const nested = log.call();
    log.warn({ code: 'startxref-corrected', detail: 'nested again', objectNumber: 5 });
    nested('keep');
    again('keep');
    expect([inOuter, [...names], details(log), log.tolerated]).toStrictEqual([[], [3], ['outer again', 'nested again'], true]);
  });

  // Each warning keeps its position in the log as its detail, the call's last being an unreadable object, so that the kept details show the order and the count of those past the first 1,024.
  it.each([
    { before: 0, held: 1024, truncated: [] },
    { before: 0, held: 1025, truncated: ['1 further warnings were not kept past the first 1024'] },
    { before: 1, held: 1025, truncated: ['2 further warnings were not kept past the first 1024'] },
  ])('keeps the first 1,024 of $before earlier warnings and $held a call holds, and counts the rest with their effects', ({ before, held, truncated }) => {
    const log = logged(before);
    const end = log.call();
    for (let index = before; index < before + held - 1; index++) {
      log.warn(warning('dangling-reference', String(index)));
    }
    log.warn({ code: 'recovery-unreadable-object', detail: String(before + held - 1), objectNumber: 4 });
    end('keep');
    const kept = Math.min(1024, before + held);
    expect([details(log).slice(0, kept), log.warnings.slice(kept), log.unreadableObjects, log.tolerated]).toStrictEqual([
      numbered(kept),
      truncated.map(detail => ({ code: 'warnings-truncated', detail })),
      [4],
      true,
    ]);
  });
});
