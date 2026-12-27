import type { ClipClass, Quad } from '../../content/clip.ts';
import type { CoverEvent } from '../../content/contentEvents.ts';
import type { PlateSet } from '../../content/plates.ts';
import type { HeldCount } from '../../error/heldCount.ts';

import { ALL_PLATES } from '../../content/plates.ts';
import { ResourceLimitError } from '../../error/resourceLimitError.ts';

// A point on a rectangle's edge counts as covered.
const COVER_TOLERANCE = 1e-6;

// A rectangle over more cells than this is kept in one list that every query reads, so that adding it costs bounded work.
const MAX_CELLS_PER_COVER = 64;

// The grid has at most this many columns and rows.
const MAX_CELLS_PER_SIDE = 65_536;
const LARGE_BANDS = 64;
// The comparisons of points with fills that replace every plate that one page makes, past which it is refused.
const MAX_COVER_COMPARISONS = 4_000_000;
// Those with fills that replace only some plates, past which such fills are taken to hide nothing more, so that they never have a page refused; more of them, since a glyph can need fills of several sets of plates.
const MAX_PARTIAL_COMPARISONS = 16_000_000;
// The sets of plates, one for the fills that replace every plate among them, that the lists of an index are kept for, so that a point is tested against a bounded number of lists; a fill of any further set hides nothing.
const MAX_PLATE_SETS = 64;
// The comparisons with the fills below glyphs that one page makes, past which every glyph is taken to have ink below it.
const MAX_BELOW_COMPARISONS = 4_000_000;

interface Bounds {
  readonly left: number;
  readonly bottom: number;
  readonly right: number;
  readonly top: number;
}

// Where a point lies against the part of a fill's rectangle that the clip it was painted under shows, a point on the rectangle's edge being inside it.
const placeIn = ({ rectangle: [left, bottom, right, top], clip }: CoverEvent, x: number, y: number): ClipClass =>
  x >= left - COVER_TOLERANCE && x <= right + COVER_TOLERANCE && y >= bottom - COVER_TOLERANCE && y <= top + COVER_TOLERANCE
    ? clip.classifyPoint(x, y)
    : 'outside';

// The one of `count` equal parts of low to high that the value falls in; a span that overflows to Infinity, as bounds from −1e308 to 1e308 give, has no finite part size, so the whole axis is part 0.
const partOf = (value: number, low: number, high: number, count: number): number => {
  const span = high - low;
  const at = span > 0 && span < Infinity ? Math.floor(((value - low) / span) * count) : 0;
  return Math.min(count - 1, Math.max(0, at));
};

const band = (value: number, low: number, high: number): number => partOf(value, low, high, LARGE_BANDS);

// What a CoverIndex counts for a rectangle's key among those seen under its clip, beside a byte for each character of the key: 72, above the 84 bytes a key of 19 characters and its entry in a Set held at most in the index of 50,000 to 150,000 fills after one glyph, its entry in a list left out, on Node 26, measured as heap used plus ArrayBuffers after a forced collection.
const INDEX_KEY_HELD_BYTES = 72;
// What a CoverIndex counts for a clip's Set of keys and its entry in the WeakMap of clips: 248, above the 312 bytes they held with one such key on Node 26, measured as heap used plus ArrayBuffers after a forced collection over 100,000 to 300,000 entries.
const INDEX_CLIP_HELD_BYTES = 248;
// What a CoverIndex counts for an entry of a list of fills: 12, above the 10.4 bytes an entry held as a list grows on Node 26, measured as heap used plus ArrayBuffers after a forced collection over 100,000 to 300,000 entries.
const INDEX_SLOT_HELD_BYTES = 12;
// What a CoverIndex counts for a new list of one fill under a new cell or band: 112, above the 105 bytes it and its entry in a Map held on Node 26, measured as heap used plus ArrayBuffers after a forced collection over 100,000 to 300,000 entries.
const INDEX_LIST_HELD_BYTES = 112;

// Adds `cover` to the list of `index` under `key`, making the list when there is none, after taking what that adds through `held`.
const addTo = (index: Map<number, Array<CoverEvent>>, key: number, cover: CoverEvent, held: CoverIndexHeld | undefined): void => {
  const list = index.get(key);
  held?.take(list === undefined ? INDEX_LIST_HELD_BYTES : INDEX_SLOT_HELD_BYTES);
  if (list === undefined) {
    index.set(key, [cover]);
  } else {
    list.push(cover);
  }
};

