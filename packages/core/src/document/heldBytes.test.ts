import type { HeldAccount } from './heldBytes.ts';

import { describe, expect, it } from 'vitest';

import { isPaintRefusal } from '../error/heldCount.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { RenderMemory } from '../render/renderMemory.ts';

import { HeldBytes } from './heldBytes.ts';

// The ledger refuses with the reason its maker gives it; these tests give one that no sub-limit uses, so that which limit refused is visible.
const TOTAL_REASON = 'max-processed-bytes';

describe('HeldBytes', () => {
  it('counts reservations up to its bound, refuses one byte more without counting it, and names the holder and the call', () => {
    const held = new HeldBytes({ maxBytes: 30, reason: TOTAL_REASON, call: 'extractText' });
    held.reserve(12, 'The fonts');
    held.reserve(18, 'The outlines');
    expect(held.usedBytes).toBe(30);
    const over = (): void => {
      held.reserve(1, 'The kept content');
    };
    expect(over).toThrow(ResourceLimitError);
    expect(over).toThrow(expect.objectContaining({ reason: TOTAL_REASON }));
    expect(over).toThrow(/The kept content/);
    expect(over).toThrow(/ extractText /u);
    expect(held.usedBytes).toBe(30);
    held.release(12);
    held.reserve(11, 'The fonts');
    expect(held.usedBytes).toBe(29);
    expect(held.peakBytes).toBe(30);
    held.release(29);
    expect(held.usedBytes).toBe(0);
  });

  it('refuses nothing without a bound', () => {
    const held = new HeldBytes();
    held.reserve(Number.MAX_SAFE_INTEGER - 1, 'A holder');
    held.reserve(1, 'A holder');
    expect(held.usedBytes).toBe(Number.MAX_SAFE_INTEGER);
    expect(held.room).toBe(Number.POSITIVE_INFINITY);
    expect(() => {
      held.reserve(1, 'A holder');
    }).toThrow(RangeError);
    expect(held.usedBytes).toBe(Number.MAX_SAFE_INTEGER);
  });

  it('refuses to release more than is reserved and leaves the count unchanged', () => {
    const held = new HeldBytes();
    held.reserve(8, 'A holder');
    expect(() => {
      held.release(9);
    }).toThrow(RangeError);
    expect(held.usedBytes).toBe(8);
  });

  it.each([-1, 0.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1])('rejects %s bytes before counting anything', bytes => {
    const held = new HeldBytes({ maxBytes: 100, reason: TOTAL_REASON, call: 'renderPage' });
    held.reserve(3, 'A holder');
    expect(() => {
      held.reserve(bytes, 'A holder');
    }).toThrow(RangeError);
    expect(() => {
      held.release(bytes);
    }).toThrow(RangeError);
    expect(held.usedBytes).toBe(3);
  });
});

