import type { GlyphOutlineResult } from './fontOutlines.ts';

import { pathBytes } from './glyphPath.ts';

/** The bytes of outline data a GlyphOutlineCache keeps by default: 4,194,304. */
export const DEFAULT_GLYPH_OUTLINE_CACHE_BYTES = 4_194_304;

// What an entry costs beyond its path's arrays: its key, its result object and the map's own slot, a fixed estimate.
const ENTRY_BYTES = 64;

/** What an entry of the cache is counted as: the bytes of its path's arrays, if it has one, and 64 bytes for the entry itself. */
export const cachedBytes = (result: GlyphOutlineResult): number => ENTRY_BYTES + (result.kind === 'outline' ? pathBytes(result.path) : 0);

/**
 * The glyph outlines of one document's fonts, read once each while they fit: each result fontOutlines gives for a glyph, an outline or a reason it cannot be drawn, kept under the font's key and the glyph's index in its program.
 * It holds at most `maxBytes` (DEFAULT_GLYPH_OUTLINE_CACHE_BYTES by default) as `cachedBytes` counts them: a result that would pass the bound evicts the least recently used results until it fits, and a result larger than the bound is not kept. It is dropped with the object, which a caller makes for one document, since font keys name objects of one document only.
 */
export class GlyphOutlineCache {
  readonly maxBytes: number;
  private readonly entries = new Map<string, GlyphOutlineResult>();
  private bytes = 0;

  constructor(maxBytes: number = DEFAULT_GLYPH_OUTLINE_CACHE_BYTES) {
    this.maxBytes = maxBytes;
  }

  /** The bytes the kept results count for. */
  get size(): number {
    return this.bytes;
  }

  get(font: string, glyph: number): GlyphOutlineResult | undefined {
    const key = `${font}#${String(glyph)}`;
    const result = this.entries.get(key);
    if (result !== undefined) {
      // A hit moves the entry to the end of the map's order, which is the order of use.
      this.entries.delete(key);
      this.entries.set(key, result);
    }
    return result;
  }

  set(font: string, glyph: number, result: GlyphOutlineResult): void {
    const key = `${font}#${String(glyph)}`;
    const cost = cachedBytes(result);
    const previous = this.entries.get(key);
    if (previous !== undefined) {
      this.entries.delete(key);
      this.bytes -= cachedBytes(previous);
    }
    if (cost > this.maxBytes) {
      return;
    }
    for (const [oldest, kept] of this.entries) {
      if (this.bytes + cost <= this.maxBytes) {
        break;
      }
      this.entries.delete(oldest);
      this.bytes -= cachedBytes(kept);
    }
    this.entries.set(key, result);
    this.bytes += cost;
  }
}