const addBand = (
  index: Map<number, Array<CoverEvent>>,
  span: { readonly first: number; readonly last: number },
  cover: CoverEvent,
  held: CoverIndexHeld | undefined,
): void => {
  for (let at = span.first; at <= span.last; at++) {
    addTo(index, at, cover, held);
  }
};

// What a CoverIndex has taken through its HeldCount, given back all at once when the index is dropped.
class CoverIndexHeld {
  private readonly held: HeldCount;
  private bytes = 0;

  constructor(held: HeldCount) {
    this.held = held;
  }

  take(bytes: number): void {
    this.held.reserve(bytes);
    this.bytes += bytes;
  }

  release(): void {
    this.held.release(this.bytes);
    this.bytes = 0;
  }
}

/** The bounds of the quads whose coordinates are all finite, or undefined when there are none; a quad that is not finite cannot be placed, so it is skipped rather than allowed to unbound the rest. */
export const quadBounds = (quads: Iterable<Quad>): Bounds | undefined => {
  let [left, bottom, right, top] = [Infinity, Infinity, -Infinity, -Infinity];
  for (const [x0, y0, x1, y1, x2, y2, x3, y3] of quads) {
    const quadLeft = Math.min(x0, x1, x2, x3);
    const quadBottom = Math.min(y0, y1, y2, y3);
    const quadRight = Math.max(x0, x1, x2, x3);
    const quadTop = Math.max(y0, y1, y2, y3);
    // Math.min and Math.max give NaN when any argument is NaN, so the four extremes are finite exactly when all eight coordinates are.
    if (Number.isFinite(quadLeft) && Number.isFinite(quadBottom) && Number.isFinite(quadRight) && Number.isFinite(quadTop)) {
      left = Math.min(left, quadLeft);
      bottom = Math.min(bottom, quadBottom);
      right = Math.max(right, quadRight);
      top = Math.max(top, quadTop);
    }
  }
  return left <= right && bottom <= top ? { left, bottom, right, top } : undefined;
};

// The set of plates whose lists come first: every plate, replaced by one fill that needs no other.
const WHOLE = 0;

/**
 * Opaque rectangle fills in a grid over the area the glyphs occupy, so that a point is tested only against the fills near it.
 * The fills that replace each set of plates have lists of their own, so that a point is tested only against fills that can replace what it is asked about, and against no more than one of a set that lies over it.
 * Fills are added in reverse content order while glyphs are visited from last to first, so that a query sees only the fills painted after the glyph it is made for.
 */
export class CoverIndex {
  private readonly bounds: Bounds;
  private readonly columns: number;
  private readonly rows: number;
  // The lists of the set at an index of `sets`, for a cell or a band, are under the index times the number of cells or bands plus that of the cell or band.
  private readonly cells = new Map<number, Array<CoverEvent>>();
  private readonly rowBands = new Map<number, Array<CoverEvent>>();
  private readonly columnBands = new Map<number, Array<CoverEvent>>();
  private readonly sets: Array<PlateSet> = [ALL_PLATES];
  // The plates that the set at each index and those after it replace together.
  private readonly reach: Array<PlateSet> = [ALL_PLATES];
  // Whether the lists of WHOLE hold a fill.
  private whole = false;
  // The fill of the set at each index that last lay over a point.
  private readonly latest: Array<CoverEvent | undefined> = [];
  private readonly seen = new WeakMap<CoverEvent['clip'], Set<string>>();
  private readonly held: CoverIndexHeld | undefined;
  private comparisons = 0;
  private partialComparisons = 0;

  /**
   * A grid over `bounds` with cells about the size that gives each of `count` glyphs one.
   * With `held`, each fill added takes what it adds to the index before it is added, until releaseHeld: INDEX_KEY_HELD_BYTES and a byte for each character of its rectangle's key among the rectangles seen under its clip, INDEX_CLIP_HELD_BYTES more for the first fill under a clip, and for each cell or band it is listed in INDEX_SLOT_HELD_BYTES, or INDEX_LIST_HELD_BYTES where it starts the list (CWE-770).
   */
  constructor(bounds: Bounds, count: number, held?: HeldCount) {
    this.bounds = bounds;
    this.held = held === undefined ? undefined : new CoverIndexHeld(held);
    const [width, height] = [bounds.right - bounds.left, bounds.top - bounds.bottom];
    const side = Math.sqrt((width * height) / Math.max(1, count));
    // A width or height that overflows to Infinity makes the cell side Infinity too, and then each axis is one cell.
    const cells = (length: number): number =>
      side > 0 && side < Infinity && length > 0 ? Math.min(MAX_CELLS_PER_SIDE, Math.max(1, Math.ceil(length / side))) : 1;
    this.columns = cells(width);
    this.rows = cells(height);
  }

