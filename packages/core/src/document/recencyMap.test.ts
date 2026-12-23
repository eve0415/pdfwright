import * as fc from 'fast-check';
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

// What one step leaves: the entries in order, oldest first, the total cost, the keys evicted by the step in order, the value a get or a hit read, and what is wrong with the links of the values in the list and of those that left it.
interface Step {
  readonly entries: ReadonlyArray<readonly [Key, number]>;
  readonly total: number;
  readonly evicted: ReadonlyArray<Key>;
  readonly read: number | undefined;
  readonly faults: ReadonlyArray<string>;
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
      return { entries: [...map], total, evicted, read, faults: [] };
    },
  };
};

// A cached value as the object store keeps one: its key, its cost and its links.
interface Entry {
  readonly key: Key;
  readonly cost: number;
  older: Entry | undefined;
  newer: Entry | undefined;
}

const entryOf = (key: Key, cost: number): Entry => ({ key, cost, older: undefined, newer: undefined });

// The same policy run by a RecencyMap, as the object store runs it: a hit passes the value already held, an add, a renewal and a resize pass a new value, and an eviction removes the oldest value in turn.
const recencyCache = (initialBudget: number): Cache => {
  const map = new RecencyMap<Key, Entry>(entry => entry.key);
  let total = 0;
  let budget = initialBudget;
  const faults: Array<string> = [];
  // A value that left the list, replaced, deleted or evicted, must hold no link.
  const left = (entry: Entry | undefined): void => {
    if (entry !== undefined && entry !== map.get(entry.key) && (entry.older !== undefined || entry.newer !== undefined)) {
      faults.push(`${String(entry.key)} left the list still linked`);
    }
  };
  const trim = (kept: Key, evicted: Array<Key>): void => {
    for (let oldest = map.oldest(); oldest !== undefined; oldest = map.oldest()) {
      if (total <= budget || oldest.key === kept) {
        return;
      }
      map.delete(oldest.key);
      total -= oldest.cost;
      evicted.push(oldest.key);
      left(oldest);
    }
  };
  // Walks the list through each value's newer link, checking that its older link names the value before it and that the map holds it under its key, at most once per key so that a cycle ends the walk.
  const walk = (): void => {
    let before: Entry | undefined = undefined;
    let steps = 0;
    for (let entry = map.oldest(); entry !== undefined && steps <= KEYS.length; entry = entry.newer) {
      if (entry.older !== before) {
        faults.push(`${String(entry.key)} has a wrong older link`);
      }
      if (map.get(entry.key) !== entry) {
        faults.push(`${String(entry.key)} is linked but not held`);
      }
      before = entry;
      steps++;
    }
    if (steps > KEYS.length) {
      faults.push('the list has a cycle');
    }
  };
  const entries = (): ReadonlyArray<readonly [Key, number]> => [...map.keys()].map(key => [key, map.get(key)?.cost ?? Number.NaN]);
  return {
    run: command => {
      const evicted: Array<Key> = [];
      let read: number | undefined = undefined;
      const previous = 'key' in command ? map.get(command.key) : undefined;
      switch (command.op) {
        case 'get':
          read = map.get(command.key)?.cost;
          break;
        case 'hit':
          read = previous?.cost;
          if (previous !== undefined) {
            map.setNewest(previous);
          }
          break;
        case 'add':
          total += command.cost - (previous?.cost ?? 0);
          map.set(entryOf(command.key, command.cost));
          trim(command.key, evicted);
          break;
        case 'renew':
          total += command.cost - (previous?.cost ?? 0);
          map.setNewest(entryOf(command.key, command.cost));
          trim(command.key, evicted);
          break;
        case 'resize':
          if (previous !== undefined) {
            total += command.cost - previous.cost;
            map.set(entryOf(command.key, command.cost));
          }
          break;
        case 'delete':
          total -= previous?.cost ?? 0;
          map.delete(command.key);
          break;
        case 'budget':
          budget = command.budget;
          break;
      }
      left(previous);
      walk();
      return { entries: entries(), total, evicted, read, faults: faults.splice(0) };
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

// A value whose links count every read and write of them in `counter`.
interface Counted {
  readonly key: number;
  older: Counted | undefined;
  newer: Counted | undefined;
}

const countedOf = (key: number, counter: { links: number }): Counted => {
  let older: Counted | undefined = undefined;
  let newer: Counted | undefined = undefined;
  return {
    key,
    get older(): Counted | undefined {
      counter.links++;
      return older;
    },
    set older(value: Counted | undefined) {
      counter.links++;
      older = value;
    },
    get newer(): Counted | undefined {
      counter.links++;
      return newer;
    },
    set newer(value: Counted | undefined) {
      counter.links++;
      newer = value;
    },
  };
};

// The work a RecencyMap of `size` values does to make the first, the last and the middle one the newest, three times over: the reads and writes of links, the Map entries set, deleted or cleared, the iterations of a Map and of the list's keys, and the key left oldest.
const workOnMoves = (size: number): ReadonlyArray<number> => {
  const counter = { links: 0 };
  const values = Array.from({ length: size }, (_, index) => countedOf(index, counter));
  const map = new RecencyMap<number, Counted>(value => value.key);
  for (const value of values) {
    map.set(value);
  }
  const moved = [0, size - 1, Math.floor(size / 2)].flatMap(index => values.slice(index, index + 1));
  counter.links = 0;
  using set = vi.spyOn(Map.prototype, 'set');
  using deleted = vi.spyOn(Map.prototype, 'delete');
  using cleared = vi.spyOn(Map.prototype, 'clear');
  using iterated = vi.spyOn(Map.prototype, Symbol.iterator);
  using mapKeys = vi.spyOn(Map.prototype, 'keys');
  using mapValues = vi.spyOn(Map.prototype, 'values');
  using mapEntries = vi.spyOn(Map.prototype, 'entries');
  using mapForEach = vi.spyOn(Map.prototype, 'forEach');
  using listKeys = vi.spyOn(RecencyMap.prototype, 'keys');
  for (let round = 0; round < 3; round++) {
    for (const value of moved) {
      map.setNewest(value);
    }
  }
  const links = counter.links;
  const mutations = [set, deleted, cleared].reduce((sum, spy) => sum + spy.mock.calls.length, 0);
  const iterations = [iterated, mapKeys, mapValues, mapEntries, mapForEach, listKeys].reduce((sum, spy) => sum + spy.mock.calls.length, 0);
  return [links, mutations, iterations, map.oldest()?.key ?? -1];
};

// A value under a name, for tests that read the order of names.
interface Named {
  readonly name: string;
  readonly value: number;
  older: Named | undefined;
  newer: Named | undefined;
}

const namedOf = (name: string, value: number): Named => ({ name, value, older: undefined, newer: undefined });

const namedMap = (): RecencyMap<string, Named> => new RecencyMap<string, Named>(named => named.name);

describe('RecencyMap', () => {
  it('keeps a key that is set again in its place and moves a key set as the newest to the end, unlinking each value it replaces', () => {
    const map = namedMap();
    const [a, b, c, a2, a3, c2, d] = [namedOf('a', 1), namedOf('b', 2), namedOf('c', 3), namedOf('a', 4), namedOf('a', 5), namedOf('c', 6), namedOf('d', 7)];
    map.set(a);
    map.set(b);
    map.set(c);
    map.set(a2);
    const kept = [...map.keys()];
    map.setNewest(a3);
    const moved = [...map.keys()];
    map.setNewest(c2);
    map.setNewest(d);
    map.setNewest(d);
    map.set(b);
    const appended = [...map.keys()];
    const replaced = [a, a2, c].map(value => [value.older, value.newer]);
    expect([kept, moved, appended, ['a', 'b', 'c', 'd'].map(name => map.get(name)?.value), replaced]).toStrictEqual([
      ['a', 'b', 'c'],
      ['b', 'c', 'a'],
      ['b', 'a', 'c', 'd'],
      [5, 2, 6, 7],
      [
        [undefined, undefined],
        [undefined, undefined],
        [undefined, undefined],
      ],
    ]);
  });

  it('reads the oldest value after deletions at the start, middle and end, and none once empty, unlinking each value it deletes', () => {
    const map = namedMap();
    const values = ['a', 'b', 'c', 'd'].map((name, index) => namedOf(name, index));
    for (const value of values) {
      map.set(value);
    }
    const deleted = [map.delete('a'), map.delete('c'), map.delete('a')];
    const oldest = map.oldest();
    const afterMiddle = [...map.keys()];
    map.delete('d');
    map.delete('b');
    expect([deleted, oldest?.name, oldest?.value, afterMiddle, map.oldest(), [...map.keys()], values.map(value => [value.older, value.newer])]).toStrictEqual([
      [true, true, false],
      'b',
      1,
      ['b', 'd'],
      undefined,
      [],
      values.map(() => [undefined, undefined]),
    ]);
  });

  // Deleting a key and setting it again in a Map costs time that grows with the Map, and so does finding a value by walking the list; setNewest only relinks the value.
  it('does the same constant work to make a present value the newest, whatever it holds', () => {
    // Each move reads and writes at most nine links: those of the value, of its two neighbours and of the newest value.
    expect([workOnMoves(4), workOnMoves(20_000)]).toStrictEqual([
      [80, 0, 0, 1],
      [80, 0, 0, 1],
    ]);
  });

  describe('properties', () => {
    it('holds the same entries in the same order and evicts the same keys as a Map that moves an entry by deleting and setting it, and unlinks every value that leaves it', async () => {
      await fc.assert(
        fc.property(fc.integer({ min: 0, max: 160 }), fc.array(command, { minLength: 200, maxLength: 2000 }), (budget, commands) => {
          const expected = mapCache(budget);
          const actual = recencyCache(budget);
          expect(commands.map(step => actual.run(step))).toStrictEqual(commands.map(step => expected.run(step)));
        }),
      );
    });
  });
});
