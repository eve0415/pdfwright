import type { GlyphOutlineResult } from './fontOutlines.ts';

import { describe, expect, it } from 'vitest';

import { cachedBytes, DEFAULT_GLYPH_OUTLINE_CACHE_BYTES, GlyphOutlineCache } from './glyphOutlineCache.ts';

// An outline result whose path holds `bytes` bytes of verbs, so that the cache counts it as 64 + bytes.
const outline = (glyph: number, bytes: number): GlyphOutlineResult => ({
  kind: 'outline',
  glyph,
  path: { verbs: new Uint8Array(bytes), points: new Float64Array(0) },
  advance: undefined,
});

// A result the cache counts as 100 bytes.
const hundred = (glyph: number): GlyphOutlineResult => outline(glyph, 36);

describe('cachedBytes', () => {
  it('counts 64 bytes for the entry and the bytes of the path arrays of an outline', () => {
    const path = { verbs: new Uint8Array(3), points: new Float64Array(4) };
    expect(cachedBytes({ kind: 'outline', glyph: 1, path, advance: 500 })).toBe(64 + 3 + 32);
  });

  it('counts 64 bytes for a result with no path', () => {
    expect(cachedBytes({ kind: 'type3' })).toBe(64);
    expect(cachedBytes({ kind: 'cannot-draw', reason: 'damaged', detail: 'a table is cut', offset: 12, advance: 600 })).toBe(64);
  });
});

