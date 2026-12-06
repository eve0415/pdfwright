import type { GlyphOutlineResult } from './fontOutlines.ts';

/** A result a GlyphOutlineCache keeps: any GlyphOutlineResult but `refused`, which fontOutlines keeps apart. */
export type CachedGlyphResult = Exclude<GlyphOutlineResult, { readonly kind: 'refused' }>;

import { pathBytes } from './glyphPath.ts';

/** The bytes of outline data a GlyphOutlineCache keeps by default: 4,194,304. */
export const DEFAULT_GLYPH_OUTLINE_CACHE_BYTES = 4_194_304;

// What any entry costs beyond its strings: the map's slot, the key's string header and the result object.
const ENTRY_BYTES = 96;
// What an outline costs beyond its arrays' contents: the path object and the two typed arrays with their buffers.
const OUTLINE_BYTES = 512;
// What a cannot-draw result costs beyond its detail's characters: the detail's own string object.
const CANNOT_DRAW_BYTES = 80;

/**
 * What an entry of the cache is counted as: 96 bytes for the entry and 2 bytes for each character of its key, for a cannot-draw result 80 bytes and 2 for each character of its detail, and for an outline 512 bytes for its path object and arrays plus the bytes the arrays hold.
 * Measured under V8, the memory retained is up to about 1.1 times what it counts: 0.97 to 1.02 for outlines of 4 to 4,000 segments in a full default cache of one kind of entry, 0.61 to 0.82 for cannot-draw results with details of 30 to 70 characters, and 1.04 to 1.10 for the small outlines renderPage keeps, 722 to 765 bytes retained for 692 to 695 counted, 4.3 to 4.4 MiB at the default 4 MiB.
 */
export const cachedBytes = (key: string, result: CachedGlyphResult): number =>
  ENTRY_BYTES +
  2 * key.length +
  (result.kind === 'outline' ? OUTLINE_BYTES + pathBytes(result.path) : result.kind === 'cannot-draw' ? CANNOT_DRAW_BYTES + 2 * result.detail.length : 0);

/**
 * The glyph outlines of one document's fonts, read once each while they fit: each result fontOutlines gives for a glyph, an outline or a reason it cannot be drawn, kept under the font's key and the glyph's index in its program.
 * It holds at most `maxBytes` (DEFAULT_GLYPH_OUTLINE_CACHE_BYTES by default) as `cachedBytes` counts them, so up to about 1.1 times that in memory: a result that would pass the bound evicts the least recently used results until it fits, and a result larger than the bound is not kept. It is dropped with the object, which a caller makes for one document, since font keys name objects of one document only.
 */
export class GlyphOutlineCache {
  readonly maxBytes: number;
  private readonly entries = new Map<string, CachedGlyphResult>();
  private bytes = 0;

  constructor(maxBytes: number = DEFAULT_GLYPH_OUTLINE_CACHE_BYTES) {
    this.maxBytes = maxBytes;
  }

  /** The bytes the kept results count for. */
  get size(): number {
    return this.bytes;
  }

  get(font: string, glyph: number): CachedGlyphResult | undefined {
    const key = `${font}#${String(glyph)}`;
    const result = this.entries.get(key);
    if (result !== undefined) {
      // A hit moves the entry to the end of the map's order, which is the order of use.
      this.entries.delete(key);
      this.entries.set(key, result);
    }
    return result;
  }

  set(font: string, glyph: number, result: CachedGlyphResult): void {
    const key = `${font}#${String(glyph)}`;
    const cost = cachedBytes(key, result);
    const previous = this.entries.get(key);
    if (previous !== undefined) {
      this.entries.delete(key);
      this.bytes -= cachedBytes(key, previous);
    }
    if (cost > this.maxBytes) {
      return;
    }
    for (const [oldest, kept] of this.entries) {
      if (this.bytes + cost <= this.maxBytes) {
        break;
      }
      this.entries.delete(oldest);
      this.bytes -= cachedBytes(oldest, kept);
    }
    this.entries.set(key, result);
    this.bytes += cost;
  }
}