describe('HeldAccount', () => {
  it('counts its bytes at its multiplier under a bound, rounding the total up, and gives back exactly what it took in uneven steps', () => {
    const held = new HeldBytes({ maxBytes: 1000, reason: TOTAL_REASON, call: 'renderPage' });
    const fonts = held.account('The fonts', { numerator: 11, denominator: 10 });
    fonts.reserve(7);
    // ceil(7 × 1.1) = 8, then ceil(16 × 1.1) = 18 and ceil(19 × 1.1) = 21, not 8 + 10 + 4 = 22 per step.
    expect([fonts.rawBytes, fonts.countedBytes, held.usedBytes]).toEqual([7, 8, 8]);
    fonts.reserve(9);
    expect([fonts.rawBytes, fonts.countedBytes, held.usedBytes]).toEqual([16, 18, 18]);
    fonts.reserve(3);
    expect([fonts.rawBytes, fonts.countedBytes, held.usedBytes]).toEqual([19, 21, 21]);
    fonts.release(5);
    expect([fonts.rawBytes, fonts.countedBytes, held.usedBytes]).toEqual([14, 16, 16]);
    fonts.release(14);
    expect([fonts.rawBytes, fonts.countedBytes, held.usedBytes, fonts.peakBytes]).toEqual([0, 0, 0, 19]);
  });

  it('reads no multiplier without a bound', () => {
    const held = new HeldBytes();
    const fonts = held.account('The fonts', { numerator: 8, denominator: 5 });
    fonts.reserve(10);
    expect([fonts.countedBytes, held.usedBytes]).toEqual([10, 10]);
  });

  it('refuses at the multiplied figure, at the bound and one byte past it, leaving the account unchanged', () => {
    const held = new HeldBytes({ maxBytes: 16, reason: TOTAL_REASON, call: 'renderPage' });
    const content = held.account('The kept content', { numerator: 8, denominator: 5 });
    // 10 bytes at 8/5 are 16, which fits; 11 are ceil(17.6) = 18, which does not.
    content.reserve(10);
    expect(held.usedBytes).toBe(16);
    content.release(10);
    content.reserve(4);
    const over = (): void => {
      content.reserve(7);
    };
    expect(over).toThrow(ResourceLimitError);
    expect(over).toThrow(expect.objectContaining({ reason: TOTAL_REASON }));
    expect([content.rawBytes, content.countedBytes, held.usedBytes]).toEqual([4, 7, 7]);
  });

  it('refuses releasing more than the holder reserved, though the ledger holds more for others', () => {
    const held = new HeldBytes();
    const fonts = held.account('The fonts');
    const outlines = held.account('The outlines');
    fonts.reserve(5);
    outlines.reserve(20);
    expect(() => {
      fonts.release(6);
    }).toThrow(RangeError);
    expect([fonts.rawBytes, held.usedBytes]).toEqual([5, 25]);
  });

  it.each([
    { numerator: 9, denominator: 10 },
    { numerator: 1, denominator: 0 },
    { numerator: 1.5, denominator: 1 },
  ])('rejects the multiplier %o', multiplier => {
    expect(() => new HeldBytes().account('A holder', multiplier)).toThrow(RangeError);
  });
});

describe('maxRenderBytes as a sub-limit', () => {
  it('refuses with max-render-bytes when it has less room than the ledger, at its limit and one byte past it', () => {
    const held = new HeldBytes({ maxBytes: 100, reason: TOTAL_REASON, call: 'renderPage' });
    const memory = new RenderMemory({ maxRenderBytes: 40 }, held);
    held.account('The fonts').reserve(30);
    memory.reserve(40);
    expect([memory.usedBytes, held.usedBytes]).toEqual([40, 70]);
    const over = (): void => {
      memory.reserve(1);
    };
    expect(over).toThrow(ResourceLimitError);
    expect(over).toThrow(expect.objectContaining({ reason: 'max-render-bytes' }));
    expect([memory.usedBytes, held.usedBytes]).toEqual([40, 70]);
    memory.release(40);
    expect(held.usedBytes).toBe(30);
  });

  it('refuses with the ledger reason when the ledger has less room, at its bound and one byte past it', () => {
    const held = new HeldBytes({ maxBytes: 100, reason: TOTAL_REASON, call: 'renderPage' });
    const memory = new RenderMemory({ maxRenderBytes: 60 }, held);
    const fonts = held.account('The fonts');
    fonts.reserve(50);
    memory.reserve(50);
    const over = (): void => {
      memory.reserve(1);
    };
    expect(over).toThrow(ResourceLimitError);
    expect(over).toThrow(expect.objectContaining({ reason: TOTAL_REASON }));
    const ensured = (): void => {
      memory.ensure(1);
    };
    expect(ensured).toThrow(ResourceLimitError);
    expect(ensured).toThrow(expect.objectContaining({ reason: TOTAL_REASON }));
    expect([memory.usedBytes, held.usedBytes]).toEqual([50, 100]);
    fonts.release(1);
    memory.reserve(1);
    expect([memory.usedBytes, held.usedBytes]).toEqual([51, 100]);
  });

  it('refuses with max-render-bytes when both have the same room', () => {
    const held = new HeldBytes({ maxBytes: 50, reason: TOTAL_REASON, call: 'renderPage' });
    const memory = new RenderMemory({ maxRenderBytes: 50 }, held);
    memory.reserve(20);
    const over = (): void => {
      memory.reserve(31);
    };
    expect(over).toThrow(ResourceLimitError);
    expect(over).toThrow(expect.objectContaining({ reason: 'max-render-bytes' }));
  });

  it('counts holder bytes against the ledger but not against maxRenderBytes', () => {
    const held = new HeldBytes({ maxBytes: 1000, reason: TOTAL_REASON, call: 'renderPage' });
    const memory = new RenderMemory({ maxRenderBytes: 40 }, held);
    held.account('The outlines').reserve(500);
    memory.reserve(40);
    expect([memory.usedBytes, memory.peakBytes, held.usedBytes, held.peakBytes]).toEqual([40, 40, 540, 540]);
  });
});

