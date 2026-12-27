import type { CoverEvent } from '../../content/contentEvents.ts';
import type { PlateSet, TextPlates } from '../../content/plates.ts';
import type { Bounds, CoverIndex } from './coverIndex.ts';

import { ALL_PLATES, THE_PAGE } from '../../content/plates.ts';

import { placeIn } from './coverIndex.ts';

// The comparisons with the fills below glyphs that one page makes, past which every glyph is taken to have ink below it.
const MAX_BELOW_COMPARISONS = 4_000_000;

/** Whether a glyph changes the ink below it at a point on one of the plates in `left`, those that no fill after it replaces there. */
export type GapTest = (x: number, y: number, left: PlateSet) => boolean;

const everywhere: GapTest = () => true;

/** The opaque rectangle fills of a page in content order, read for the ink below a glyph, in which the glyph can leave a gap. */
export class FillsBelow {
  /** The plates any of the fills can leave ink on. */
  readonly inks: PlateSet;
  private readonly covers: ReadonlyArray<CoverEvent>;
  private comparisons = 0;

  constructor(covers: ReadonlyArray<CoverEvent>) {
    this.covers = covers;
    this.inks = covers.reduce((all, { inks }) => all | inks, 0);
  }

  /**
   * Tests text on `plates` within the bounds against the first `count` fills, each of which shows its ink at a point on the plates no later one of them replaces.
   * Once the page has made MAX_BELOW_COMPARISONS comparisons of a fill with bounds or a point, there is ink everywhere, so that the work is bounded and the page still read (CWE-400).
   */
  gapsIn(plates: TextPlates, { count, bounds }: { readonly count: number; readonly bounds: Bounds | undefined }): GapTest {
    this.comparisons += count;
    if (bounds === undefined || this.comparisons > MAX_BELOW_COMPARISONS) {
      return everywhere;
    }
    const near = this.covers
      .slice(0, count)
      .filter(({ rectangle: [left, bottom, right, top] }) => left <= bounds.right && right >= bounds.left && bottom <= bounds.top && top >= bounds.bottom)
      .toReversed();
    return (x, y, left) => {
      this.comparisons += near.length;
      if (this.comparisons > MAX_BELOW_COMPARISONS) {
        return true;
      }
      let shown = ALL_PLATES;
      for (const cover of near) {
        const place = placeIn(cover, x, y);
        const ink = cover.inks & shown;
        if (place !== 'outside' && ink !== 0 && ((plates.mixes ? ALL_PLATES : ink) & plates.changes & left) !== 0) {
          return true;
        }
        if (place === 'inside') {
          shown &= ~cover.replaces;
        }
      }
      return false;
    };
  }
}

/**
 * Whether the fills after a glyph hide a point of it: they replace every plate it puts ink on there, and each other one it changes where ink shows below it, in which it leaves a gap.
 * The fills before it are the first `count` of `below`, and `bounds` gives the bounds of what is asked about at the first point where only such a gap can be left.
 */
export const coverTest = (
  plates: TextPlates,
  later: CoverIndex,
  { below, count, bounds }: { readonly below: FillsBelow; readonly count: number; readonly bounds: () => Bounds | undefined },
): ((x: number, y: number) => boolean) => {
  // The plates a gap can show on: those with ink among the ones the text changes, or any of them where its blend mode makes other plates of the ink.
  const changes = count === 0 || below.inks === 0 ? 0 : plates.changes & (plates.mixes ? ALL_PLATES : below.inks) & ~THE_PAGE;
  let gapAt: GapTest | undefined;
  return (x, y) => {
    const replaced = later.replaced(x, y, plates.inks);
    if (replaced === 0 || replaced === ALL_PLATES) {
      return replaced !== 0;
    }
    const left = later.left(x, y, changes & ~replaced);
    if (left === 0) {
      return true;
    }
    gapAt ??= below.gapsIn(plates, { count, bounds: bounds() });
    return !gapAt(x, y, left);
  };
};
