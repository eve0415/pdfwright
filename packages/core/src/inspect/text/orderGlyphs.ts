import type { PageGlyph } from './extractText.ts';

import { InvalidArgumentError } from '../../error/invalidArgumentError.ts';
import { shownValue } from '../../error/shownValue.ts';

/** How glyphs are ordered: as the content draws them, in rows top to bottom and left to right, or in columns right to left and top to bottom. */
export type GlyphLayout = 'content' | 'rows' | 'columns-rtl';

interface Placed {
  readonly glyph: PageGlyph;
  readonly left: number;
  readonly bottom: number;
  readonly right: number;
  readonly top: number;
}

// Glyphs of a column whose tops lie less than this below the highest of them share a top.
const SAME_TOP = 0.01;

const placed = (glyph: PageGlyph): Placed => {
  const xs = [glyph.quad[0], glyph.quad[2], glyph.quad[4], glyph.quad[6]];
  const ys = [glyph.quad[1], glyph.quad[3], glyph.quad[5], glyph.quad[7]];
  return { glyph, left: Math.min(...xs), bottom: Math.min(...ys), right: Math.max(...xs), top: Math.max(...ys) };
};

const byIndex = (a: Placed, b: Placed): number => a.glyph.index - b.glyph.index;

const byLeft = (a: Placed, b: Placed): number => a.left - b.left || byIndex(a, b);

// Splits glyphs, already sorted along the grouping axis, into groups whose extents on that axis overlap by at least half the smaller extent.
const groups = (sorted: ReadonlyArray<Placed>, extent: (item: Placed) => readonly [number, number]): Array<Array<Placed>> => {
  const result: Array<Array<Placed>> = [];
  let current: Array<Placed> = [];
  let [low, high] = [Infinity, -Infinity];
  for (const item of sorted) {
    const [start, end] = extent(item);
    const overlap = Math.min(high, end) - Math.max(low, start);
    if (current.length > 0 && overlap >= 0 && overlap >= Math.min(end - start, high - low) / 2) {
      current.push(item);
      [low, high] = [Math.min(low, start), Math.max(high, end)];
    } else {
      if (current.length > 0) {
        result.push(current);
      }
      current = [item];
      [low, high] = [start, end];
    }
  }
  if (current.length > 0) {
    result.push(current);
  }
  return result;
};

// Splits a column into runs of glyphs that share a top, from the highest top down. The runs are made before anything is ordered by left edge, since "tops closer than SAME_TOP are equal" is not transitive and so no comparator can say it.
const topRuns = (column: ReadonlyArray<Placed>): Array<Array<Placed>> => {
  const runs: Array<Array<Placed>> = [];
  let run: Array<Placed> = [];
  let highest = Infinity;
  for (const item of column.toSorted((a, b) => b.top - a.top || byIndex(a, b))) {
    if (highest - item.top < SAME_TOP) {
      run.push(item);
    } else {
      run = [item];
      runs.push(run);
      highest = item.top;
    }
  }
  return runs;
};

const LAYOUTS: ReadonlyArray<GlyphLayout> = ['content', 'rows', 'columns-rtl'];

/**
 * Groups glyphs in reading order. Empty input returns no groups.
 * `content` returns one group in the order the content stream draws the glyphs in.
 * `rows` groups glyphs by vertical overlap of at least half the smaller extent, with rows top to bottom and glyphs within each row left to right.
 * `columns-rtl` uses the same rule for horizontal overlap, with columns right to left and glyphs within each column top to bottom. Glyphs that share a top, less than 0.01 below the highest of them, such as a tate-chu-yoko pair, read left to right.
 * A layout outside GlyphLayout throws InvalidArgumentError.
 * The layout is not detected: mixed layouts on one page, rotated pages and bidirectional text are not handled, and ruby set beside its base text becomes a row or column of its own; select the glyphs to order (by region, font or size) first.
 */
export const groupGlyphs = (glyphs: ReadonlyArray<PageGlyph>, layout: GlyphLayout): ReadonlyArray<ReadonlyArray<PageGlyph>> =>
  grouped('groupGlyphs', glyphs, layout);

const grouped = (call: string, glyphs: ReadonlyArray<PageGlyph>, layout: GlyphLayout): ReadonlyArray<ReadonlyArray<PageGlyph>> => {
  if (!LAYOUTS.includes(layout)) {
    throw new InvalidArgumentError(`${call}: layout ${shownValue(layout)} is not one of ${LAYOUTS.join(', ')}`, 'inspect-options', 'layout');
  }
  if (layout === 'content') {
    return glyphs.length === 0 ? [] : [glyphs.toSorted((a, b) => a.index - b.index)];
  }
  const items = glyphs.map(glyph => placed(glyph));
  if (layout === 'rows') {
    const sorted = items.toSorted((a, b) => b.top - a.top || byIndex(a, b));
    const rows = groups(sorted, item => [item.bottom, item.top]);
    return rows.map(row => row.toSorted(byLeft).map(item => item.glyph));
  }
  const sorted = items.toSorted((a, b) => b.right - a.right || byIndex(a, b));
  const columns = groups(sorted, item => [item.left, item.right]);
  return columns.map(column => topRuns(column).flatMap(run => run.toSorted(byLeft).map(item => item.glyph)));
};

/** Orders glyphs for reading by flattening the groups returned by {@link groupGlyphs} for the given layout. */
export const orderGlyphs = (glyphs: ReadonlyArray<PageGlyph>, layout: GlyphLayout): ReadonlyArray<PageGlyph> => grouped('orderGlyphs', glyphs, layout).flat();