// An elastic holder keeping entries of the given sizes, oldest first, which drops its oldest entries when asked and records each request.
const keeper = (held: HeldBytes, holder: string, sizes: ReadonlyArray<number>, asked: Array<readonly [string, number]>): HeldAccount => {
  const kept = [...sizes];
  const account = held.elastic(holder, bytes => {
    asked.push([holder, bytes]);
    let dropped = 0;
    for (let size = kept.shift(); size !== undefined; size = dropped >= bytes ? undefined : kept.shift()) {
      account.release(size);
      dropped += size;
    }
  });
  for (const size of sizes) {
    account.reserve(size);
  }
  return account;
};

describe('HeldBytes with elastic holders', () => {
  it('asks the elastic holders, in the order they were made, to drop what a reservation lacks before refusing it, and no more', () => {
    const held = new HeldBytes({ maxBytes: 30, reason: TOTAL_REASON, call: 'renderPage' });
    const asked: Array<readonly [string, number]> = [];
    const first = keeper(held, 'The first cache', [4, 4, 4], asked);
    const second = keeper(held, 'The second cache', [6, 6], asked);
    expect([held.room, held.roomAfterDropping]).toStrictEqual([6, 30]);
    // 13 bytes lack 7: the first cache drops two entries of 4, and the second is not asked.
    held.reserve(13, 'The page buffer');
    expect([asked, first.countedBytes, second.countedBytes, held.usedBytes]).toStrictEqual([[['The first cache', 7]], 4, 12, 29]);
    // 6 bytes lack 5: the first cache drops its last entry of 4, which leaves 1 to the second, which drops an entry of 6.
    held.reserve(6, 'The fonts');
    expect([asked.slice(1), first.countedBytes, second.countedBytes, held.usedBytes]).toStrictEqual([
      [
        ['The first cache', 5],
        ['The second cache', 1],
      ],
      0,
      6,
      25,
    ]);
  });

  it('refuses a reservation that does not fit once every elastic holder has dropped everything, counting nothing for it', () => {
    const held = new HeldBytes({ maxBytes: 30, reason: TOTAL_REASON, call: 'renderPage' });
    const cache = keeper(held, 'The cache', [10, 10], []);
    held.reserve(5, 'The fonts');
    const over = (): void => {
      held.reserve(26, 'The page buffer');
    };
    expect(over).toThrow(ResourceLimitError);
    expect(over).toThrow(expect.objectContaining({ reason: TOTAL_REASON }));
    expect([cache.countedBytes, held.usedBytes]).toStrictEqual([0, 5]);
    held.reserve(25, 'The page buffer');
    expect(held.usedBytes).toBe(30);
  });

  it('does not ask an elastic holder to drop for its own reservation', () => {
    const held = new HeldBytes({ maxBytes: 20, reason: TOTAL_REASON, call: 'renderPage' });
    const asked: Array<readonly [string, number]> = [];
    const first = keeper(held, 'The first cache', [8], asked);
    keeper(held, 'The second cache', [8], asked);
    first.reserve(6);
    expect([asked, held.usedBytes]).toStrictEqual([[['The second cache', 2]], 14]);
  });

  it('marks the refusal of a paint reservation as one, and not that of a call reservation', () => {
    const held = new HeldBytes({ maxBytes: 10, reason: TOTAL_REASON, call: 'renderPage' });
    const refusalOf = (tier: 'paint' | 'call'): Error | undefined => {
      try {
        held.reserve(11, 'A holder', tier);
      } catch (error: unknown) {
        return error instanceof Error ? error : undefined;
      }
      return undefined;
    };
    expect([refusalOf('paint'), refusalOf('call')].map(error => [error instanceof ResourceLimitError, isPaintRefusal(error)])).toStrictEqual([
      [true, true],
      [true, false],
    ]);
  });

  it('refuses render buffers past maxRenderBytes even where the elastic holders could drop enough for them, and drops for those within it', () => {
    const held = new HeldBytes({ maxBytes: 30, reason: TOTAL_REASON, call: 'renderPage' });
    const cache = keeper(held, 'The cache', [5, 5, 5, 5, 5], []);
    const memory = new RenderMemory({ maxRenderBytes: 10 }, held);
    const over = (): void => {
      memory.reserve(11);
    };
    expect(over).toThrow(expect.objectContaining({ reason: 'max-render-bytes' }));
    memory.reserve(10);
    expect([cache.countedBytes, held.usedBytes]).toStrictEqual([20, 30]);
  });
});

