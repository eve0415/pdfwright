import type { GlyphOutline } from '../fontFile/parseOpenTypeFont.ts';
import type { CachedGlyphResult } from './glyphOutlineCache.ts';

import { describe, expect, it } from 'vitest';

import { ResourceLimitError } from '../../error/resourceLimitError.ts';
import { HeldBytes } from '../../operation/heldBytes.ts';

import { cachedBytes, cachedFontBytes, DEFAULT_GLYPH_OUTLINE_CACHE_BYTES, GlyphOutlineCache } from './glyphOutlineCache.ts';

// Fonts of instance keys of 2 characters, each counted as 132 bytes while a result of it is kept. A cache numbers its fonts from 0 in the order it first keeps a result of each, so the first font's results are kept under keys such as 0#1.
const F1 = { instance: 'F1' };
const F2 = { instance: 'F2' };
const F3 = { instance: 'F3' };

// An outline result whose path holds `bytes` bytes of verbs, so that the cache counts it as 614 + bytes under a key of 3 characters such as 0#1: 96 for the entry, 6 for the key and 512 for the path.
const outline = (glyph: number, bytes: number): CachedGlyphResult => ({
  kind: 'outline',
  glyph,
  path: { verbs: new Uint8Array(bytes), points: new Float64Array(0) },
  programAdvance: undefined,
  pdfWidth: undefined,
});

// A result the cache counts as 700 bytes under a key of 3 characters.
const unit = (glyph: number): CachedGlyphResult => outline(glyph, 86);

// A result that cannot be drawn, with a detail of the given text.
const refusal = (detail: string): CachedGlyphResult => ({ kind: 'cannot-draw', reason: 'damaged', detail, offset: 12, pdfWidth: 600 });

