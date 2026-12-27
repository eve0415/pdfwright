import { UnsupportedFeatureError } from '@pdfwright/core';
import { describe, expect, it } from 'vitest';

import { skipLog } from './skippedNativeContent.ts';

describe('skip log', () => {
  it('reports one entry per kind with its count and lowest offset, ordered by that offset', () => {
    const log = skipLog('skip');
    log.skip('text', 40, 'text');
    log.skip('guide', 10, 'guide');
    log.skip('text', 20, 'text');
    log.skip('emptied-group', 5, 'group');
    expect(log.report()).toStrictEqual([
      { kind: 'emptied-group', count: 1, firstOffset: 5 },
      { kind: 'guide', count: 1, firstOffset: 10 },
      { kind: 'text', count: 2, firstOffset: 20 },
    ]);
  });

  // The text counted before the mark keeps its count and offset, and the kinds first counted after the mark disappear rather than staying with a count of 0.
  it('forgets exactly what was counted after a mark', () => {
    const log = skipLog('skip');
    const start = log.mark();
    log.skip('text', 30, 'text');
    const mark = log.mark();
    log.skip('text', 10, 'text');
    log.skip('guide', 40, 'guide');
    log.rollback(mark);
    expect(log.report()).toStrictEqual([{ kind: 'text', count: 1, firstOffset: 30 }]);
    log.rollback(mark);
    expect(log.report()).toStrictEqual([{ kind: 'text', count: 1, firstOffset: 30 }]);
    log.rollback(start);
    expect(log.report()).toStrictEqual([]);
    // The position tells that nothing has been counted since it was taken.
    expect(log.mark()).toBe(start);
    log.skip('text', 30, 'text');
    expect(log.mark()).not.toBe(start);
  });

  it('refuses every kind but an emptied group when content is refused, naming the kind in the reason', () => {
    const log = skipLog('refuse');
    let error: unknown;
    try {
      log.skip('plugin-art', 7, 'plugin art');
    } catch (error_: unknown) {
      error = error_;
    }
    expect(error).toBeInstanceOf(UnsupportedFeatureError);
    expect(error).toMatchObject({ illustratorReason: 'native-plugin-art' });
    expect(error).toHaveProperty('message', expect.stringMatching(/native byte 7$/u));
    expect(() => {
      log.refuse('hidden-object', 8, 'hidden object');
    }).toThrow(UnsupportedFeatureError);
    log.skip('emptied-group', 9, 'group');
    expect(log.report()).toStrictEqual([{ kind: 'emptied-group', count: 1, firstOffset: 9 }]);
  });

  it('lets refuse pass when content is skipped', () => {
    const log = skipLog('skip');
    log.refuse('text', 3, 'text');
    expect(log.report()).toStrictEqual([]);
  });
});
