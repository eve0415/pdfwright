import type { HeldCount } from '../error/heldCount.ts';
import type { Matrix } from '../number/matrix.ts';
import type { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import type { PdfDirectObject, PdfReference } from '../object/pdfObject.ts';
import type { CodespaceBudget } from './cmap/cmap.ts';
import type { ReadSet } from './readSet.ts';
import type { SimpleEncoding } from './simpleFont.ts';
import type { CmapReading } from './trueType/cmapTable.ts';
import type { GlyphBoundsReading } from './trueType/glyphBounds.ts';

/** The font subtypes of ISO 32000-1:2008, Table 110, and `other` for any other value. */
export type FontSubtype = 'Type0' | 'Type1' | 'MMType1' | 'TrueType' | 'Type3' | 'other';

/** The CIDFont subtypes of ISO 32000-1:2008, Table 117, and `other` for any other value. */
export type CidFontSubtype = 'CIDFontType0' | 'CIDFontType2' | 'other';

/** Why part of a font could not be read; the codes are the font subset of the inspection warnings. */
export type FontWarningCode = 'font-unreadable' | 'cmap-unavailable' | 'to-unicode-unreadable' | 'to-unicode-range-overflow' | 'widths-unknown';

export interface FontWarning {
  readonly code: FontWarningCode;
  readonly detail: string;
  /** Set on a warning about a part of the font only text extraction reads, such as a CID-to-Unicode map, without which its glyphs are drawn as before. */
  readonly textOnly?: true;
}

/** A Type 0 font's descendant CIDFont (Table 121, DescendantFonts). */
export interface DescendantFont {
  readonly subtype: CidFontSubtype;
  readonly dictionary: PdfDictionaryEntries;
  readonly reference: PdfReference | undefined;
}

/** A rectangle [llx lly urx ury] with its corners ordered. */
export type Rectangle = readonly [number, number, number, number];

/** A glyph box wider or taller than this many ems is taken as damage rather than an outline, whether a `glyf` header, a charstring or a Type 3 glyph's d1 operator gives it. */
export const MAX_GLYPH_EMS = 16;

/** What a Type 3 font's glyphs are drawn from (Table 112). */
export interface Type3Parts {
  /** The CharProcs dictionary, whose keys are glyph names and whose values are glyph procedures. */
  readonly charProcs: PdfDictionaryEntries | undefined;
  /** The font's Resources entry as stored; absent when the glyph procedures take the page's resources. */
  readonly resources: PdfDirectObject | undefined;
  /** Whether the font has a font descriptor and every Differences name is `g` followed by uppercase hexadecimal digits. */
  readonly chromium: boolean;
  /** The font dictionary's FontBBox in glyph space, normalised (ISO 32000-1:2008, 7.9.5); undefined when absent or all zero, which Table 112 says gives no size. */
  readonly fontBBox: Rectangle | undefined;
  /** The largest horizontal displacement the font's Widths give a code, in text space and without its sign; 0 when they give none. */
  readonly widest: number;
}

/** The vertical extent of the font's glyphs in glyph space, for advance boxes; `estimated` when neither the descriptor nor the font's bounding box gives one. Like any glyph-space value, it is mapped to text space by the font's `glyphMatrix` before it is combined with a text-space width. */
export interface VerticalExtent {
  readonly descent: number;
  readonly ascent: number;
  readonly estimated: boolean;
}

/** A CIDFont glyph's metrics for writing mode 1 (ISO 32000-1:2008, 9.7.4.3): the vertical component of its displacement w1, and the position vector v from origin 0 to origin 1. */
export interface VerticalMetrics {
  readonly w1: number;
  readonly vx: number;
  readonly vy: number;
}

/**
 * One character code of a shown string and what the font says about it.
 * Displacements are in text space: a width of 0.5 moves the text position by half the font size before horizontal scaling.
 */
export interface FontGlyph {
  /** The code's bytes as shown. */
  readonly bytes: Uint8Array;
  /** The code as a big-endian number. */
  readonly code: number;
  /** False for a Type 0 code that matched no codespace range (ISO 32000-1:2008, 9.7.6.3). */
  readonly valid: boolean;
  /** The CID a Type 0 font's CMap selects. */
  readonly cid: number | undefined;
  /** The glyph index a CIDFontType2 font's CIDToGIDMap gives the CID. */
  readonly gid: number | undefined;
  /** The glyph name a simple or Type 3 font's encoding gives the code. */
  readonly glyphName: string | undefined;
  /** Whether the code selects the font's .notdef glyph: CID 0, GID 0, the name `.notdef`, a Type 3 name without a glyph procedure, or `g0` in a Type 3 font whose `chromium` is true. */
  readonly notdef: boolean;
  /** Whether a Type 3 glyph procedure paints nothing: no painting, text-showing, `Do` or inline-image operator. */
  readonly empty: boolean;
  /** The bounding box a Type 3 glyph procedure's d1 operator gives, normalised, in glyph space; undefined for d0, for an unreadable procedure and for other fonts, where the font's FontBBox stands in. */
  readonly type3Box: Rectangle | undefined;
  /** The text the code's glyph name or CID collection stands for. */
  readonly encodingText: string | undefined;
  /** The horizontal displacement w0 in text space, or undefined when the font gives no width for the code. */
  readonly width: number | undefined;
  /** The code's writing mode 1 metrics in text space, for a Type 0 font whose width for the code is known; undefined for simple fonts. */
  readonly vertical: VerticalMetrics | undefined;
  /** Whether word spacing applies: ISO 32000-1:2008, 9.3.3, "the single-byte character code 32 in a string when using a simple font or a composite font that defines code 32 as a single-byte code". */
  readonly wordSpace: boolean;
  /** The name of a predefined CMap a usecmap named and no provider supplied, when this code's CID depends on it. */
  readonly cmapUnavailable: string | undefined;
}

/**
 * A font's Encoding entry: for a simple font an encoding name, which is `other` unless it is MacRomanEncoding, WinAnsiEncoding or MacExpertEncoding (StandardEncoding is not a predefined encoding, Annex D, Table D.1), an encoding dictionary with the count of names its Differences array gives, or none, when the font program's built-in encoding applies (ISO 32000-1:2008, 9.6.6); for a Type 0 font its CMap (9.7.5), predefined or embedded as a stream.
 * `available` says whether a predefined CMap other than Identity-H and Identity-V, and any CMap a usecmap names, was supplied by the CMap provider.
 */
export type FontEncodingSummary =
  | {
      readonly kind: 'named';
      readonly name: 'MacRomanEncoding' | 'WinAnsiEncoding' | 'MacExpertEncoding' | 'other';
      readonly bytes: Uint8Array;
    }
  | { readonly kind: 'differences'; readonly base: Uint8Array | undefined; readonly differences: number }
  | { readonly kind: 'font-program' }
  | {
      readonly kind: 'cmap';
      readonly name: Uint8Array;
      readonly predefined: boolean;
      readonly embedded: boolean;
      readonly writingMode: 0 | 1;
      readonly available: boolean;
    }
  | { readonly kind: 'unreadable'; readonly reason: string };

/** The glyphs of a shown string; or why the string cannot be split, when the font's encoding is a predefined CMap no provider supplied or cannot be read. */
export type FontString =
  | {
      readonly kind: 'glyphs';
      readonly glyphs: ReadonlyArray<FontGlyph>;
      /** The bytes taken through the `held` the split was given for the glyphs it made for this string alone, which the caller gives back once it drops the glyphs; 0 without one. */
      readonly held: number;
    }
  | { readonly kind: 'cmap-unavailable'; readonly cmap: string }
  | { readonly kind: 'undecodable'; readonly reason: string };

/**
 * A font as text showing and text extraction use it: how strings split into codes, and each code's CID, glyph index, notdef state, text and width.
 * The content interpreter advances the text matrix with `width` (and the vertical metrics of writing mode 1); text extraction reads the rest.
 */
export interface FontModel {
  /** The key the font is cached under: `objectNumber.generation` for an indirect font; for a direct one, `direct:<owner>:<name hex>`, where the owner names the nearest indirect object holding the font dictionary (see `fontResourceOwner` and `graphicsStateFontOwner` in `resourceGraph/fontKey.ts`). */
  readonly key: string;
  readonly reference: PdfReference | undefined;
  readonly dictionary: PdfDictionaryEntries;
  /** Stands for the font dictionary as written: `dictionary` itself, or, for a model that keeps a copy of it without its descendant's W and W2 arrays, a mark every model its cache reads from that dictionary shares. */
  readonly written: object;
  readonly subtype: FontSubtype;
  readonly descendant: DescendantFont | undefined;
  /** BaseFont as stored. */
  readonly baseFont: Uint8Array | undefined;
  /** 0 for horizontal writing, 1 for vertical, from the Type 0 font's CMap (9.7.5.1); 0 for simple fonts. */
  readonly writingMode: 0 | 1;
  /** Glyph space to text space: FontMatrix for a Type 3 font (9.2.4), [0.001 0 0 0.001 0 0] for every other font. */
  readonly glyphMatrix: Matrix;
  readonly verticalExtent: VerticalExtent;
  /** The font descriptor's CapHeight in glyph space (ISO 32000-1:2008, Table 122), whatever its value; undefined when there is none. */
  readonly capHeight: number | undefined;
  readonly toUnicode: 'present' | 'absent' | 'unreadable';
  readonly encoding: FontEncodingSummary;
  /** What selecting a glyph of a font program reads of the Encoding entry of a simple or Type 3 font; undefined for a Type 0 font and for a font that is not a dictionary. */
  readonly glyphEncoding: SimpleEncoding | undefined;
  /** The registry–ordering–UCS2 map a Type 0 font's encoding text comes from (ISO 32000-1:2008, 9.10.2), and whether the provider supplied it. */
  readonly collectionMap: { readonly name: string; readonly available: boolean } | undefined;
  readonly type3: Type3Parts | undefined;
  readonly warnings: ReadonlyArray<FontWarning>;
  /** An object the models of one key share while the cache keeps the record of a dropped one and no edit was made since that model's last check, and for a font written directly in a resource dictionary none in the call, so that a font its cache dropped and read again with nothing edited in between is known as the same font until its next read after an edit that changed an object a model of the identity read, or its value for a font written directly, which reads it again with a new identity. */
  readonly identity: object;
  /** The identity serial the font's cache gave the model: 0 for the first identity of its key, and shared by the identities of a key the cache reads again after it forgot the key's record in a call with no edit, which read the same objects, each until its next read after any edit, which reads it again with a new identity; any other new identity takes the next value of one count for the cache, from 1, so that a serial is never given to two identities that may differ, and what a caller keeps by key and serial is never served for another such identity. */
  readonly identitySerial: number;
  /** A superset of the indirect objects whose reads decided the model (see `Recording` in loadContext.ts), shared by the models of its identity, which its cache checks against the edits made since the model's last check; undefined with `whole-call` retention, which records none. */
  readonly reads: ReadSet | undefined;
  /** The object revision before the model's load read its first object, from which an edit that changed an object in `reads` changed what the model was read from. */
  readonly loadRevision: number;
  /**
   * The Unicode `cmap` subtable of the font's embedded TrueType program (FontFile2, ISO 32000-1:2008, Table 122), read on the first call; undefined for a font that embeds no such program.
   * For a simple TrueType font the descriptor is the font's own, for a Type 0 font its CIDFontType2 descendant's. The program and its tables are kept by the font's cache, so the models of one identity serial (`identitySerial`) decode the program once between them.
   */
  readonly embeddedCmap: () => CmapReading | undefined;
  /** The glyph bounding boxes of the same embedded TrueType program, read on the first call; undefined for a font that embeds no such program. */
  readonly embeddedGlyphBounds: () => GlyphBoundsReading | undefined;
  /**
   * The text the font's ToUnicode CMap maps a glyph's code to, or undefined when it maps none (ISO 32000-1:2008, 9.10.3). A CMap that maps no code as long as the glyph's gives the text of a code of another length with the same value.
   * The text is looked up on the first call for each distinct code and kept with the model, which is read for one call, so the glyphs hold none; the text of a string destination is built then, so a caller that never asks builds none, while the strings of a bfrange array destination are decoded when the CMap is parsed. The first call for a mapped code charges the running operation's meter before building its text, and throws OperationScopeError outside one.
   */
  readonly toUnicodeText: (glyph: FontGlyph) => string | undefined;
  /**
   * Splits a shown string into its codes, checking maxGlyphs before each glyph is appended and counting a composite font's codespace checks in `codespace`, the count of the page.
   * `held`, where given, takes the bytes of each glyph the split makes for this string alone before it is made, the model keeping no store of glyphs for reuse, or a composite font's store holding MAX_CACHED_CODES codes: STRING_SIMPLE_GLYPH_BYTES or STRING_COMPOSITE_GLYPH_BYTES for each distinct code, and STRING_GLYPH_STORE_BYTES more with the first. The result's `held` gives the total; a split that throws gives it back first. A glyph a model keeps for reuse is counted by its font cache instead.
   */
  readonly glyphs: (string: Uint8Array, maxGlyphs: number, codespace: CodespaceBudget, held?: HeldCount) => FontString;
}