describe('cachedBytes', () => {
  it('counts 96 bytes, 2 for each character of the key, 512 and the bytes of the path arrays for an outline', () => {
    const path = { verbs: new Uint8Array(3), points: new Float64Array(4) };
    const result: CachedGlyphResult = { kind: 'outline', glyph: 1, path, programAdvance: 500, pdfWidth: 510 };
    expect(cachedBytes('F1#1', result)).toBe(96 + 8 + 512 + 3 + 32);
    expect(cachedBytes('Font12#345', result)).toBe(96 + 20 + 512 + 3 + 32);
  });

  it('counts the bytes of both path arrays of an outline, a point as 16 bytes and a verb as 1', () => {
    const verbsOnly: CachedGlyphResult = {
      kind: 'outline',
      glyph: 1,
      path: { verbs: new Uint8Array(10), points: new Float64Array(0) },
      programAdvance: 1,
      pdfWidth: 1,
    };
    const pointsOnly: CachedGlyphResult = {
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

describe('cachedFontBytes', () => {
  it('counts 128 bytes and 2 for each character of the instance key', () => {
    expect(cachedFontBytes('F1')).toBe(132);
    expect(cachedFontBytes('10.0@1')).toBe(140);
    expect(cachedFontBytes(`direct:3.0:${'41'.repeat(60_000)}`)).toBe(128 + 2 * 120_011);
  });
});

// In F1, a type3 result counts 102 bytes, a cannot-draw result with the detail ab 186 and one with a detail of 14 characters 210, and the font 132, together 630.
const fillWithKinds = (cache: GlyphOutlineCache): void => {
  cache.set(F1, 1, { kind: 'type3' });
  cache.set(F1, 2, refusal('ab'));
  cache.set(F1, 3, refusal('a table is cut'));
};

describe('GlyphOutlineCache', () => {
  it('misses a glyph that was not set', () => {
    const cache = new GlyphOutlineCache();
    expect(cache.get(F1, 7)).toBeUndefined();
    expect(cache.size).toBe(0);
  });

  it('hits the result set for a font and a glyph, and only for that pair', () => {
    const cache = new GlyphOutlineCache();
    const first = outline(1, 10);
    const second = outline(2, 10);
    const third = outline(1, 10);
    cache.set(F1, 1, first);
    cache.set(F1, 2, second);
    cache.set(F2, 1, third);
    expect(cache.get(F1, 1)).toBe(first);
    expect(cache.get(F1, 2)).toBe(second);
    expect(cache.get(F2, 1)).toBe(third);
    expect(cache.get(F2, 2)).toBeUndefined();
    expect(cache.get(F3, 1)).toBeUndefined();
  });

  it('hits a result kept through one font object through another of the same instance key, counting the font once, and keeps it apart from a font of another key', () => {
    const cache = new GlyphOutlineCache();
    const kept = outline(1, 10);
    cache.set({ instance: 'F1' }, 1, kept);
    expect(cache.get({ instance: 'F1' }, 1)).toBe(kept);
    expect(cache.get({ instance: 'F1@1' }, 1)).toBeUndefined();
    cache.set({ instance: 'F1' }, 2, { kind: 'type3' });
    expect(cache.size).toBe(132 + 624 + 102);
  });

  it('keeps results of every kind', () => {
    const cache = new GlyphOutlineCache();
    const type3: CachedGlyphResult = { kind: 'type3' };
    const refused: CachedGlyphResult = { kind: 'cannot-draw', reason: 'not-embedded', detail: 'no program', offset: undefined, pdfWidth: undefined };
    cache.set(F1, 0, type3);
    cache.set(F1, 1, refused);
    expect(cache.get(F1, 0)).toBe(type3);
    expect(cache.get(F1, 1)).toBe(refused);
  });

  it('counts the bytes of every kept result and of each font in size', () => {
    const cache = new GlyphOutlineCache();
    cache.set(F1, 1, outline(1, 10));
    expect(cache.size).toBe(132 + 96 + 6 + 512 + 10);
    cache.set(F1, 2, { kind: 'type3' });
    expect(cache.size).toBe(756 + 102);
    cache.set(F2, 1, outline(1, 100));
    expect(cache.size).toBe(858 + 132 + 714);
    // F3 is the third font, so its result is kept under 2#12.
    cache.set(F3, 12, refusal('ab'));
    expect(cache.size).toBe(1704 + 132 + 188);
  });

  it('counts a font once, and each result under the font number, a number sign and the glyph index', () => {
    const cache = new GlyphOutlineCache();
    cache.set(F1, 7, { kind: 'type3' });
    expect(cache.size).toBe(132 + 96 + 6);
    cache.set({ instance: 'Font1' }, 123, { kind: 'type3' });
    expect(cache.size).toBe(234 + 138 + 96 + 10);
    cache.set(F1, 8, { kind: 'type3' });
    expect(cache.size).toBe(478 + 102);
  });

  it('counts a font whose instance key holds 120,011 characters once, so that the results of 20 of its glyphs are kept at the default bound', () => {
    const cache = new GlyphOutlineCache();
    const long = { instance: `direct:3.0:${'41'.repeat(60_000)}` };
    const glyphs = Array.from({ length: 20 }, (_, index) => index + 1);
    for (const glyph of glyphs) {
      cache.set(long, glyph, { kind: 'type3' });
    }
    expect(glyphs.map(glyph => cache.get(long, glyph)?.kind)).toStrictEqual(glyphs.map(() => 'type3'));
    // Glyphs 1 to 9 under keys of 3 characters, 10 to 20 under keys of 4.
    expect(cache.size).toBe(128 + 2 * 120_011 + 9 * 102 + 11 * 104);
  });

  it('replaces the result of a key and counts only the new one', () => {
    const cache = new GlyphOutlineCache();
    const old = outline(1, 10);
    const replacement = outline(1, 500);
    cache.set(F1, 1, old);
    cache.set(F1, 1, replacement);
    expect(cache.get(F1, 1)).toBe(replacement);
    expect(cache.size).toBe(132 + 614 + 500);
    cache.set(F1, 1, outline(1, 0));
    expect(cache.size).toBe(132 + 614);
    cache.set(F1, 1, { kind: 'type3' });
    expect(cache.size).toBe(132 + 102);
  });

  it('has a default bound of 4,194,304 bytes', () => {
    expect(DEFAULT_GLYPH_OUTLINE_CACHE_BYTES).toBe(4_194_304);
    expect(new GlyphOutlineCache().maxBytes).toBe(4_194_304);
    expect(new GlyphOutlineCache(1000).maxBytes).toBe(1000);
  });

  it('keeps a result that makes the cache exactly as large as the default bound with its font, and not one byte more', () => {
    const exact = outline(1, 4_194_304 - 614 - 132);
    const cache = new GlyphOutlineCache();
    cache.set(F1, 1, exact);
    expect(cache.get(F1, 1)).toBe(exact);
    expect(cache.size).toBe(4_194_304);
    const past = new GlyphOutlineCache();
    past.set(F1, 1, outline(1, 4_194_304 - 613 - 132));
    expect(past.get(F1, 1)).toBeUndefined();
    expect(past.size).toBe(0);
  });

  describe('with a bound of 2,232 bytes, a font and three results of 700', () => {
    it('evicts nothing while the font and results total exactly the bound', () => {
      const cache = new GlyphOutlineCache(2232);
      for (const glyph of [1, 2, 3]) {
        cache.set(F1, glyph, unit(glyph));
      }
      expect([1, 2, 3].map(glyph => cache.get(F1, glyph)?.kind)).toEqual(['outline', 'outline', 'outline']);
      expect(cache.size).toBe(2232);
    });

    it('evicts only the oldest result when a result takes the total one byte past the bound', () => {
      const cache = new GlyphOutlineCache(2232);
      cache.set(F1, 1, unit(1));
      cache.set(F1, 2, unit(2));
      const larger = outline(3, 87);
      cache.set(F1, 3, larger);
      expect(cache.get(F1, 1)).toBeUndefined();
      expect(cache.get(F1, 2)?.kind).toBe('outline');
      expect(cache.get(F1, 3)).toBe(larger);
      expect(cache.size).toBe(132 + 1401);
    });

    it('refreshes a result that a hit returns, so that the next eviction takes another', () => {
      const cache = new GlyphOutlineCache(2232);
      const [one, two, three, four] = [unit(1), unit(2), unit(3), unit(4)];
      cache.set(F1, 1, one);
      cache.set(F1, 2, two);
      cache.set(F1, 3, three);
      expect(cache.get(F1, 1)).toBe(one);
      cache.set(F1, 4, four);
      expect(cache.get(F1, 2)).toBeUndefined();
      expect(cache.get(F1, 1)).toBe(one);
      expect(cache.get(F1, 3)).toBe(three);
      expect(cache.get(F1, 4)).toBe(four);
    });

    it('does not refresh a result by a miss on another key', () => {
      const cache = new GlyphOutlineCache(2232);
      cache.set(F1, 1, unit(1));
      cache.set(F1, 2, unit(2));
      cache.set(F1, 3, unit(3));
      expect(cache.get(F1, 7)).toBeUndefined();
      expect(cache.get(F2, 1)).toBeUndefined();
      cache.set(F1, 4, unit(4));
      expect(cache.get(F1, 1)).toBeUndefined();
      expect(cache.size).toBe(2232);
    });

    it('treats a replaced result as the most recently used', () => {
      const cache = new GlyphOutlineCache(2232);
      cache.set(F1, 1, unit(1));
      cache.set(F1, 2, unit(2));
      cache.set(F1, 3, unit(3));
      const replacement = unit(1);
      cache.set(F1, 1, replacement);
      cache.set(F1, 4, unit(4));
      expect(cache.get(F1, 2)).toBeUndefined();
      expect(cache.get(F1, 1)).toBe(replacement);
      expect(cache.size).toBe(2232);
    });

    it('evicts as many of the oldest results as a result needs room for', () => {
      const evictsTwo = new GlyphOutlineCache(2232);
      for (const glyph of [1, 2, 3]) {
        evictsTwo.set(F1, glyph, unit(glyph));
      }
      evictsTwo.set(F1, 4, outline(4, 136));
      expect([1, 2, 3, 4].map(glyph => evictsTwo.get(F1, glyph)?.kind)).toEqual([undefined, undefined, 'outline', 'outline']);
      expect(evictsTwo.size).toBe(132 + 1450);

      const evictsAll = new GlyphOutlineCache(2232);
      for (const glyph of [1, 2, 3]) {
        evictsAll.set(F1, glyph, unit(glyph));
      }
      evictsAll.set(F1, 4, outline(4, 1486));
      expect([1, 2, 3, 4].map(glyph => evictsAll.get(F1, glyph)?.kind)).toEqual([undefined, undefined, undefined, 'outline']);
      expect(evictsAll.size).toBe(2232);
    });

    it('keeps a result that fits the bound with its font, and not one a byte larger, without evicting anything for the larger', () => {
      const cache = new GlyphOutlineCache(2232);
      cache.set(F1, 1, unit(1));
      cache.set(F1, 2, unit(2));
      cache.set(F1, 3, outline(3, 1487));
      expect(cache.get(F1, 3)).toBeUndefined();
      expect(cache.get(F1, 1)?.kind).toBe('outline');
      expect(cache.get(F1, 2)?.kind).toBe('outline');
      expect(cache.size).toBe(132 + 1400);
      cache.set(F1, 4, outline(4, 1486));
      expect(cache.get(F1, 4)?.kind).toBe('outline');
      expect(cache.get(F1, 1)).toBeUndefined();
      expect(cache.get(F1, 2)).toBeUndefined();
      expect(cache.size).toBe(2232);
    });

    it('drops the previous result of a key that a result larger than the bound replaces', () => {
      const cache = new GlyphOutlineCache(2232);
      cache.set(F1, 1, unit(1));
      cache.set(F1, 2, unit(2));
      cache.set(F1, 1, outline(1, 1487));
      expect(cache.get(F1, 1)).toBeUndefined();
      expect(cache.get(F1, 2)?.kind).toBe('outline');
      expect(cache.size).toBe(132 + 700);
    });

    it('counts a replacement against the room its predecessor left', () => {
      const cache = new GlyphOutlineCache(2232);
      cache.set(F1, 1, unit(1));
      cache.set(F1, 2, unit(2));
      cache.set(F1, 3, unit(3));
      cache.set(F1, 3, outline(3, 786));
      expect(cache.get(F1, 1)).toBeUndefined();
      expect(cache.get(F1, 2)?.kind).toBe('outline');
      expect(cache.size).toBe(2232);
    });
  });

  it('keeps a type3 result under a bound of exactly its count with its font, and nothing under one byte less', () => {
    const exact = new GlyphOutlineCache(234);
    exact.set(F1, 1, { kind: 'type3' });
    expect(exact.get(F1, 1)?.kind).toBe('type3');
    expect(exact.size).toBe(234);
    const below = new GlyphOutlineCache(233);
    below.set(F1, 1, { kind: 'type3' });
    expect(below.get(F1, 1)).toBeUndefined();
    expect(below.size).toBe(0);
  });

  describe('with results of every kind', () => {
    it('evicts nothing while the font and results total exactly the bound', () => {
      const cache = new GlyphOutlineCache(630);
      fillWithKinds(cache);
      expect([1, 2, 3].map(glyph => cache.get(F1, glyph)?.kind)).toEqual(['type3', 'cannot-draw', 'cannot-draw']);
      expect(cache.size).toBe(630);
    });

    it('evicts the oldest result when the font and results total one byte past the bound', () => {
      const cache = new GlyphOutlineCache(629);
      fillWithKinds(cache);
      expect([1, 2, 3].map(glyph => cache.get(F1, glyph)?.kind)).toEqual([undefined, 'cannot-draw', 'cannot-draw']);
      expect(cache.size).toBe(528);
    });

    it('keeps an outline that makes the total exactly the bound, and evicts the oldest result for one that makes it one byte past', () => {
      // An outline with 256 bytes of verbs counts 614 + 256 = 870, which brings 630 to 1,500.
      const exact = new GlyphOutlineCache(1500);
      fillWithKinds(exact);
      exact.set(F1, 4, outline(4, 256));
      expect([1, 2, 3, 4].map(glyph => exact.get(F1, glyph)?.kind)).toEqual(['type3', 'cannot-draw', 'cannot-draw', 'outline']);
      expect(exact.size).toBe(1500);
      const past = new GlyphOutlineCache(1500);
      fillWithKinds(past);
      past.set(F1, 4, outline(4, 257));
      expect([1, 2, 3, 4].map(glyph => past.get(F1, glyph)?.kind)).toEqual([undefined, 'cannot-draw', 'cannot-draw', 'outline']);
      expect(past.size).toBe(528 + 871);
    });
  });

  it('subtracts what an evicted result was counted as under its own key, not under the new key', () => {
    // 0#9 counts 102 and 0#10 104, each beside the font's 132; the second evicts the first, and with it the font, which is counted again for the second, leaving 236.
    const cache = new GlyphOutlineCache(236);
    cache.set(F1, 9, { kind: 'type3' });
    expect(cache.size).toBe(234);
    cache.set(F1, 10, { kind: 'type3' });
    expect(cache.get(F1, 9)).toBeUndefined();
    expect(cache.get(F1, 10)?.kind).toBe('type3');
    expect(cache.size).toBe(236);
  });

  it('drops a font with its last result, and finds it again through any object of its key once a result of it is kept again', () => {
    // A font and a result of 700 count 832, so a bound of 1,663 holds one font with its result and evicts it for the other's.
    const cache = new GlyphOutlineCache(1663);
    const first = unit(1);
    cache.set(F1, 1, first);
    cache.set(F2, 1, unit(1));
    expect([cache.get(F1, 1), cache.size]).toStrictEqual([undefined, 832]);
    cache.set(F1, 1, first);
    expect([cache.get(F2, 1), cache.get(F1, 1), cache.get({ instance: 'F1' }, 1), cache.size]).toStrictEqual([undefined, first, first, 832]);
  });

  it('does not keep an outline larger than the whole budget with its font, and evicts nothing for it', () => {
    const cache = new GlyphOutlineCache();
    const kept = unit(1);
    cache.set(F1, 1, kept);
    cache.set(F1, 2, { kind: 'type3' });
    cache.set(F1, 3, outline(3, 4_194_304 - 613 - 132));
    expect(cache.get(F1, 3)).toBeUndefined();
    expect(cache.get(F1, 1)).toBe(kept);
    expect(cache.get(F1, 2)?.kind).toBe('type3');
    expect(cache.size).toBe(132 + 700 + 102);
  });
});

describe('GlyphOutlineCache with a held count', () => {
  it('takes what a result counts once eviction has made room for it, gives back what it evicts, and everything at releaseHeld', () => {
    // Room for one font of 132 bytes and two results of 700.
    const held = new HeldBytes().account('The glyph outline cache');
    const cache = new GlyphOutlineCache(1532, held);
    const steps: Array<[number, number]> = [];
    const step = (): void => {
      steps.push([cache.size, held.rawBytes]);
    };
    cache.set(F1, 1, unit(1));
    step();
    cache.set(F1, 2, unit(2));
    step();
    // A third result of F1 evicts the first.
    cache.set(F1, 3, unit(3));
    step();
    // A result of F2 needs its font's 132 bytes too, which evicts both results of F1 and F1 with them.
    cache.set(F2, 1, unit(1));
    step();
    // A result past the bound alone replaces F2's first and keeps nothing.
    cache.set(F2, 1, outline(1, 1000));
    step();
    cache.set(F3, 1, unit(1));
    cache.releaseHeld();
    step();
    expect(steps).toStrictEqual([
      [832, 832],
      [1532, 1532],
      [1532, 1532],
      [832, 832],
      [0, 0],
      [832, 0],
    ]);
    expect(held.peakBytes).toBe(1532);
  });

  it('keeps nothing new when the ledger refuses, having given back what it evicted', () => {
    const ledger = new HeldBytes({ maxBytes: 1600, reason: 'max-processed-bytes', call: 'renderPage' });
    const held = ledger.account('The glyph outline cache');
    const cache = new GlyphOutlineCache(2000, held);
    cache.set(F1, 1, unit(1));
    cache.set(F1, 2, unit(2));
    // A result of 1,000 bytes evicts the first result of F1 to fit the cache, 832 + 1,000, which passes the 1,600 the ledger allows.
    const over = (): void => {
      cache.set(F1, 3, outline(3, 386));
    };
    expect(over).toThrow(ResourceLimitError);
    expect(over).toThrow(expect.objectContaining({ reason: 'max-processed-bytes' }));
    expect([cache.size, held.rawBytes, ledger.usedBytes, cache.get(F1, 1), cache.get(F1, 3)]).toStrictEqual([832, 832, 832, undefined, undefined]);
  });
});

// An outline of glyph `glyph` of a move and two lines to the points `points`, closed: 4 bytes of verbs and 48 of points, so that under a key of 3 characters the cache counts it as 96 + 6 + 512 + 52, 666, and its public copy as 320 + 3 × 64, 512.
const triangle = (
  glyph: number,
  points: readonly [number, number, number, number, number, number],
): Extract<CachedGlyphResult, { readonly kind: 'outline' }> => ({
  kind: 'outline',
  glyph,
  path: { verbs: Uint8Array.of(0, 1, 1, 4), points: Float64Array.from(points) },
  programAdvance: undefined,
  pdfWidth: undefined,
});

// A public copy as its parts, with whether it and its points are frozen.
const copied = (copy: GlyphOutline | undefined): readonly [string, ReadonlyArray<number>, boolean] | undefined =>
  copy === undefined ? undefined : [copy.segments, [...copy.points], Object.isFrozen(copy) && Object.isFrozen(copy.points)];

describe('GlyphOutlineCache keeping copies', () => {
  // An outline, its copy and its font count 666 + 512 + 132, 1,310.
  it('keeps an outline with its copy under a bound of exactly both with its font, and neither one byte below', () => {
    const a = triangle(1, [0, 0, 10, 0, 10, 5]);
    const exact = new GlyphOutlineCache(1310, undefined, 'keep');
    exact.set(F1, 1, a);
    const below = new GlyphOutlineCache(1309, undefined, 'keep');
    below.set(F1, 1, a);
    const plain = new GlyphOutlineCache(1309);
    plain.set(F1, 1, a);
    expect([
      [exact.size, exact.get(F1, 1) === a, copied(exact.copy(a.path))],
      [below.size, below.get(F1, 1), below.copy(a.path)],
      [plain.size, plain.get(F1, 1) === a, plain.copy(a.path)],
    ]).toStrictEqual([
      [1310, true, ['mllh', [0, 0, 10, 0, 10, 5], true]],
      [0, undefined, undefined],
      [798, true, undefined],
    ]);
  });

  it('drops the copy of an evicted outline with it, gives back what both counted, and gives the copy of a kept outline as one object', () => {
    // Room for one outline with its copy and its font, 1,310, and not two: the second evicts the first, and the font with it, which is counted again for the second.
    const held = new HeldBytes().account('The glyph outline cache');
    const cache = new GlyphOutlineCache(1810, held, 'keep');
    const a = triangle(1, [0, 0, 10, 0, 10, 5]);
    const b = triangle(2, [1, 1, 2, 1, 2, 3]);
    cache.set(F1, 1, a);
    const before = [cache.size, held.rawBytes, copied(cache.copy(a.path))];
    cache.set(F1, 2, b);
    const kept = cache.copy(b.path);
    expect([before, [cache.size, held.rawBytes, cache.get(F1, 1), cache.copy(a.path), copied(kept)], held.peakBytes]).toStrictEqual([
      [1310, 1310, ['mllh', [0, 0, 10, 0, 10, 5], true]],
      [1310, 1310, undefined, undefined, ['mllh', [1, 1, 2, 1, 2, 3], true]],
      1310,
    ]);
    expect(cache.copy(b.path)).toBe(kept);
  });
});
