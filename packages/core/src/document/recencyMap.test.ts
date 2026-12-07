import fc from 'fast-check';
import { describe, expect, it, vi } from 'vitest';

import { RecencyMap } from './recencyMap.ts';

type Key = number | symbol;

const ALPHA = Symbol('alpha');
const BETA = Symbol('beta');
const KEYS: ReadonlyArray<Key> = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, ALPHA, BETA];

// The operations the object store makes on its cache of parsed objects, each entry's value being its cost: a hit makes an entry the newest; an add sets an entry, a new one as the newest and one present in its place, then evicts the oldest entries until the costs fit the budget, stopping at the entry added; a renewal makes an entry the newest and evicts as an add does; a resize changes an entry's cost in its place; a budget change applies from the next eviction.
type Command =
  | { readonly op: 'get'; readonly key: Key }
  | { readonly op: 'hit'; readonly key: Key }
  | { readonly op: 'add'; readonly key: Key; readonly cost: number }
  | { readonly op: 'renew'; readonly key: Key; readonly cost: number }
  | { readonly op: 'resize'; readonly key: Key; readonly cost: number }
  | { readonly op: 'delete'; readonly key: Key }
  | { readonly op: 'budget'; readonly budget: number };

// What one step leaves: the entries in order, oldest first, the total cost, the keys evicted by the step in order, and the value a get or a hit read.
interface Step {
  readonly entries: ReadonlyArray<readonly [Key, number]>;
  readonly total: number;
  readonly evicted: ReadonlyArray<Key>;
  readonly read: number | undefined;
}

interface Cache {
  run: (command: Command) => Step;
}

// The policy as a Map runs it, moving an entry to the end by deleting and setting it, and evicting while it iterates.
const mapCache = (initialBudget: number): Cache => {
  const map = new Map<Key, number>();
  let total = 0;
  let budget = initialBudget;
  const trim = (kept: Key, evicted: Array<Key>): void => {
    for (const [key, cost] of map) {
      if (total <= budget || key === kept) {
        return;
      }
      map.delete(key);
      total -= cost;
      evicted.push(key);
    }
  };
  return {
    run: command => {
      const evicted: Array<Key> = [];
      let read: number | undefined = undefined;
      switch (command.op) {
        case 'get':
          read = map.get(command.key);
          break;
        case 'hit':
          read = map.get(command.key);
          if (read !== undefined) {
            map.delete(command.key);
            map.set(command.key, read);
          }
          break;
        case 'add':
          total += command.cost - (map.get(command.key) ?? 0);
          map.set(command.key, command.cost);
          trim(command.key, evicted);
          break;
        case 'renew':
          total += command.cost - (map.get(command.key) ?? 0);
          map.delete(command.key);
          map.set(command.key, command.cost);
          trim(command.key, evicted);
          break;
        case 'resize': {
          const cost = map.get(command.key);
          if (cost !== undefined) {
            total += command.cost - cost;
            map.set(command.key, command.cost);
          }
          break;
        }
        case 'delete': {
          total -= map.get(command.key) ?? 0;
          map.delete(command.key);
          break;
        }
        case 'budget':
          budget = command.budget;
          break;
      }
      return { entries: [...map], total, evicted, read };
    },
  };
};

// The same policy run by a RecencyMap, evicting its oldest entry in turn, as the object store does.
const recencyCache = (initialBudget: number): Cache => {
  const map = new RecencyMap<Key, number>();
  let total = 0;
  let budget = initialBudget;
  const trim = (kept: Key, evicted: Array<Key>): void => {
    for (let oldest = map.oldest(); oldest !== undefined; oldest = map.oldest()) {
      if (total <= budget || oldest.key === kept) {
        return;
      }
      map.delete(oldest.key);
      total -= oldest.value;
      evicted.push(oldest.key);
    }
  };
  const entries = (): ReadonlyArray<readonly [Key, number]> => [...map.keys()].map(key => [key, map.get(key) ?? Number.NaN]);
  return {
    run: command => {
      const evicted: Array<Key> = [];
      let read: number | undefined = undefined;
      switch (command.op) {
        case 'get':
          read = map.get(command.key);
          break;
        case 'hit':
          read = map.get(command.key);
          if (read !== undefined) {
            map.setNewest(command.key, read);
          }
          break;
        case 'add':
          total += command.cost - (map.get(command.key) ?? 0);
          map.set(command.key, command.cost);
          trim(command.key, evicted);
          break;
        case 'renew':
          total += command.cost - (map.get(command.key) ?? 0);
          map.setNewest(command.key, command.cost);
          trim(command.key, evicted);
          break;
        case 'resize': {
          const cost = map.get(command.key);
          if (cost !== undefined) {
            total += command.cost - cost;
            map.set(command.key, command.cost);
          }
          break;
        }
        case 'delete': {
          total -= map.get(command.key) ?? 0;
          map.delete(command.key);
          break;
        }
        case 'budget':
          budget = command.budget;
          break;
      }
      return { entries: entries(), total, evicted, read };
    },
  };
};

