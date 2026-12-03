import { describe, expect, it, vi } from 'vitest';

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
  it('holds the object spaces and chains it keeps values for only as weak keys', () => {
    const kept = new KeptResolutions<object, object, number>(8);
    const [space, chain] = [{}, {}];
    using weak = vi.spyOn(WeakMap.prototype, 'set');
    using strong = vi.spyOn(Map.prototype, 'set');
    kept.set(space, chain, '0.5', 1);
    kept.set('DeviceRGB', chain, '0.5', 2);
    const weakKeys = weak.mock.calls.map(([key]) => key);
    const strongKeys = strong.mock.calls.map(([key]: ReadonlyArray<unknown>) => key);
    expect([weakKeys.filter(key => key === space).length, weakKeys.filter(key => key === chain).length, strongKeys]).toStrictEqual([
      1,
      2,
      ['0.5', 'DeviceRGB', '0.5'],
    ]);
  });

  it('keeps values up to its limit and none past it until cleared', () => {
    const kept = new KeptResolutions<object, object, number>(2);
    const chain = {};
    const stored = [kept.set('A', chain, '1', 1), kept.set('B', chain, '1', 2), kept.set('C', chain, '1', 3)];
    const found = ['A', 'B', 'C'].map(space => kept.get(space, chain, '1'));
    kept.clear();
    const cleared = kept.get('A', chain, '1');
    expect([stored, found, cleared, kept.set('C', chain, '1', 3)]).toStrictEqual([[true, true, false], [1, 2, undefined], undefined, true]);
  });
});
