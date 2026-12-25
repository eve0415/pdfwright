import { describe, expect, it } from 'vitest';

import { HeldBytes } from '../../operation/heldBytes.ts';

import { DEFAULT_FONT_PROGRAM_BYTES, FontPrograms } from './fontPrograms.ts';

// Which of `keys` a store keeps, and the bytes it counts for.
interface Contents {
  readonly kept: ReadonlyArray<string>;
  readonly size: number;
}

const contents = (store: FontPrograms<string>, keys: ReadonlyArray<string>): Contents => ({
  kept: keys.filter(key => store.bytesOf(key) !== undefined),
  size: store.size,
});

describe('FontPrograms', () => {
  it('holds 25,165,824 bytes by default, keeping a value counted that much and refusing one counted a byte more', () => {
    expect(DEFAULT_FONT_PROGRAM_BYTES).toBe(25_165_824);
    const store = new FontPrograms<string>();
    expect(store.maxBytes).toBe(25_165_824);
    expect(store.add('past', 'P', 25_165_825, false)).toBe(false);
    expect(store.add('at', 'A', 25_165_824, false)).toBe(true);
    expect(contents(store, ['past', 'at'])).toStrictEqual({ kept: ['at'], size: 25_165_824 });
  });

  it('keeps values that fill the bound exactly and drops the least recently used for one byte more', () => {
    const store = new FontPrograms<string>(100);
    expect(store.add('a', 'A', 40, false)).toBe(true);
    expect(store.add('b', 'B', 30, false)).toBe(true);
    expect(store.add('c', 'C', 30, false)).toBe(true);
    expect(contents(store, ['a', 'b', 'c'])).toStrictEqual({ kept: ['a', 'b', 'c'], size: 100 });
    // A get makes `a` the most recently used, so `b`, used least recently, is dropped for `d`, and only `b`, though dropping `c` would have made room too.
    expect(store.get('a')).toBe('A');
    expect(store.add('d', 'D', 1, false)).toBe(true);
    expect(contents(store, ['a', 'b', 'c', 'd'])).toStrictEqual({ kept: ['a', 'c', 'd'], size: 71 });
    expect(store.get('b')).toBeUndefined();
  });

  it('keeps a value as large as the bound, and not one a byte larger, dropping nothing for it', () => {
    const store = new FontPrograms<string>(100);
    store.add('a', 'A', 10, false);
    expect(store.add('big', 'B', 101, false)).toBe(false);
    expect(contents(store, ['a', 'big'])).toStrictEqual({ kept: ['a'], size: 10 });
    expect(store.add('big', 'B', 100, false)).toBe(true);
    expect(contents(store, ['a', 'big'])).toStrictEqual({ kept: ['big'], size: 100 });
  });

  it('never drops a pinned value, and refuses a value that does not fit beside the pinned ones without dropping anything', () => {
    const store = new FontPrograms<string>(100);
    expect(store.add('p', 'P', 60, true)).toBe(true);
    expect(store.add('a', 'A', 30, false)).toBe(true);
    expect(store.pinnedSize).toBe(60);
    // 40 fits beside the pinned 60 once `a` is dropped; 41 does not, and `a` stays.
    expect(store.add('b', 'B', 41, false)).toBe(false);
    expect(contents(store, ['p', 'a', 'b'])).toStrictEqual({ kept: ['p', 'a'], size: 90 });
    expect(store.add('b', 'B', 40, false)).toBe(true);
    expect(contents(store, ['p', 'a', 'b'])).toStrictEqual({ kept: ['p', 'b'], size: 100 });
    // A pinned value is refused like any other when the pinned ones leave no room for it.
    expect(store.add('q', 'Q', 41, true)).toBe(false);
    expect(store.add('q', 'Q', 40, true)).toBe(true);
    expect(contents(store, ['p', 'b', 'q'])).toStrictEqual({ kept: ['p', 'q'], size: 100 });
    expect(store.pinnedSize).toBe(100);
  });

  it('keys a Uint8Array by identity', () => {
    const store = new FontPrograms<string>(100);
    const program = Uint8Array.of(1, 2, 3);
    store.add(program, 'P', 10, true);
    expect(store.get(program)).toBe('P');
    expect(store.get(Uint8Array.of(1, 2, 3))).toBeUndefined();
  });

  it('gives the bytes of the buffer a view lies in until a value is pinned under a view of that buffer, and not for an unpinned value or a refused one', () => {
    const store = new FontPrograms<string>(100);
    const buffer = new ArrayBuffer(64);
    const first = new Uint8Array(buffer, 8, 4);
    const second = new Uint8Array(buffer, 32, 4);
    const before = store.bufferBytes(second);
    store.add(first, 'U', 10, false);
    const unpinned = store.bufferBytes(second);
    store.add(new Uint8Array(buffer, 16, 4), 'R', 101, true);
    const refused = store.bufferBytes(second);
    store.add(first, 'P', 10, true);
    expect([before, unpinned, refused, store.bufferBytes(second), store.bufferBytes(new Uint8Array(64))]).toStrictEqual([64, 64, 64, 0, 64]);
  });

  it('grows a value up to the bound, dropping other unpinned values least recently used first, and refuses a byte more', () => {
    const store = new FontPrograms<string>(100);
    store.add('p', 'P', 20, true);
    store.add('a', 'A', 20, false);
    store.add('b', 'B', 20, false);
    store.add('c', 'C', 20, false);
    // Growing `c` by 40 drops `a`, the least recently used, and no more than it needs: `b` stays.
    expect(store.grow('c', 40)).toBe(true);
    expect(contents(store, ['p', 'a', 'b', 'c'])).toStrictEqual({ kept: ['p', 'b', 'c'], size: 100 });
    expect(store.bytesOf('c')).toBe(60);
    // `c` can grow by 20 more beside the pinned 20, once `b` is dropped, and not by 21.
    expect(store.grow('c', 21)).toBe(false);
    expect(contents(store, ['p', 'b', 'c'])).toStrictEqual({ kept: ['p', 'b', 'c'], size: 100 });
    expect(store.grow('c', 20)).toBe(true);
    expect(contents(store, ['p', 'b', 'c'])).toStrictEqual({ kept: ['p', 'c'], size: 100 });
    expect(store.grow('missing', 0)).toBe(false);
  });

  it('grows a pinned value only while the pinned values fit, dropping unpinned ones for it', () => {
    const store = new FontPrograms<string>(100);
    store.add('p', 'P', 50, true);
    store.add('a', 'A', 50, false);
    expect(store.grow('p', 51)).toBe(false);
    expect(contents(store, ['p', 'a'])).toStrictEqual({ kept: ['p', 'a'], size: 100 });
    expect(store.grow('p', 50)).toBe(true);
    expect(contents(store, ['p', 'a'])).toStrictEqual({ kept: ['p'], size: 100 });
    expect(store.pinnedSize).toBe(100);
  });

  it('replaces a value added again under its key', () => {
    const store = new FontPrograms<string>(100);
    store.add('a', 'A', 60, false);
    expect(store.add('a', 'A2', 70, false)).toBe(true);
    expect(store.get('a')).toBe('A2');
    expect(store.size).toBe(70);
  });

  it('keeps the value under a key when a value added again under it does not fit beside the pinned values, and replaces it when it fits', () => {
    const store = new FontPrograms<string>(100);
    store.add('p', 'P', 50, true);
    store.add('a', 'A', 30, false);
    // 51 bytes do not fit beside the pinned 50, so `a` keeps its value; 50 fit once `a`'s own 30 are given back.
    expect(store.add('a', 'A2', 51, false)).toBe(false);
    expect([store.get('a'), store.size, store.pinnedSize]).toStrictEqual(['A', 80, 50]);
    expect(store.add('a', 'A3', 50, false)).toBe(true);
    expect([store.get('a'), store.size, store.pinnedSize]).toStrictEqual(['A3', 100, 50]);
  });

  it('gives back the pinned bytes of a pinned value added again under its key before deciding whether the new value fits', () => {
    const store = new FontPrograms<string>(100);
    store.add('p', 'P', 60, true);
    // 100 fit once the 60 pinned under the same key are given back; 101 do not, and the value stays.
    expect(store.add('p', 'P2', 101, true)).toBe(false);
    expect([store.get('p'), store.pinnedSize]).toStrictEqual(['P', 60]);
    expect(store.add('p', 'P3', 100, true)).toBe(true);
    expect([store.get('p'), store.size, store.pinnedSize]).toStrictEqual(['P3', 100, 100]);
  });

  it('counts a value added again under its key at its new bytes alone when both would fit', () => {
    // 50 and 20 fit together in 100, so only replacing the first value, not making room, leaves 20 counted.
    const store = new FontPrograms<string>(100);
    store.add('a', 'A', 50, false);
    expect(store.add('a', 'A2', 20, false)).toBe(true);
    expect([store.get('a'), store.bytesOf('a'), store.size]).toStrictEqual(['A2', 20, 20]);
  });

  it('counts a pinned value added again under its key at its new bytes alone as pinned, leaving room for the rest', () => {
    const store = new FontPrograms<string>(100);
    store.add('p', 'P', 50, true);
    store.add('p', 'P2', 20, true);
    // 80 fits beside the 20 pinned bytes, and would not beside 70.
    expect(store.add('a', 'A', 80, false)).toBe(true);
    expect([store.size, store.pinnedSize, store.bytesOf('p'), store.bytesOf('a')]).toStrictEqual([100, 20, 20, 80]);
  });

  it('grows the least recently used value by dropping the others, never the value itself', () => {
    const store = new FontPrograms<string>(100);
    store.add('a', 'A', 60, false);
    store.add('b', 'B', 30, false);
    // `a` is used least recently, so making room for it to grow by 20 would drop it first were it not the value growing; `b` is dropped instead.
    expect(store.grow('a', 20)).toBe(true);
    expect(contents(store, ['a', 'b'])).toStrictEqual({ kept: ['a'], size: 80 });
    expect(store.bytesOf('a')).toBe(80);
  });

  it('reserves room by dropping unpinned values least recently used first, no more than it needs, and drops nothing for room that does not fit beside the pinned values', () => {
    const store = new FontPrograms<string>(100);
    store.add('p', 'P', 20, true);
    store.add('a', 'A', 20, false);
    store.add('b', 'B', 20, false);
    store.add('c', 'C', 20, false);
    store.get('a');
    // 81 bytes cannot fit beside the pinned 20, so nothing is dropped; 80 can, once every unpinned value is dropped.
    expect(store.reserve(81)).toBe(false);
    expect(contents(store, ['p', 'a', 'b', 'c'])).toStrictEqual({ kept: ['p', 'a', 'b', 'c'], size: 80 });
    // 40 bytes need one value dropped: `b`, since the get made `a` the most recently used, and not `c` too.
    expect(store.reserve(40)).toBe(true);
    expect(contents(store, ['p', 'a', 'b', 'c'])).toStrictEqual({ kept: ['p', 'a', 'c'], size: 60 });
    expect(store.reserve(80)).toBe(true);
    expect(contents(store, ['p', 'a', 'c'])).toStrictEqual({ kept: ['p'], size: 20 });
  });

  it('drops every unpinned value and keeps the pinned ones', () => {
    const store = new FontPrograms<string>(100);
    store.add('p', 'P', 10, true);
    store.add('a', 'A', 20, false);
    store.add('b', 'B', 30, false);
    store.dropUnpinned();
    expect(contents(store, ['p', 'a', 'b'])).toStrictEqual({ kept: ['p'], size: 10 });
    expect(store.pinnedSize).toBe(10);
  });
});

describe('FontPrograms with a held count', () => {
  it('takes what a value counts once room is made, and what reserve makes room for until the next change, giving back what it drops', () => {
    const held = new HeldBytes().account('The font programs');
    const store = new FontPrograms<string>(100, held);
    const steps: Array<[number, number]> = [];
    const step = (): void => {
      steps.push([store.size, held.rawBytes]);
    };
    store.add('a', 'A', 40, false);
    store.add('pinned', 'P', 30, true);
    step();
    // Room for 50 drops `a`; the 50 are taken before their value is kept.
    expect(store.reserve(50)).toBe(true);
    step();
    store.add('b', 'B', 50, false);
    step();
    // Growing `b` by 20 drops nothing, since 100 fit.
    expect(store.grow('b', 20)).toBe(true);
    step();
    store.dropUnpinned();
    step();
    store.releaseHeld();
    step();
    expect(steps).toStrictEqual([
      [70, 70],
      [30, 80],
      [80, 80],
      [100, 100],
      [30, 30],
      [30, 0],
    ]);
  });
});