const key = fc.constantFrom(...KEYS);
const cost = fc.integer({ min: 0, max: 40 });
const command: fc.Arbitrary<Command> = fc.oneof(
  fc.record({ op: fc.constant('get'), key }),
  { arbitrary: fc.record({ op: fc.constant('hit'), key }), weight: 4 },
  { arbitrary: fc.record({ op: fc.constant('add'), key, cost }), weight: 4 },
  fc.record({ op: fc.constant('renew'), key, cost }),
  fc.record({ op: fc.constant('resize'), key, cost }),
  fc.record({ op: fc.constant('delete'), key }),
  fc.record({ op: fc.constant('budget'), budget: fc.integer({ min: 0, max: 160 }) }),
);

// The Map entries added and deleted while a RecencyMap of `size` entries makes three of them the newest three times, and the key left oldest.
const changesOnMoves = (size: number): ReadonlyArray<number> => {
  const map = new RecencyMap<number, number>();
  for (let index = 0; index < size; index++) {
    map.set(index, index);
  }
  using set = vi.spyOn(Map.prototype, 'set');
  using deleted = vi.spyOn(Map.prototype, 'delete');
  for (let round = 0; round < 3; round++) {
    for (const index of [0, size - 1, Math.floor(size / 2)]) {
      map.setNewest(index, index + round);
    }
  }
  return [set.mock.calls.length, deleted.mock.calls.length, map.oldest()?.key ?? -1];
};

describe('RecencyMap', () => {
  it('keeps a key that is set again in its place and moves a key set as the newest to the end', () => {
    const map = new RecencyMap<string, number>();
    map.set('a', 1);
    map.set('b', 2);
    map.set('c', 3);
    map.set('a', 4);
    const kept = [...map.keys()];
    map.setNewest('a', 5);
    const moved = [...map.keys()];
    map.setNewest('c', 6);
    map.setNewest('d', 7);
    const appended = [...map.keys()];
    expect([kept, moved, appended, ['a', 'b', 'c', 'd'].map(name => map.get(name)), map.size]).toStrictEqual([
      ['a', 'b', 'c'],
      ['b', 'c', 'a'],
      ['b', 'a', 'c', 'd'],
      [5, 2, 6, 7],
      4,
    ]);
  });

  it('reads the oldest entry after deletions at the start, middle and end, and none once empty', () => {
    const map = new RecencyMap<string, number>();
    for (const [index, name] of ['a', 'b', 'c', 'd'].entries()) {
      map.set(name, index);
    }
    const deleted = [map.delete('a'), map.delete('c'), map.delete('a')];
    const oldest = map.oldest();
    const afterMiddle = [...map.keys()];
    map.delete('d');
    map.delete('b');
    expect([deleted, oldest?.key, oldest?.value, afterMiddle, map.oldest(), [...map.keys()], map.size]).toStrictEqual([
      [true, true, false],
      'b',
      1,
      ['b', 'd'],
      undefined,
      [],
      0,
    ]);
  });

  // Deleting a key and setting it again in a Map costs time that grows with the Map; setNewest only relinks the entry.
  it('adds and deletes no Map entry when it makes a present entry the newest, whatever it holds', () => {
    expect([changesOnMoves(4), changesOnMoves(20_000)]).toStrictEqual([
      [0, 0, 1],
      [0, 0, 1],
    ]);
  });

  describe('properties', () => {
    it('holds the same entries in the same order and evicts the same keys as a Map that moves an entry by deleting and setting it', () => {
      fc.assert(
        fc.property(fc.integer({ min: 0, max: 160 }), fc.array(command, { minLength: 200, maxLength: 2000 }), (budget, commands) => {
          const expected = mapCache(budget);
          const actual = recencyCache(budget);
          expect(commands.map(step => actual.run(step))).toStrictEqual(commands.map(step => expected.run(step)));
        }),
      );
    });
  });
});