  private column(x: number): number {
    return partOf(x, this.bounds.left, this.bounds.right, this.columns);
  }

  private row(y: number): number {
    return partOf(y, this.bounds.bottom, this.bounds.top, this.rows);
  }

  add(cover: CoverEvent): void {
    const [left, bottom, right, top] = cover.rectangle;
    const { bounds } = this;
    const tolerance = COVER_TOLERANCE;
    if (right < bounds.left - tolerance || left > bounds.right + tolerance || top < bounds.bottom - tolerance || bottom > bounds.top + tolerance) {
      return;
    }
    if (cover.replaces === ALL_PLATES) {
      this.insert(cover, WHOLE);
      this.whole = true;
      return;
    }
    this.insert(cover, this.setOf(cover.replaces));
  }

  // The index in `sets` of a set of plates other than the first; undefined for a new one past MAX_PLATE_SETS.
  private setOf(plates: PlateSet): number | undefined {
    const known = this.sets.indexOf(plates, WHOLE + 1);
    if (known !== -1) {
      return known;
    }
    if (this.sets.length === MAX_PLATE_SETS) {
      return undefined;
    }
    for (const at of this.reach.keys()) {
      this.reach[at] = (this.reach[at] ?? 0) | plates;
    }
    this.reach.push(plates);
    return this.sets.push(plates) - 1;
  }

  // Adds a fill to the lists of the set at an index, unless they hold one of the same rectangle under the same clip.
  private insert(cover: CoverEvent, set: number | undefined): void {
    if (set === undefined) {
      return;
    }
    const [left, bottom, right, top] = cover.rectangle;
    const { bounds } = this;
    const tolerance = COVER_TOLERANCE;
    const rectangleKey = cover.rectangle.join(',') + (set === WHOLE ? '' : `,${String(this.sets[set])}`);
    const rectangles = this.seen.get(cover.clip);
    if (rectangles?.has(rectangleKey) === true) {
      return;
    }
    this.held?.take(INDEX_KEY_HELD_BYTES + rectangleKey.length + (rectangles === undefined ? INDEX_CLIP_HELD_BYTES : 0));
    if (rectangles === undefined) {
      this.seen.set(cover.clip, new Set([rectangleKey]));
    } else {
      rectangles.add(rectangleKey);
    }
    const [firstColumn, lastColumn] = [this.column(left - tolerance), this.column(right + tolerance)];
    const [firstRow, lastRow] = [this.row(bottom - tolerance), this.row(top + tolerance)];
    if ((lastColumn - firstColumn + 1) * (lastRow - firstRow + 1) > MAX_CELLS_PER_COVER) {
      const [firstBandRow, lastBandRow] = [band(bottom - tolerance, bounds.bottom, bounds.top), band(top + tolerance, bounds.bottom, bounds.top)];
      const [firstBandColumn, lastBandColumn] = [band(left - tolerance, bounds.left, bounds.right), band(right + tolerance, bounds.left, bounds.right)];
      const bands = set * LARGE_BANDS;
      if (lastBandRow - firstBandRow <= lastBandColumn - firstBandColumn) {
        addBand(this.rowBands, { first: bands + firstBandRow, last: bands + lastBandRow }, cover, this.held);
      } else {
        addBand(this.columnBands, { first: bands + firstBandColumn, last: bands + lastBandColumn }, cover, this.held);
      }
      return;
    }
    for (let row = firstRow; row <= lastRow; row++) {
      for (let column = firstColumn; column <= lastColumn; column++) {
        addTo(this.cells, (set * this.rows + row) * this.columns + column, cover, this.held);
      }
    }
  }

  /** Gives back what the fills added took through the index's `held`, once the index is no longer used. */
  releaseHeld(): void {
    this.held?.release();
  }

