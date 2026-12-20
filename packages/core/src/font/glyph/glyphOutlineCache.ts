import type { HeldCount, HeldMultiplier } from '../../error/heldCount.ts';
import type { GlyphOutline } from '../fontFile/parseOpenTypeFont.ts';
import type { GlyphOutlineResult } from './fontOutlines.ts';
import type { GlyphPath } from './glyphPath.ts';

/** A result a GlyphOutlineCache keeps: any GlyphOutlineResult but `refused`, which fontOutlines keeps apart. */
export type CachedGlyphResult = Exclude<GlyphOutlineResult, { readonly kind: 'refused' }>;

import { HeldMirror } from '../../error/heldCount.ts';

import { glyphOutlineOf, pathBytes } from './glyphPath.ts';

/** The bytes of outline data a GlyphOutlineCache keeps by default: 4,194,304. */
export const DEFAULT_GLYPH_OUTLINE_CACHE_BYTES = 4_194_304;

// What any entry costs beyond its strings: the map's slot, the key's string header and the result object.
const ENTRY_BYTES = 96;
// What an outline costs beyond its arrays' contents: the path object and the two typed arrays with their buffers.
const OUTLINE_BYTES = 512;
// What a cannot-draw result costs beyond its detail's characters: the detail's own string object.
const CANNOT_DRAW_BYTES = 80;
// What a font the cache keeps results of costs beyond the characters of its instance key: its record, its slots in the two maps of fonts and the slot of each font object that names it.
const FONT_BYTES = 128;

/**
 * What an entry of the cache is counted as: 96 bytes for the entry and 2 bytes for each character of its key, for a cannot-draw result 80 bytes and 2 for each character of its detail, and for an outline 512 bytes for its path object and arrays plus the bytes the arrays hold.
 * Measured under V8, the memory retained is up to about 1.1 times what it counts: 0.97 to 1.02 for outlines of 4 to 4,000 segments in a full default cache of one kind of entry, 0.61 to 0.82 for cannot-draw results with details of 30 to 70 characters, and 1.04 to 1.10 for the small outlines renderPage keeps, 4.3 to 4.4 MiB at the default 4 MiB.
 */
export const cachedBytes = (key: string, result: CachedGlyphResult): number =>
  ENTRY_BYTES +
  2 * key.length +
  (result.kind === 'outline' ? OUTLINE_BYTES + pathBytes(result.path) : result.kind === 'cannot-draw' ? CANNOT_DRAW_BYTES + 2 * result.detail.length : 0);

// What a public copy of an outline costs beyond its points: the frozen copy, its segments string and its array, with the object a caller wraps it in, and what each point adds: two coordinates of a frozen array, which V8 keeps as numbers of their own where they are not integers, and a letter.
const COPY_BYTES = 320;
const COPY_POINT_BYTES = 64;

/**
 * What a public copy of an outline (`GlyphOutline`) is counted as beside its entry: 320 bytes and 64 for each point.
 * Measured on Node 26 as heap used plus ArrayBuffers after a forced collection, with the frozen object a caller wraps each copy in, at 2,000 copies of points of fractional coordinates: 269 bytes for a copy of one point, 526 of 4, 1,150 of 16, 3,596 of 64 and 224,773 of 4,096, 54.9 bytes a point, and 3,691,094 of 65,536, 56.3 a point, at 40 copies.
 */
export const copyBytes = (path: GlyphPath): number => COPY_BYTES + (path.points.length / 2) * COPY_POINT_BYTES;

/** What a held-bytes ledger with a bound of its own counts the cache at: 1.1 times what it counts, the most it was measured to hold (`cachedBytes`). */
export const GLYPH_OUTLINE_HELD: HeldMultiplier = { numerator: 11, denominator: 10 };

/** What a font whose results the cache keeps is counted as, once however many of its results are kept: 128 bytes and 2 bytes for each character of its instance key. */
export const cachedFontBytes = (instance: string): number => FONT_BYTES + 2 * instance.length;

/** What the cache keeps a font's results under: its instance key (OutlineFont `instance`). */
export interface CachedFont {
  readonly instance: string;
}

// A font with results kept: the number the keys of its entries name it by, its instance key, and how many entries it has; one with none is not in the map of fonts.
interface FontRecord {
  readonly id: number;
  readonly instance: string;
  entries: number;
}

/**
 * The glyph outlines of one document's fonts, read once each while they fit: each result fontOutlines gives for a glyph, an outline or a reason it cannot be drawn, kept under the font's instance key and the glyph's index in its program.
 * Each font with a result kept has a number of its own, which the keys of its entries hold in place of its instance key, so that looking a glyph up or keeping one builds, hashes and compares no string as long as that key, which for a font written directly in a resource dictionary holds the resource name in hexadecimal and so can pass 100,000 characters. The number is found by the font object passed, and through the instance key only the first time that object is passed or once the font's last result was evicted, so that the objects of one instance key share their results. Numbers are not reused.
 * It holds at most `maxBytes` (DEFAULT_GLYPH_OUTLINE_CACHE_BYTES by default) as `cachedBytes` and `cachedFontBytes` count them, so up to about 1.1 times that in memory: a font is counted while any of its results is kept, a result that would pass the bound evicts the least recently used results until it fits, and a result that does not fit with its font in the bound is not kept. It is dropped with the object, which a caller makes for one document, since font keys name objects of one document only.
 * With `held`, it takes through it what a result counts once it has evicted the results that make room for it and before keeping it, giving back what it evicts, and everything at `releaseHeld`.
 * With `copies: 'keep'`, each outline it keeps is kept with its public copy, `glyphOutlineOf` of its path, made once the outline fits with it and counted with it at `copyBytes`, and dropped with it, so that `copy` gives the same object for the path while its entry is kept.
 */
