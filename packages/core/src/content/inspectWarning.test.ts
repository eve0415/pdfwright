import { describe, expect, it, vi } from 'vitest';

import { InspectWarnings, PageWarnings } from './inspectWarning.ts';

describe('page warnings', () => {
  it('compares the full details of warnings that look equal after shortening', () => {
    const warnings = new PageWarnings('distinct', 2);
    const prefix = 'a'.repeat(511);
    warnings.add('unknown-operator', `${prefix}xx`);
    warnings.add('unknown-operator', `${prefix}yy`);
    warnings.add('unknown-operator', `${prefix}xx`);
    warnings.add('unknown-operator', `${prefix}zz`);
    expect(warnings.result()).toStrictEqual([
      { code: 'unknown-operator', detail: `${prefix}…` },
      { code: 'unknown-operator', detail: `${prefix}…` },
      { code: 'warnings-truncated', detail: '1 further warnings were not kept past the first 1024' },
    ]);
  });

  it('orders distinct warnings by their first report in the earliest phase', () => {
    const warnings = new PageWarnings('distinct', 3);
    warnings.add('unknown-operator', 'same detail', 1);
    warnings.add('bad-operands', 'same detail');
    warnings.add('unknown-operator', 'same detail');
    warnings.add('unknown-operator', 'different detail', 1);
    warnings.add('bad-operands', 'same detail', 2);
    expect(warnings.result()).toStrictEqual([
      { code: 'bad-operands', detail: 'same detail' },
      { code: 'unknown-operator', detail: 'same detail' },
      { code: 'unknown-operator', detail: 'different detail' },
    ]);
  });

  it('moves a distinct warning ahead of later-phase reports when it is reported in an earlier phase', () => {
    const warnings = new PageWarnings('distinct');
    warnings.add('bad-operands', 'b', 1);
    warnings.add('unknown-operator', 'a', 1);
    warnings.add('unknown-operator', 'a', 0);
    expect(warnings.result()).toStrictEqual([
      { code: 'unknown-operator', detail: 'a' },
      { code: 'bad-operands', detail: 'b' },
    ]);
  });

  it('keeps the first report when a distinct warning is repeated in the same phase', () => {
    const warnings = new PageWarnings('distinct');
    warnings.add('bad-operands', 'b', 1);
    warnings.add('bad-operands', 'a', 1);
    warnings.add('bad-operands', 'b', 1);
    expect(warnings.result()).toStrictEqual([
      { code: 'bad-operands', detail: 'b' },
      { code: 'bad-operands', detail: 'a' },
    ]);
  });

  it('shares shortened tails and keeps no key or tail for an omitted warning', () => {
    const warnings = new PageWarnings('with-repeats', 3);
    const ending = `${'a'.repeat(383)}${'z'.repeat(20)}`;
    const first = 'b'.repeat(128) + ending;
    const second = 'c'.repeat(128) + ending;
    const omitted = 'd'.repeat(128) + 'e'.repeat(403);
    const insertions = (() => {
      using set = vi.spyOn(Map.prototype, 'set');
      warnings.add('bad-operands', first);
      warnings.add('bad-operands', second);
      warnings.add('bad-operands', first);
      warnings.add('bad-operands', 'short');
      warnings.add('bad-operands', omitted);
      return set.mock.calls.map(([key]: ReadonlyArray<unknown>) => key).filter(key => typeof key === 'string' && (key.length > 128 || key === 'short'));
    })();
    expect(insertions).toStrictEqual([`${'a'.repeat(383)}…`, first, second, 'short']);
    expect(warnings.result()).toStrictEqual([
      { code: 'bad-operands', detail: `${first.slice(0, 511)}…` },
      { code: 'bad-operands', detail: `${second.slice(0, 511)}…` },
      { code: 'bad-operands', detail: 'short' },
      { code: 'warnings-truncated', detail: '2 further warnings were not kept past the first 1024' },
    ]);
  });

  it('shares a kept warning between repeated reports', () => {
    const warnings = new PageWarnings('with-repeats');
    warnings.add('unknown-operator', 'first');
    warnings.add('unknown-operator', 'second');
    warnings.add('unknown-operator', 'first');
    const result = warnings.result();
    expect(result).toStrictEqual([
      { code: 'unknown-operator', detail: 'first' },
      { code: 'unknown-operator', detail: 'second' },
      { code: 'unknown-operator', detail: 'first' },
    ]);
    expect(Object.is(result[0], result[2])).toBe(true);
    expect(Object.is(result[1], result[2])).toBe(false);
  });
});

describe('reasons of warnings', () => {
  it('keeps the reason given with a warning and adds no reason key to a warning given none', () => {
    const kept = new InspectWarnings();
    kept.add('content-unreadable', 'a', 'xref-entry-offset');
    kept.add('content-unreadable', 'b');
    expect(kept.kept).toStrictEqual([
      { code: 'content-unreadable', detail: 'a', reason: 'xref-entry-offset' },
      { code: 'content-unreadable', detail: 'b' },
    ]);
  });

  it.each([['distinct'], ['with-repeats']] as const)('keeps the reason of the first report of a page warning, %s', mode => {
    const warnings = new PageWarnings(mode);
    warnings.add('content-unreadable', 'a', 0, 'stream-data');
    warnings.add('content-unreadable', 'b');
    warnings.add('content-unreadable', 'a', 0, 'stream-filter');
    warnings.add('content-unreadable', 'c', 1, 'stream-filter');
    const first = { code: 'content-unreadable', detail: 'a', reason: 'stream-data' };
    expect(warnings.result()).toStrictEqual([
      first,
      { code: 'content-unreadable', detail: 'b' },
      ...(mode === 'with-repeats' ? [first] : []),
      { code: 'content-unreadable', detail: 'c', reason: 'stream-filter' },
    ]);
  });
});
