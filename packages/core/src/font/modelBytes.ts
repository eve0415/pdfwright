import type { HeldCount } from '../error/heldCount.ts';

// A model's counted bytes are a fixed amount for its kind, 4,096 for a simple font and 2,048 for a Type 0 font, plus the direct values of the font dictionary, the descendant CIDFont except its W and W2 arrays, the CharProcs dictionary and a TrueType descriptor, each dictionary walked once without following references (`directBytes` in modelDictionaries.ts).
// The count includes an indirect TrueType descriptor, of which the model keeps only the FontFile2 reference.
// A name value or dictionary key counts BYTES_OBJECT_BYTES and its length more when the document holds its byte array in neither its table of shared names, at most 4,096 names of at most 127 bytes in the order it first reads them, nor its edited objects (EditedObjects `sharesName`); BoundedFonts `revise` adds them once an edit stops holding an array.
// The count also includes the glyph names its Differences give, its Widths, a CIDToGIDMap's decoded bytes, and as it grows the glyphs it keeps, each Type 3 procedure it summarises and the ToUnicode text of each code read.
// The 8,192 bytes in which a cmap keeps the set of the glyphs it maps, which only text matching builds, after the call, are not counted.
//
// Measured on Node 26 with the document's cache of parsed objects off, where a model holds its dictionaries alone, the bytes a model holds for each byte counted were at most:
// - 1.01 for a simple font with Type, Subtype and BaseFont, which counts 4,891 bytes, so 3,430 such fonts fit in MAX_FONT_CACHE_BYTES, 1.00 with one glyph kept and 0.90 with 256;
// - 0.81 for a simple font whose Encoding has 256 Differences beside 256 Widths, and 0.87 for 256 Differences names of 127 bytes;
// - 1.04 for a font whose dictionary holds 100 names of 8 bytes the document does not share, 0.96 for 100 names of 200 bytes, and 0.97 and 0.96 for a dictionary of 100 such keys of 8 and of 200 bytes;
// - 0.89 for a Type 0 font, 0.85 with 16,384 codes kept and a ToUnicode CMap, and 0.84 with the text of each code read;
// - 0.77 for a Type 3 font with 256 procedures summarised, and 0.89 for one of 32,769 CharProcs entries;
// - 0.83 for a simple TrueType font and 0.89 for a CIDFontType2 font, each with its program read, which the cache's store holds at about 1.07 bytes for each byte of the program;
// - 0.93 for Widths entries;
// - 1.00 for a font dictionary holding unread entries: arrays of up to 99,000 values, 10,000 entries and strings up to 1,000,000 bytes.
export const FONT_BYTES = 4096;
export const COMPOSITE_FONT_BYTES = 2048;
export const VALUE_BYTES = 72;
export const CONTAINER_BYTES = 224;
export const BYTES_OBJECT_BYTES: number = 224;
export const ENTRY_BYTES = 112;
export const WIDTH_BYTES = 12;
export const NAME_BYTES = 32;
export const SIMPLE_GLYPH_BYTES = 448;
export const GLYPH_STORE_BYTES = 256;
// A composite glyph's count also covers the layout in which V8 keeps a CompositeGlyph's fields in a property array apart from the object, which a process can reach depending on what it ran before: there each glyph held up to 587 bytes once its text was read, against up to 552 with its fields in the object.
export const COMPOSITE_GLYPH_BYTES = 624;
export const PROCEDURE_BYTES = 256;

/** The bytes a glyph a simple font makes for one string alone holds, counted through the `held` a split is given: SIMPLE_GLYPH_BYTES, which counts a kept glyph, and its entry in the string's own map of glyphs by code. */
export const STRING_SIMPLE_GLYPH_BYTES: number = SIMPLE_GLYPH_BYTES + 64;

/** The bytes a glyph a composite font makes for one string alone holds, counted through the `held` a split is given: COMPOSITE_GLYPH_BYTES, which counts a kept glyph, and its entry in the string's own map of glyphs by code, whose key is a string of the code's length and value. */
export const STRING_COMPOSITE_GLYPH_BYTES: number = COMPOSITE_GLYPH_BYTES + 96;

/** The bytes the map of glyphs one string alone keeps holds beside its entries, counted through the `held` a split is given when the string makes its first such glyph: GLYPH_STORE_BYTES. On Node 26 a glyph made for one string alone held at most about 430 bytes in a Type 3 font and 452 in a Type 0 font, its share of the map included. */
export const STRING_GLYPH_STORE_BYTES: number = GLYPH_STORE_BYTES;

/** The bytes one split takes through `held` for the glyphs it makes for the string alone: given back at once if the split throws, else handed to the caller with the glyphs (FontString `held`). */
export class Taken {
  private readonly held: HeldCount;
  bytes = 0;

  constructor(held: HeldCount) {
    this.held = held;
  }

  take(bytes: number): void {
    this.held.reserve(bytes);
    this.bytes += bytes;
  }

  during<T>(split: () => T): T {
    try {
      return split();
    } catch (error: unknown) {
      this.held.release(this.bytes);
      this.bytes = 0;
      throw error;
    }
  }
}