export class GlyphOutlineCache {
  readonly maxBytes: number;
  private readonly entries = new Map<string, CachedGlyphResult>();
  // The fonts with a result kept, by instance key and by number, and the record each font object passed was last given.
  private readonly fonts = new Map<string, FontRecord>();
  private readonly numbered = new Map<number, FontRecord>();
  private readonly records = new WeakMap<CachedFont, FontRecord>();
  private nextId = 0;
  private bytes = 0;
  private held: HeldMirror;
  private readonly copies: WeakMap<GlyphPath, GlyphOutline> | undefined;

  constructor(maxBytes: number = DEFAULT_GLYPH_OUTLINE_CACHE_BYTES, held?: HeldCount, copies: 'none' | 'keep' = 'none') {
    this.maxBytes = maxBytes;
    this.held = new HeldMirror(held);
    this.copies = copies === 'keep' ? new WeakMap() : undefined;
  }

  /** The public copy kept with the outline `path` while its entry is kept, with `copies: 'keep'`; undefined for a path of no entry kept. */
  copy(path: GlyphPath): GlyphOutline | undefined {
    return this.copies?.get(path);
  }

  // What an entry counts, with its public copy when copies are kept.
  private cost(key: string, result: CachedGlyphResult): number {
    return cachedBytes(key, result) + (this.copies !== undefined && result.kind === 'outline' ? copyBytes(result.path) : 0);
  }

  /** Gives back what the cache took through `held`, when its caller drops it. */
  releaseHeld(): void {
    this.held.to(0);
  }

  /** Takes what the cache counts through `held` in place of the count it took through before, which must have been given back (`releaseHeld`), and from then on as `held` would at construction; undefined takes through nothing. */
  holdIn(held: HeldCount | undefined): void {
    this.held = new HeldMirror(held);
    this.held.to(this.bytes);
  }

  /** Drops every result kept under the instance key `instance`. */
  dropFont(instance: string): void {
    const record = this.fonts.get(instance);
    if (record === undefined) {
      return;
    }
    const prefix = `${String(record.id)}#`;
    for (const [key, result] of this.entries) {
      if (key.startsWith(prefix)) {
        this.remove(key, result);
      }
    }
    this.held.to(this.bytes);
  }

  /** Drops every result kept. */
  clear(): void {
    for (const [key, result] of this.entries) {
      this.remove(key, result);
    }
    this.held.to(this.bytes);
  }

  /** The bytes the kept results and their fonts count for. */
  get size(): number {
    return this.bytes;
  }

  // The record of the font with results kept under the instance key of `font`, if any.
  private kept(font: CachedFont): FontRecord | undefined {
    const known = this.records.get(font);
    if (known !== undefined && known.entries > 0) {
      return known;
    }
    const found = this.fonts.get(font.instance);
    if (found !== undefined) {
      this.records.set(font, found);
    }
    return found;
  }

  get(font: CachedFont, glyph: number): CachedGlyphResult | undefined {
    const record = this.kept(font);
    if (record === undefined) {
      return undefined;
    }
    const key = `${String(record.id)}#${String(glyph)}`;
    const result = this.entries.get(key);
    if (result !== undefined) {
      // A hit moves the entry to the end of the map's order, which is the order of use.
      this.entries.delete(key);
      this.entries.set(key, result);
    }
    return result;
  }

  set(font: CachedFont, glyph: number, result: CachedGlyphResult): void {
    let record = this.kept(font);
    if (record === undefined) {
      record = this.records.get(font) ?? { id: this.nextId++, instance: font.instance, entries: 0 };
      this.records.set(font, record);
    }
    const key = `${String(record.id)}#${String(glyph)}`;
    const previous = this.entries.get(key);
    if (previous !== undefined) {
      this.remove(key, previous);
    }
    const cost = this.cost(key, result);
    const fontCost = cachedFontBytes(record.instance);
    if (cost + fontCost > this.maxBytes) {
      this.held.to(this.bytes);
      return;
    }
    for (const [oldest, kept] of this.entries) {
      if (this.bytes + cost + (record.entries > 0 ? 0 : fontCost) <= this.maxBytes) {
        break;
      }
      this.remove(oldest, kept);
    }
    // What was evicted is given back before the result is taken, so that a refusal of the result leaves the count at what is kept.
    this.held.to(this.bytes);
    this.held.to(this.bytes + cost + (record.entries > 0 ? 0 : fontCost));
    if (record.entries === 0) {
      this.fonts.set(record.instance, record);
      this.numbered.set(record.id, record);
      this.bytes += fontCost;
    }
    record.entries++;
    this.entries.set(key, result);
    this.bytes += cost;
    if (this.copies !== undefined && result.kind === 'outline') {
      this.copies.set(result.path, glyphOutlineOf(result.path));
    }
  }

  // Drops an entry, and its font, named by the number the key begins with, with the font's last entry.
  private remove(key: string, result: CachedGlyphResult): void {
    this.entries.delete(key);
    this.bytes -= this.cost(key, result);
    if (result.kind === 'outline') {
      this.copies?.delete(result.path);
    }
    const font = this.numbered.get(Number(key.slice(0, key.indexOf('#'))));
    if (font !== undefined) {
      font.entries--;
      if (font.entries === 0) {
        this.fonts.delete(font.instance);
        this.numbered.delete(font.id);
        this.bytes -= cachedFontBytes(font.instance);
      }
    }
  }
}
