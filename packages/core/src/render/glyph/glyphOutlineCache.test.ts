import type { GlyphOutlineResult } from './fontOutlines.ts';

import { describe, expect, it } from 'vitest';

import { cachedBytes, DEFAULT_GLYPH_OUTLINE_CACHE_BYTES, GlyphOutlineCache } from './glyphOutlineCache.ts';

// An outline result whose path holds `bytes` bytes of verbs, so that the cache counts it as 616 + bytes under a key of 4 characters such as F1#1: 96 for the entry, 8 for the key and 512 for the path.
const outline = (glyph: number, bytes: number): GlyphOutlineResult => ({
  kind: 'outline',
  glyph,
  path: { verbs: new Uint8Array(bytes), points: new Float64Array(0) },
  programAdvance: undefined,
  pdfWidth: undefined,
});

// A result the cache counts as 700 bytes under a key of 4 characters.
const unit = (glyph: number): GlyphOutlineResult => outline(glyph, 84);

// A result that cannot be drawn, with a detail of the given text.
const refusal = (detail: string): GlyphOutlineResult => ({ kind: 'cannot-draw', reason: 'damaged', detail, offset: 12, pdfWidth: 600 });

describe('cachedBytes', () => {
  it('counts 96 bytes, 2 for each character of the key, 512 and the bytes of the path arrays for an outline', () => {
    const path = { verbs: new Uint8Array(3), points: new Float64Array(4) };
    const result: GlyphOutlineResult = { kind: 'outline', glyph: 1, path, programAdvance: 500, pdfWidth: 510 };
    expect(cachedBytes('F1#1', result)).toBe(96 + 8 + 512 + 3 + 32);
    expect(cachedBytes('Font12#345', result)).toBe(96 + 20 + 512 + 3 + 32);
  });

  it('counts the bytes of both path arrays of an outline, a point as 16 bytes and a verb as 1', () => {
    const verbsOnly: GlyphOutlineResult = {
      kind: 'outline',
      glyph: 1,
      path: { verbs: new Uint8Array(10), points: new Float64Array(0) },
      programAdvance: 1,
      pdfWidth: 1,
    };
    const pointsOnly: GlyphOutlineResult = {
      kind: 'outline',
      glyph: 1,
      path: { verbs: new Uint8Array(0), points: new Float64Array(10) },
      programAdvance: 1,
      pdfWidth: 1,
    };
    expect(cachedBytes('F1#1', verbsOnly)).toBe(96 + 8 + 512 + 10);
    expect(cachedBytes('F1#1', pointsOnly)).toBe(96 + 8 + 512 + 80);
  });

  it('counts 96 bytes, 2 for each character of the key, 80 and 2 for each character of the detail for a result that cannot be drawn', () => {
    expect(cachedBytes('F1#1', refusal(''))).toBe(184);
    expect(cachedBytes('F1#1', refusal('ab'))).toBe(188);
    expect(cachedBytes('F1#1', refusal('a table is cut'))).toBe(212);
    expect(cachedBytes('Font12#345', refusal('ab'))).toBe(200);
  });

  it('counts 96 bytes and 2 for each character of the key for a type3 result', () => {
    expect(cachedBytes('F1#1', { kind: 'type3' })).toBe(96 + 8);
    expect(cachedBytes('Font12#345', { kind: 'type3' })).toBe(96 + 20);
  });
});