describe('GlyphOutlineCache', () => {
  it('misses a glyph that was not set', () => {
    const cache = new GlyphOutlineCache();
    expect(cache.get('F1', 7)).toBeUndefined();
    expect(cache.size).toBe(0);
  });

  it('hits the result set for a font and a glyph, and only for that pair', () => {
    const cache = new GlyphOutlineCache();
    const first = outline(1, 10);
    const second = outline(2, 10);
    const third = outline(1, 10);
    cache.set('F1', 1, first);
    cache.set('F1', 2, second);
    cache.set('F2', 1, third);
    expect(cache.get('F1', 1)).toBe(first);
    expect(cache.get('F1', 2)).toBe(second);
    expect(cache.get('F2', 1)).toBe(third);
    expect(cache.get('F2', 2)).toBeUndefined();
    expect(cache.get('F3', 1)).toBeUndefined();
  });

  it('keeps results of every kind', () => {
    const cache = new GlyphOutlineCache();
    const type3: GlyphOutlineResult = { kind: 'type3' };
    const refused: GlyphOutlineResult = { kind: 'cannot-draw', reason: 'not-embedded', detail: 'no program', offset: undefined, advance: undefined };
    cache.set('F1', 0, type3);
    cache.set('F1', 1, refused);
    expect(cache.get('F1', 0)).toBe(type3);
    expect(cache.get('F1', 1)).toBe(refused);
  });

  it('counts the bytes of every kept result in size', () => {
    const cache = new GlyphOutlineCache();
    cache.set('F1', 1, outline(1, 10));
    expect(cache.size).toBe(74);
    cache.set('F1', 2, { kind: 'type3' });
    expect(cache.size).toBe(138);
    cache.set('F2', 1, outline(1, 100));
    expect(cache.size).toBe(302);
  });

  it('replaces the result of a key and counts only the new one', () => {
    const cache = new GlyphOutlineCache();
    const old = outline(1, 10);
    const replacement = outline(1, 500);
    cache.set('F1', 1, old);
    cache.set('F1', 1, replacement);
    expect(cache.get('F1', 1)).toBe(replacement);
    expect(cache.size).toBe(564);
    cache.set('F1', 1, outline(1, 0));
    expect(cache.size).toBe(64);
  });

  it('has a default bound of 4,194,304 bytes', () => {
    expect(DEFAULT_GLYPH_OUTLINE_CACHE_BYTES).toBe(4_194_304);
    expect(new GlyphOutlineCache().maxBytes).toBe(4_194_304);
    expect(new GlyphOutlineCache(1000).maxBytes).toBe(1000);
  });

  it('keeps a result that makes the cache exactly as large as the default bound, and not one byte more', () => {
    const exact = outline(1, 4_194_304 - 64);
    const cache = new GlyphOutlineCache();
    cache.set('F1', 1, exact);
    expect(cache.get('F1', 1)).toBe(exact);
    expect(cache.size).toBe(4_194_304);
    const past = new GlyphOutlineCache();
    past.set('F1', 1, outline(1, 4_194_304 - 63));
    expect(past.get('F1', 1)).toBeUndefined();
    expect(past.size).toBe(0);
  });

  describe('with a bound of 300 bytes', () => {
    it('evicts nothing while the results total exactly the bound', () => {
      const cache = new GlyphOutlineCache(300);
      for (const glyph of [1, 2, 3]) {
        cache.set('F1', glyph, hundred(glyph));
      }
      expect([1, 2, 3].map(glyph => cache.get('F1', glyph)?.kind)).toEqual(['outline', 'outline', 'outline']);
      expect(cache.size).toBe(300);
    });

    it('evicts only the oldest result when a result takes the total one byte past the bound', () => {
      const cache = new GlyphOutlineCache(300);
      cache.set('F1', 1, hundred(1));
      cache.set('F1', 2, hundred(2));
      const larger = outline(3, 37);
      cache.set('F1', 3, larger);
      expect(cache.get('F1', 1)).toBeUndefined();
      expect(cache.get('F1', 2)?.kind).toBe('outline');
      expect(cache.get('F1', 3)).toBe(larger);
      expect(cache.size).toBe(201);
    });

    it('refreshes a result that a hit returns, so that the next eviction takes another', () => {
      const cache = new GlyphOutlineCache(300);
      const [one, two, three, four] = [hundred(1), hundred(2), hundred(3), hundred(4)];
      cache.set('F1', 1, one);
      cache.set('F1', 2, two);
      cache.set('F1', 3, three);
      expect(cache.get('F1', 1)).toBe(one);
      cache.set('F1', 4, four);
      expect(cache.get('F1', 2)).toBeUndefined();
      expect(cache.get('F1', 1)).toBe(one);
      expect(cache.get('F1', 3)).toBe(three);
      expect(cache.get('F1', 4)).toBe(four);
    });

    it('does not refresh a result by a miss on another key', () => {
      const cache = new GlyphOutlineCache(300);
      cache.set('F1', 1, hundred(1));
      cache.set('F1', 2, hundred(2));
      cache.set('F1', 3, hundred(3));
      expect(cache.get('F2', 1)).toBeUndefined();
      cache.set('F1', 4, hundred(4));
      expect(cache.get('F1', 1)).toBeUndefined();
      expect(cache.size).toBe(300);
    });

    it('treats a replaced result as the most recently used', () => {
      const cache = new GlyphOutlineCache(300);
      cache.set('F1', 1, hundred(1));
      cache.set('F1', 2, hundred(2));
      cache.set('F1', 3, hundred(3));
      const replacement = hundred(1);
      cache.set('F1', 1, replacement);
      cache.set('F1', 4, hundred(4));
      expect(cache.get('F1', 2)).toBeUndefined();
      expect(cache.get('F1', 1)).toBe(replacement);
      expect(cache.size).toBe(300);
    });

    it('evicts as many of the oldest results as a result needs room for', () => {
      const evictsTwo = new GlyphOutlineCache(300);
      for (const glyph of [1, 2, 3]) {
        evictsTwo.set('F1', glyph, hundred(glyph));
      }
      evictsTwo.set('F1', 4, outline(4, 86));
      expect([1, 2, 3, 4].map(glyph => evictsTwo.get('F1', glyph)?.kind)).toEqual([undefined, undefined, 'outline', 'outline']);
      expect(evictsTwo.size).toBe(250);

      const evictsAll = new GlyphOutlineCache(300);
      for (const glyph of [1, 2, 3]) {
        evictsAll.set('F1', glyph, hundred(glyph));
      }
      evictsAll.set('F1', 4, outline(4, 236));
      expect([1, 2, 3, 4].map(glyph => evictsAll.get('F1', glyph)?.kind)).toEqual([undefined, undefined, undefined, 'outline']);
      expect(evictsAll.size).toBe(300);
    });

    it('keeps a result as large as the bound, and not one larger, without evicting anything for the larger', () => {
      const cache = new GlyphOutlineCache(300);
      cache.set('F1', 1, hundred(1));
      cache.set('F1', 2, hundred(2));
      cache.set('F1', 3, outline(3, 237));
      expect(cache.get('F1', 3)).toBeUndefined();
      expect(cache.get('F1', 1)?.kind).toBe('outline');
      expect(cache.get('F1', 2)?.kind).toBe('outline');
      expect(cache.size).toBe(200);
      cache.set('F1', 4, outline(4, 236));
      expect(cache.get('F1', 4)?.kind).toBe('outline');
      expect(cache.get('F1', 1)).toBeUndefined();
      expect(cache.get('F1', 2)).toBeUndefined();
      expect(cache.size).toBe(300);
    });

    it('drops the previous result of a key that a result larger than the bound replaces', () => {
      const cache = new GlyphOutlineCache(300);
      cache.set('F1', 1, hundred(1));
      cache.set('F1', 2, hundred(2));
      cache.set('F1', 1, outline(1, 237));
      expect(cache.get('F1', 1)).toBeUndefined();
      expect(cache.get('F1', 2)?.kind).toBe('outline');
      expect(cache.size).toBe(100);
    });

    it('counts a replacement against the room its predecessor left', () => {
      const cache = new GlyphOutlineCache(300);
      cache.set('F1', 1, hundred(1));
      cache.set('F1', 2, hundred(2));
      cache.set('F1', 3, hundred(3));
      cache.set('F1', 3, outline(3, 136));
      expect(cache.get('F1', 1)).toBeUndefined();
      expect(cache.get('F1', 2)?.kind).toBe('outline');
      expect(cache.size).toBe(300);
    });
  });

  it('keeps nothing under a bound smaller than an entry', () => {
    const cache = new GlyphOutlineCache(63);
    cache.set('F1', 1, { kind: 'type3' });
    expect(cache.get('F1', 1)).toBeUndefined();
    expect(cache.size).toBe(0);
  });
});