// An outer ledger of 100 bytes keeping 10 bytes of fixed document holders and an elastic cache of 20, with a ledger of 60 nested in it that has 5 bytes of its own.
const chain = (): { readonly outer: HeldBytes; readonly inner: HeldBytes; readonly cache: HeldAccount; readonly dropped: Array<number> } => {
  const outer = new HeldBytes({ maxBytes: 100, reason: TOTAL_REASON, call: 'the outer call' });
  const dropped: Array<number> = [];
  const cache = outer.elastic('The cache', bytes => {
    const given = Math.min(bytes, cache.rawBytes);
    dropped.push(given);
    cache.release(given);
  });
  outer.documentAccount('The index').reserve(10);
  cache.reserve(20);
  outer.reserve(7, 'The outer page');
  const inner = new HeldBytes({ maxBytes: 60, reason: 'max-held-bytes', call: 'the inner call' });
  inner.nestIn(outer);
  inner.reserve(5, 'The inner page');
  return { outer, inner, cache, dropped };
};

describe('a HeldBytes ledger nested in another', () => {
  it('starts from the document holders and counts its own holders in both ledgers, the document holders once', () => {
    const { outer, inner } = chain();
    expect([outer.usedBytes, inner.usedBytes, inner.limited, inner.nested, outer.nested]).toStrictEqual([42, 35, true, true, false]);
    // The room of its own holders is the smaller of what each bound leaves: 25 in the inner ledger, 58 in the outer.
    expect([inner.room, inner.roomAfterDropping, outer.room]).toStrictEqual([25, 45, 58]);
  });

  it('counts a document holder that grows during the nested call in both ledgers, within the room both leave', () => {
    const { outer, inner, cache } = chain();
    expect(cache.room).toBe(25);
    cache.reserve(4);
    expect([outer.usedBytes, inner.usedBytes, inner.peakBytes]).toStrictEqual([46, 39, 39]);
    cache.release(24);
    expect([outer.usedBytes, inner.usedBytes]).toStrictEqual([22, 15]);
  });

  it('refuses a reservation past the inner bound naming the inner call, after the cache has dropped what it keeps', () => {
    const { outer, inner, dropped } = chain();
    const over = (): void => {
      inner.reserve(46, 'The inner buffers');
    };
    expect(over).toThrow(expect.objectContaining({ reason: 'max-held-bytes' }));
    expect([dropped, outer.usedBytes, inner.usedBytes]).toStrictEqual([[20], 22, 15]);
    expect(over).toThrow(/^The inner buffers would hold more than the 60 bytes the inner call /u);
  });

  it('refuses a reservation the inner bound admits that the outer bound does not, naming the outer call, and admits it at the outer bound', () => {
    const { outer, inner, dropped } = chain();
    const outerOnly = new HeldBytes();
    outerOnly.nestIn(new HeldBytes({ maxBytes: 50, reason: TOTAL_REASON, call: 'the outer call' }));
    // With no bound of its own, a nested ledger is bounded by the one it is nested in.
    expect(outerOnly.limited).toBe(true);
    // 95 bytes in the outer ledger leave 25 once the cache has dropped its 20, where the inner ledger has 45 then.
    outer.reserve(53, 'The outer buffers');
    expect(() => {
      inner.reserve(26, 'The inner buffers');
    }).toThrow(/^The inner buffers would hold more than the 100 bytes the outer call /u);
    // The inner bound asked the cache for the 1 byte it lacked, and the outer bound for the 19 it lacked then.
    expect([dropped, outer.usedBytes, inner.usedBytes]).toStrictEqual([[1, 19], 75, 15]);
    inner.reserve(25, 'The inner buffers');
    expect([outer.usedBytes, outer.peakBytes, inner.usedBytes]).toStrictEqual([100, 100, 40]);
  });

  it('gives back from both ledgers, and once unnested counts the document holders in the outer ledger alone', () => {
    const { outer, inner, cache } = chain();
    inner.release(5);
    inner.unnest();
    expect([outer.usedBytes, inner.usedBytes]).toStrictEqual([37, 30]);
    cache.release(20);
    expect([outer.usedBytes, inner.usedBytes]).toStrictEqual([17, 30]);
    const again = new HeldBytes();
    again.nestIn(outer);
    expect(again.usedBytes).toBe(10);
  });

  it("asks an elastic holder of the nested call's own, counted at its multiplier, to drop after the document's, for a reservation in either ledger", () => {
    // Each reservation lacks 24 bytes in its ledger: 70 in the outer, which has 46 left, and 37 in the inner, which has 13.
    for (const [ledger, bytes] of [
      ['outer', 70],
      ['inner', 37],
    ] as const) {
      const { outer, inner, dropped } = chain();
      const asked: Array<number> = [];
      const kept = [4, 4];
      const fonts = inner.elastic(
        'The fonts',
        wanted => {
          asked.push(wanted);
          const size = kept.shift();
          if (size !== undefined) {
            fonts.release(size);
          }
        },
        'call',
        { numerator: 3, denominator: 2 },
      );
      fonts.reserve(4);
      fonts.reserve(4);
      // 8 bytes at 3/2 count 12 in both ledgers, which leaves 13 in the inner one, and 33 once the cache has dropped its 20: 22 bytes more count 45, 33 more, and 23 more 47, 35 more.
      expect([outer.usedBytes, inner.usedBytes, fonts.countedBytes, fonts.fitsAfterDropping(22), fonts.fitsAfterDropping(23)]).toStrictEqual([
        54,
        47,
        12,
        true,
        false,
      ]);
      expect([inner.roomAfterDropping, outer.roomAfterDropping]).toStrictEqual([45, 78]);
      (ledger === 'outer' ? outer : inner).reserve(bytes, 'The buffers');
      // The cache gives its 20 bytes, and the fonts, asked for the 4 left, drop an entry of 4, which their multiplier counts at 6.
      expect([dropped, asked, fonts.countedBytes]).toStrictEqual([[20], [4], 6]);
      expect([outer.usedBytes, inner.usedBytes]).toStrictEqual(ledger === 'outer' ? [98, 21] : [65, 58]);
    }
  });

  it('refuses to nest a ledger that has counted something, or in a ledger that already has one nested in it', () => {
    const { outer } = chain();
    const counted = new HeldBytes();
    counted.reserve(1, 'A holder');
    expect(() => {
      counted.nestIn(new HeldBytes());
    }).toThrow(RangeError);
    expect(() => {
      new HeldBytes().nestIn(outer);
    }).toThrow(RangeError);
  });
});
