import type { Quad } from '../../content/clip.ts';
import type { CoverEvent } from '../../content/contentEvents.ts';
import type { HeldCount } from '../../error/heldCount.ts';

import { ResourceLimitError } from '../../error/resourceLimitError.ts';

// A point on a rectangle's edge counts as covered.
const COVER_TOLERANCE = 1e-6;

// A rectangle over more cells than this is kept in one list that every query reads, so that adding it costs bounded work.
const MAX_CELLS_PER_COVER = 64;

// The grid has at most this many columns and rows.
const MAX_CELLS_PER_SIDE = 65_536;
const LARGE_BANDS = 64;
const MAX_COVER_COMPARISONS = 4_000_000;

interface Bounds {
  readonly left: number;
  readonly bottom: number;
  readonly right: number;
  readonly top: number;
}

const insideRectangle = ([left, bottom, right, top]: CoverEvent['rectangle'], x: number, y: number): boolean =>
  x >= left - COVER_TOLERANCE && x <= right + COVER_TOLERANCE && y >= bottom - COVER_TOLERANCE && y <= top + COVER_TOLERANCE;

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

/**
 * Opaque rectangle fills in a grid over the area the glyphs occupy, so that a point is tested only against the fills near it.
 * Fills are added in reverse content order while glyphs are visited from last to first, so that a query sees only the fills painted after the glyph it is made for.
 */
export class CoverIndex {
  private readonly bounds: Bounds;
  private readonly columns: number;
  private readonly rows: number;
  private readonly cells = new Map<number, Array<CoverEvent>>();
  private readonly rowBands = new Map<number, Array<CoverEvent>>();
  private readonly columnBands = new Map<number, Array<CoverEvent>>();
  private readonly seen = new WeakMap<CoverEvent['clip'], Set<string>>();
  private readonly held: CoverIndexHeld | undefined;
  private comparisons = 0;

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
    const rectangleKey = cover.rectangle.join(',') + (cover.leavesSpots ? ',spots' : '');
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
      if (lastBandRow - firstBandRow <= lastBandColumn - firstBandColumn) {
        addBand(this.rowBands, { first: firstBandRow, last: lastBandRow }, cover, this.held);
      } else {
        addBand(this.columnBands, { first: firstBandColumn, last: lastBandColumn }, cover, this.held);
      }
      return;
    }
    for (let row = firstRow; row <= lastRow; row++) {
      for (let column = firstColumn; column <= lastColumn; column++) {
        addTo(this.cells, row * this.columns + column, cover, this.held);
      }
    }
  }

  /** Gives back what the fills added took through the index's `held`, once the index is no longer used. */
  releaseHeld(): void {
    this.held?.release();
  }

  /** Whether a fill added so far hides the point of a glyph: the point lies in its rectangle and inside the clip it was painted under, and for a glyph that `spot` says can paint spot colorants, the fill leaves none. */
  hides(x: number, y: number, spot = false): boolean {
    const near = this.cells.get(this.row(y) * this.columns + this.column(x));
    const rows = this.rowBands.get(band(y, this.bounds.bottom, this.bounds.top));
    const columns = this.columnBands.get(band(x, this.bounds.left, this.bounds.right));
    return this.hidesAny(near, x, y, spot) || this.hidesAny(rows, x, y, spot) || this.hidesAny(columns, x, y, spot);
  }

  // Whether a fill of the list hides the point, comparing them in order up to the first that does; each comparison counts towards MAX_COVER_COMPARISONS.
  private hidesAny(covers: ReadonlyArray<CoverEvent> | undefined, x: number, y: number, spot: boolean): boolean {
    if (covers === undefined) {
      return false;
    }
    for (const cover of covers) {
      if (++this.comparisons > MAX_COVER_COMPARISONS) {
        throw new ResourceLimitError('cover-comparisons', `cover queries exceed ${String(MAX_COVER_COMPARISONS)} comparisons`);
      }
      if (!(spot && cover.leavesSpots) && insideRectangle(cover.rectangle, x, y) && cover.clip.classifyPoint(x, y) === 'inside') {
        return true;
      }
    }
    return false;
  }
}