// A type3 result counts 104 bytes, a cannot-draw result with the detail ab 188 and one with a detail of 14 characters 212, together 504.
const fillWithKinds = (cache: GlyphOutlineCache): void => {
  cache.set('F1', 1, { kind: 'type3' });
  cache.set('F1', 2, refusal('ab'));
  cache.set('F1', 3, refusal('a table is cut'));
};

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
    const refused: GlyphOutlineResult = { kind: 'cannot-draw', reason: 'not-embedded', detail: 'no program', offset: undefined, pdfWidth: undefined };
    cache.set('F1', 0, type3);
    cache.set('F1', 1, refused);
    expect(cache.get('F1', 0)).toBe(type3);
    expect(cache.get('F1', 1)).toBe(refused);
  });

  it('counts the bytes of every kept result in size', () => {
    const cache = new GlyphOutlineCache();
    cache.set('F1', 1, outline(1, 10));
    expect(cache.size).toBe(96 + 8 + 512 + 10);
    cache.set('F1', 2, { kind: 'type3' });
    expect(cache.size).toBe(626 + 104);
    cache.set('F2', 1, outline(1, 100));
    expect(cache.size).toBe(730 + 716);
    cache.set('F3', 12, refusal('ab'));
    expect(cache.size).toBe(1446 + 190);
  });

  it('counts the key as the font, a number sign and the glyph index', () => {
    const cache = new GlyphOutlineCache();
    cache.set('F1', 7, { kind: 'type3' });
    expect(cache.size).toBe(96 + 8);
    cache.set('Font1', 123, { kind: 'type3' });
    expect(cache.size).toBe(104 + 96 + 18);
  });

  it('replaces the result of a key and counts only the new one', () => {
    const cache = new GlyphOutlineCache();
    const old = outline(1, 10);
    const replacement = outline(1, 500);
    cache.set('F1', 1, old);
    cache.set('F1', 1, replacement);
    expect(cache.get('F1', 1)).toBe(replacement);
    expect(cache.size).toBe(616 + 500);
    cache.set('F1', 1, outline(1, 0));
    expect(cache.size).toBe(616);
    cache.set('F1', 1, { kind: 'type3' });
    expect(cache.size).toBe(104);
  });

  it('has a default bound of 4,194,304 bytes', () => {
    expect(DEFAULT_GLYPH_OUTLINE_CACHE_BYTES).toBe(4_194_304);
    expect(new GlyphOutlineCache().maxBytes).toBe(4_194_304);
    expect(new GlyphOutlineCache(1000).maxBytes).toBe(1000);
  });

  it('keeps a result that makes the cache exactly as large as the default bound, and not one byte more', () => {
    const exact = outline(1, 4_194_304 - 616);
    const cache = new GlyphOutlineCache();
    cache.set('F1', 1, exact);
    expect(cache.get('F1', 1)).toBe(exact);
    expect(cache.size).toBe(4_194_304);
    const past = new GlyphOutlineCache();
    past.set('F1', 1, outline(1, 4_194_304 - 615));
    expect(past.get('F1', 1)).toBeUndefined();
    expect(past.size).toBe(0);
  });

  describe('with a bound of 2,100 bytes', () => {
    it('evicts nothing while the results total exactly the bound', () => {
      const cache = new GlyphOutlineCache(2100);
      for (const glyph of [1, 2, 3]) {
        cache.set('F1', glyph, unit(glyph));
      }
      expect([1, 2, 3].map(glyph => cache.get('F1', glyph)?.kind)).toEqual(['outline', 'outline', 'outline']);
      expect(cache.size).toBe(2100);
    });

    it('evicts only the oldest result when a result takes the total one byte past the bound', () => {
      const cache = new GlyphOutlineCache(2100);
      cache.set('F1', 1, unit(1));
      cache.set('F1', 2, unit(2));
      const larger = outline(3, 85);
      cache.set('F1', 3, larger);
      expect(cache.get('F1', 1)).toBeUndefined();
      expect(cache.get('F1', 2)?.kind).toBe('outline');
      expect(cache.get('F1', 3)).toBe(larger);
      expect(cache.size).toBe(1401);
    });

    it('refreshes a result that a hit returns, so that the next eviction takes another', () => {
      const cache = new GlyphOutlineCache(2100);
      const [one, two, three, four] = [unit(1), unit(2), unit(3), unit(4)];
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
      const cache = new GlyphOutlineCache(2100);
      cache.set('F1', 1, unit(1));
      cache.set('F1', 2, unit(2));
      cache.set('F1', 3, unit(3));
      expect(cache.get('F2', 1)).toBeUndefined();
      cache.set('F1', 4, unit(4));
      expect(cache.get('F1', 1)).toBeUndefined();
      expect(cache.size).toBe(2100);
    });

    it('treats a replaced result as the most recently used', () => {
      const cache = new GlyphOutlineCache(2100);
      cache.set('F1', 1, unit(1));
      cache.set('F1', 2, unit(2));
      cache.set('F1', 3, unit(3));
      const replacement = unit(1);
      cache.set('F1', 1, replacement);
      cache.set('F1', 4, unit(4));
      expect(cache.get('F1', 2)).toBeUndefined();
      expect(cache.get('F1', 1)).toBe(replacement);
      expect(cache.size).toBe(2100);
    });

    it('evicts as many of the oldest results as a result needs room for', () => {
      const evictsTwo = new GlyphOutlineCache(2100);
      for (const glyph of [1, 2, 3]) {
        evictsTwo.set('F1', glyph, unit(glyph));
      }
      evictsTwo.set('F1', 4, outline(4, 134));
      expect([1, 2, 3, 4].map(glyph => evictsTwo.get('F1', glyph)?.kind)).toEqual([undefined, undefined, 'outline', 'outline']);
      expect(evictsTwo.size).toBe(1450);

      const evictsAll = new GlyphOutlineCache(2100);
      for (const glyph of [1, 2, 3]) {
        evictsAll.set('F1', glyph, unit(glyph));
      }
      evictsAll.set('F1', 4, outline(4, 1484));
      expect([1, 2, 3, 4].map(glyph => evictsAll.get('F1', glyph)?.kind)).toEqual([undefined, undefined, undefined, 'outline']);
      expect(evictsAll.size).toBe(2100);
    });

    it('keeps a result as large as the bound, and not one larger, without evicting anything for the larger', () => {
      const cache = new GlyphOutlineCache(2100);
      cache.set('F1', 1, unit(1));
      cache.set('F1', 2, unit(2));
      cache.set('F1', 3, outline(3, 1485));
      expect(cache.get('F1', 3)).toBeUndefined();
      expect(cache.get('F1', 1)?.kind).toBe('outline');
      expect(cache.get('F1', 2)?.kind).toBe('outline');
      expect(cache.size).toBe(1400);
      cache.set('F1', 4, outline(4, 1484));
      expect(cache.get('F1', 4)?.kind).toBe('outline');
      expect(cache.get('F1', 1)).toBeUndefined();
      expect(cache.get('F1', 2)).toBeUndefined();
      expect(cache.size).toBe(2100);
    });

    it('drops the previous result of a key that a result larger than the bound replaces', () => {
      const cache = new GlyphOutlineCache(2100);
      cache.set('F1', 1, unit(1));
      cache.set('F1', 2, unit(2));
      cache.set('F1', 1, outline(1, 1485));
      expect(cache.get('F1', 1)).toBeUndefined();
      expect(cache.get('F1', 2)?.kind).toBe('outline');
      expect(cache.size).toBe(700);
    });

    it('counts a replacement against the room its predecessor left', () => {
      const cache = new GlyphOutlineCache(2100);
      cache.set('F1', 1, unit(1));
      cache.set('F1', 2, unit(2));
      cache.set('F1', 3, unit(3));
      cache.set('F1', 3, outline(3, 784));
      expect(cache.get('F1', 1)).toBeUndefined();
      expect(cache.get('F1', 2)?.kind).toBe('outline');
      expect(cache.size).toBe(2100);
    });
  });

  it('keeps a type3 result under a bound of exactly its count, and nothing under one byte less', () => {
    const exact = new GlyphOutlineCache(104);
    exact.set('F1', 1, { kind: 'type3' });
    expect(exact.get('F1', 1)?.kind).toBe('type3');
    expect(exact.size).toBe(104);
    const below = new GlyphOutlineCache(103);
    below.set('F1', 1, { kind: 'type3' });
    expect(below.get('F1', 1)).toBeUndefined();
    expect(below.size).toBe(0);
  });

  describe('with results of every kind', () => {
    it('evicts nothing while the results total exactly the bound', () => {
      const cache = new GlyphOutlineCache(504);
      fillWithKinds(cache);
      expect([1, 2, 3].map(glyph => cache.get('F1', glyph)?.kind)).toEqual(['type3', 'cannot-draw', 'cannot-draw']);
      expect(cache.size).toBe(504);
    });

    it('evicts the oldest result when the results total one byte past the bound', () => {
      const cache = new GlyphOutlineCache(503);
      fillWithKinds(cache);
      expect([1, 2, 3].map(glyph => cache.get('F1', glyph)?.kind)).toEqual([undefined, 'cannot-draw', 'cannot-draw']);
      expect(cache.size).toBe(400);
    });

    it('keeps an outline that makes the total exactly the bound, and evicts the oldest result for one that makes it one byte past', () => {
      // An outline with 380 bytes of verbs counts 616 + 380 = 996, which brings 504 to 1,500.
      const exact = new GlyphOutlineCache(1500);
      fillWithKinds(exact);
      exact.set('F1', 4, outline(4, 380));
      expect([1, 2, 3, 4].map(glyph => exact.get('F1', glyph)?.kind)).toEqual(['type3', 'cannot-draw', 'cannot-draw', 'outline']);
      expect(exact.size).toBe(1500);
      const past = new GlyphOutlineCache(1500);
      fillWithKinds(past);
      past.set('F1', 4, outline(4, 381));
      expect([1, 2, 3, 4].map(glyph => past.get('F1', glyph)?.kind)).toEqual([undefined, 'cannot-draw', 'cannot-draw', 'outline']);
      expect(past.size).toBe(400 + 997);
    });
  });

  it('subtracts what an evicted result was counted as under its own key, not under the new key', () => {
    // F1#9 counts 104 and F1#10 106; the second evicts the first, leaving 106.
    const cache = new GlyphOutlineCache(106);
    cache.set('F1', 9, { kind: 'type3' });
    expect(cache.size).toBe(104);
    cache.set('F1', 10, { kind: 'type3' });
    expect(cache.get('F1', 9)).toBeUndefined();
    expect(cache.get('F1', 10)?.kind).toBe('type3');
    expect(cache.size).toBe(106);
  });

  it('does not keep an outline larger than the whole budget, and evicts nothing for it', () => {
    const cache = new GlyphOutlineCache();
    const kept = unit(1);
    cache.set('F1', 1, kept);
    cache.set('F1', 2, { kind: 'type3' });
    cache.set('F1', 3, outline(3, 4_194_304 - 615));
    expect(cache.get('F1', 3)).toBeUndefined();
    expect(cache.get('F1', 1)).toBe(kept);
    expect(cache.get('F1', 2)?.kind).toBe('type3');
    expect(cache.size).toBe(700 + 104);
  });
});
