import { describe, expect, it } from 'vitest';

import { KeptResolutions } from './keptResolutions.ts';

describe('kept resolutions', () => {
  it('finds a value by its space, chain and key, and nothing for another of any of the three', () => {
    const kept = new KeptResolutions<object, object, string>(8);
    const [space, chain] = [{}, {}];
    kept.set(space, chain, '1', 'object space');
    kept.set('DeviceRGB', chain, '1', 'named space');
    kept.set(undefined, chain, '1', 'no space');
    expect([
      kept.get(space, chain, '1'),
      kept.get('DeviceRGB', chain, '1'),
      kept.get(undefined, chain, '1'),
      kept.get({}, chain, '1'),
      kept.get(space, {}, '1'),
      kept.get(space, chain, '2'),
      kept.get('DeviceGray', chain, '1'),
    ]).toStrictEqual(['object space', 'named space', 'no space', undefined, undefined, undefined, undefined]);
  });

  // A space parsed again is a new object; holding each copy strongly would keep every copy alive for the walk.
  it('holds strongly only the named spaces, however many object spaces and chains it keeps values for', () => {
    const kept = new KeptResolutions<object, object, number>(4096);
    for (let index = 0; index < 1000; index++) {
      kept.set({}, {}, '0.5', index);
      kept.set('DeviceRGB', {}, '0.5', index);
    }
    kept.set('DeviceGray', {}, '0.5', 0);
    expect(kept.strongEntries).toBe(2);
  });

  it('keeps values up to its limit and none past it until cleared', () => {
    const kept = new KeptResolutions<object, object, number>(2);
    const chain = {};
    const stored = [kept.set('A', chain, '1', 1), kept.set('B', chain, '1', 2), kept.set('C', chain, '1', 3)];
    const found = ['A', 'B', 'C'].map(space => kept.get(space, chain, '1'));
    kept.clear();
    const cleared = kept.get('A', chain, '1');
    expect([stored, found, cleared, kept.set('C', chain, '1', 3), kept.strongEntries]).toStrictEqual([
      [true, true, false],
      [1, 2, undefined],
      undefined,
      true,
      1,
    ]);
  });
});
