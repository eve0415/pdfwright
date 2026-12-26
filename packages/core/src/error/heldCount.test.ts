import type { ElasticCount } from './heldCount.ts';

import { describe, expect, it } from 'vitest';

import { ElasticHolding } from './heldCount.ts';

interface Count extends ElasticCount {
  /** The bytes taken and not given back. */
  readonly taken: number;
}

// A count with room for `limit` bytes, which runs `onReserve` as it takes.
const countOf = (limit: number, onReserve: () => void = () => undefined): Count => {
  let taken = 0;
  return {
    get taken() {
      return taken;
    },
    get room() {
      return limit - taken;
    },
    reserve: bytes => {
      taken += bytes;
      onReserve();
    },
    release: bytes => {
      taken -= bytes;
    },
  };
};

// A cache of entries of `sizes` bytes, which drops the oldest first.
const cacheOf = (sizes: Array<number>) => {
  const kept = (): number => sizes.reduce((sum, size) => sum + size, 0);
  const holding = new ElasticHolding(kept, limit => {
    while (kept() > limit && sizes.length > 0) {
      sizes.shift();
    }
  });
  return { sizes, holding };
};

describe('what a cache has taken through an elastic count', () => {
  it('takes the bytes kept, keeps within the room, and returns to the count attached before', () => {
    const { sizes, holding } = cacheOf([3, 4]);
    const [outer, inner] = [countOf(100), countOf(4)];
    const releaseOuter = holding.holdIn(outer);
    const atFirst = outer.taken;
    const releaseInner = holding.holdIn(inner);
    // The inner count has room for 4 of the 7 bytes, so the oldest entry is dropped; the outer count is brought to what is left once it is returned to.
    const nested = [inner.taken, outer.taken, [...sizes]];
    releaseInner();
    const returned = [inner.taken, outer.taken];
    releaseOuter();
    expect([atFirst, nested, returned, outer.taken]).toStrictEqual([7, [4, 7, [4]], [0, 4], 0]);
  });

  it('takes bytes up to the room and not one past it, and any number with no count attached', () => {
    const { holding } = cacheOf([]);
    const count = countOf(10);
    const unattached = holding.take(11);
    holding.holdIn(count);
    expect([unattached, holding.take(11), count.taken, holding.take(10), count.taken]).toStrictEqual([true, false, 0, true, 10]);
  });

  it('asks for no drop with no count attached or while it is being brought within one', () => {
    const { holding } = cacheOf([3]);
    let drops = 0;
    const drop = (): void => {
      holding.drop(() => {
        drops++;
      });
    };
    drop();
    const unattached = drops;
    holding.holdIn(countOf(100, drop));
    const whileTaking = drops;
    drop();
    expect([unattached, whileTaking, drops]).toStrictEqual([0, 0, 1]);
  });
});