  /**
   * What the fills added so far replace at the point, asked whether they hide `plates`: every plate where one fill replaces them all, `plates` where fills that replace some do so together, and otherwise none.
   * A fill replaces plates where the point lies in its rectangle and inside the clip it was painted under. Each comparison with a fill that replaces every plate counts towards MAX_COVER_COMPARISONS, past which this throws ResourceLimitError.
   */
  replaced(x: number, y: number, plates: PlateSet): PlateSet {
    let left = plates;
    // The sets after one are asked only while they can still replace together what is left.
    for (let set = WHOLE + 1; (left & ~(this.reach[set] ?? 0)) === 0; set++) {
      left = this.leftBy(set, x, y, left);
      if (left === 0) {
        return plates;
      }
    }
    for (const covers of this.whole ? this.lists(WHOLE, x, y) : []) {
      for (const cover of covers ?? []) {
        if (++this.comparisons > MAX_COVER_COMPARISONS) {
          throw new ResourceLimitError('cover-comparisons', `cover queries exceed ${String(MAX_COVER_COMPARISONS)} comparisons`);
        }
        if (placeIn(cover, x, y) === 'inside') {
          return ALL_PLATES;
        }
      }
    }
    return 0;
  }

  /** The plates among `plates` that no fill added so far replaces at the point. Once MAX_PARTIAL_COMPARISONS comparisons are made, no fill replaces any. */
  left(x: number, y: number, plates: PlateSet): PlateSet {
    let left = plates;
    for (let set = this.sets.length - 1; set >= (this.whole ? WHOLE : WHOLE + 1) && left !== 0; set--) {
      left = this.leftBy(set, x, y, left);
    }
    return left;
  }

  // The lists of a set that hold the fills near a point.
  private lists(set: number, x: number, y: number): ReadonlyArray<ReadonlyArray<CoverEvent> | undefined> {
    const { bounds, cells, rowBands, columnBands } = this;
    return [
      cells.get((set * this.rows + this.row(y)) * this.columns + this.column(x)),
      rowBands.get(set * LARGE_BANDS + band(y, bounds.bottom, bounds.top)),
      columnBands.get(set * LARGE_BANDS + band(x, bounds.left, bounds.right)),
    ];
  }

  // The plates among `plates` that the fills of a set leave at a point. Its lists are looked at only when the set holds one of the plates, which counts as a comparison when they are empty.
  private leftBy(set: number, x: number, y: number, plates: PlateSet): PlateSet {
    const replaces = this.sets[set] ?? 0;
    if ((replaces & plates) === 0 || this.partialComparisons >= MAX_PARTIAL_COMPARISONS) {
      return plates;
    }
    // The points of a glyph, and of the next, are often under one fill.
    const latest = this.latest[set];
    let lies = latest !== undefined && placeIn(latest, x, y) === 'inside';
    let compared = latest === undefined ? 0 : 1;
    for (const covers of this.lists(set, x, y)) {
      for (const cover of covers ?? []) {
        if (lies || this.partialComparisons + compared >= MAX_PARTIAL_COMPARISONS) {
          break;
        }
        compared++;
        if (placeIn(cover, x, y) === 'inside') {
          lies = true;
          this.latest[set] = cover;
        }
      }
    }
    this.partialComparisons += Math.max(1, compared);
    return lies ? plates & ~replaces : plates;
  }
}

/** Whether ink shows at a point on one of the plates. */
export type InkTest = (x: number, y: number, plates: PlateSet) => boolean;

const everywhere: InkTest = () => true;

/** The opaque rectangle fills of a page in content order, read for the ink below a glyph, in which the glyph can leave a gap. */
export class FillsBelow {
  private readonly covers: ReadonlyArray<CoverEvent>;
  private comparisons = 0;

  constructor(covers: ReadonlyArray<CoverEvent>) {
    this.covers = covers;
  }

  /**
   * The ink that the first `count` fills show within the bounds: at a point, that of each fill over it on the plates no later one of them replaces.
   * Once the page has made MAX_BELOW_COMPARISONS comparisons of a fill with bounds or a point, there is ink everywhere, so that the work is bounded and the page still read (CWE-400).
   */
  inkWithin(count: number, bounds: Bounds | undefined): InkTest {
    this.comparisons += count;
    if (bounds === undefined || this.comparisons > MAX_BELOW_COMPARISONS) {
      return everywhere;
    }
    const near = this.covers
      .slice(0, count)
      .filter(({ rectangle: [left, bottom, right, top] }) => left <= bounds.right && right >= bounds.left && bottom <= bounds.top && top >= bounds.bottom)
      .toReversed();
    return (x, y, plates) => {
      this.comparisons += near.length;
      if (this.comparisons > MAX_BELOW_COMPARISONS) {
        return true;
      }
      let open = plates;
      for (const cover of near) {
        const place = placeIn(cover, x, y);
        if (place !== 'outside' && (cover.inks & open) !== 0) {
          return true;
        }
        if (place === 'inside') {
          open &= ~cover.replaces;
        }
      }
      return false;
    };
  }
}
