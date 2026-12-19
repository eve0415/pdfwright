import type { CffOutlines } from '../glyph/cffOutlines.ts';
import type { GlyphPath } from '../glyph/glyphPath.ts';
import type { TrueTypeOutlines } from '../glyph/trueTypeOutlines.ts';
import type { TrueTypeCmap } from '../trueType/cmapTable.ts';
import type { TrueTypeGlyphHeader } from '../trueType/glyphBounds.ts';
import type { HheaTable, OpenTypeVerticalMetrics, Os2Table } from './fontMetrics.ts';
import type { CffOutlineInternals, OpenTypeInternals } from './openTypeInternals.ts';
import type { TextGlyphsOptions, TextOptions } from './textOptions.ts';
import type { VerticalAlternateOptions } from './verticalAlternates.ts';

import { allocateBytes } from '../../error/allocation.ts';
import { InvalidArgumentError } from '../../error/invalidArgumentError.ts';
import { ParseError } from '../../error/parseError.ts';
import { UnsupportedFeatureError } from '../../error/unsupportedFeatureError.ts';
import { hasUnitsPerEmScale } from '../cff/cffFontMatrix.ts';
import { checkCffTable } from '../cff/cffTable.ts';
import { CharstringRefusalError, cffGlyphWalks, charstringRefusalError } from '../cff/charstring.ts';
import { cffOutlinesOf } from '../glyph/cffOutlines.ts';
import { readTrueTypeOutlines } from '../glyph/trueTypeOutlines.ts';
import { readCmapTable } from '../trueType/cmapTable.ts';
import { glyphBoxes, glyphHeaders } from '../trueType/glyphBounds.ts';

import {
  checkGlyphLocations,
  readAdvances,
  readGlyphCount,
  readHead,
  readHhea,
  readName,
  readOs2,
  readPost,
  readVerticalMetrics,
  requiredTable,
} from './fontMetrics.ts';
import { fontFileLimits, readFontTables } from './fontTables.ts';
import { drawnGlyphs, missingGlyphMode } from './horizontalRun.ts';
import { isVariationSelector, registerOpenTypeInternals } from './openTypeInternals.ts';
import { shouldPlaceMarks } from './textOptions.ts';
import { baseGlyph, hasMarkCodePoints, isUnmappedIgnorable, mapCluster, sourceClusters } from './textUnits.ts';
import { verticalAlternateReader, verticalLayoutLimits } from './verticalAlternates.ts';

/** Face selection, limits and input handling for `parseOpenTypeFont`. */
export interface ParseOpenTypeFontOptions {
  /**
   * The face to read: an index from 0, or a PostScript name (`name` ID 6) compared exactly, which selects the first face that has it. A font collection needs one; a single font is face 0.
   * Selecting by name reads every face's table directory and `name` table, as `listFontFaces` does, which is at most maxFontFaces × maxFontTables directory records and maxFontNameRecords name records; selecting by index reads only that face's directory.
   */
  readonly face?: number | string;
  /** Largest size accepted for the font's tables after unwrapping, in bytes: the file's length for an sfnt or a collection, and both the totalSfntSize field and the size its tables need for a WOFF file, checked before any table is inflated; 64 MiB by default. */
  readonly maxFontBytes?: number;
  /** Largest number of entries accepted in a table directory; 256 by default. */
  readonly maxFontTables?: number;
  /** Largest number of fonts accepted in a collection header, checked before its offset array is read; 256 by default. */
  readonly maxFontFaces?: number;
  /** Largest number of `name` records read across the faces' `name` tables to select a face by name, a table that several faces list at one offset and length counted once; 1,048,576 by default. */
  readonly maxFontNameRecords?: number;
  /** Largest number of distinct lookups the `GSUB` `vert` features may name, read on the first `verticalAlternate` call; 256 by default. */
  readonly maxVerticalLookups?: number;
  /** Largest number of glyph IDs (format 1) or range records (format 2) in one Coverage table of those lookups; 16,384 by default. */
  readonly maxCoverageRecords?: number;
  /** Largest number of glyphs the Coverage tables of those lookups' single substitutions cover in all, each subtable of each distinct lookup counted, whether or not an earlier subtable already covers the glyph; 131,072 by default. */
  readonly maxVerticalSubstitutions?: number;
  /** Whether the handle keeps a copy of the input; true by default. With false the handle reads the caller's buffer, which must not change while the handle is in use. A face of a collection copies only its own tables. */
  readonly copyInput?: boolean;
}

/** The vertical metrics a font declares, in font units, as `hhea` and `OS/2` store them; descenders are negative below the baseline. */
export interface OpenTypeLineMetrics {
  /** The table `ascent`, `descent` and `lineGap` were taken from. */
  readonly source: 'hhea' | 'typo' | 'win';
  readonly hhea: { readonly ascender: number; readonly descender: number; readonly lineGap: number };
  /** `OS/2` sTypoAscender, sTypoDescender and sTypoLineGap, or undefined without an `OS/2` table that holds them. */
  readonly typo: { readonly ascender: number; readonly descender: number; readonly lineGap: number } | undefined;
  /** `OS/2` usWinAscent and usWinDescent, both positive as stored, or undefined without an `OS/2` table that holds them. */
  readonly win: { readonly ascent: number; readonly descent: number } | undefined;
  /** Whether `OS/2` fsSelection bit 7 (USE_TYPO_METRICS) is set in a version 4 or later table. */
  readonly useTypoMetrics: boolean;
}

/**
 * The embedding licensing rights of `OS/2` fsType (OpenType 1.9.1, OS/2), reported and never enforced.
 * `permission` is the usage permission of bits 0 to 3: `installable` when none is set, otherwise the least restrictive one set, as the specification says some applications assume when more than one is.
 * `noSubsetting` (bit 8) and `bitmapOnly` (bit 9) are false in a version 0 or 1 table, whose readers must ignore bits 4 to 15.
 */
export interface OpenTypeEmbedding {
  readonly fsType: number;
  readonly permission: 'installable' | 'restricted' | 'preview-and-print' | 'editable';
  readonly noSubsetting: boolean;
  readonly bitmapOnly: boolean;
}

/**
 * A glyph's outline in font units, y up, from the glyph's origin, filled with the nonzero winding number rule (ISO 32000-1:2008, 9.2.3; OpenType 1.9.1, glyf).
 * `segments` holds one letter for each segment, as `walkGeometry`'s `PaintPath` does: `m` begins a subpath at one point, `l` draws a line to one point, `q` a quadratic Bézier curve through one control point to an end point, two points in all, `c` a cubic Bézier curve through two control points to an end point, three points in all, and `h` closes the subpath, taking no point; every subpath ends in `h`.
 * TrueType outlines give `m`, `l` and `q`, the quadratic curves kept as the font stores them, and CFF outlines `m`, `l` and `c`.
 * `points` holds the segments' points in order, x then y.
 */
export interface GlyphOutline {
  readonly segments: string;
  readonly points: ReadonlyArray<number>;
}

/** A glyph `textGlyphs` lists: its ID and its origin in the units of the font size, from the run's origin, with y positive upward. */
export interface TextGlyph {
  readonly glyphId: number;
  readonly x: number;
  readonly y: number;
}

/** An OpenType font with TrueType or CFF outlines read from an sfnt, a WOFF 1.0 file or one face of a font collection. The handle and its metadata are immutable; table(tag) returns a mutable copy of the table bytes. Lengths and positions are in font units unless a member says otherwise. */
export interface OpenTypeFont<Backing extends ArrayBufferLike = ArrayBufferLike> {
  /** The container the font was read from. */
  readonly format: 'sfnt' | 'woff' | 'collection';
  /** The outline format: TrueType `glyf` outlines, or a `CFF ` table. */
  readonly outlines: 'truetype' | 'cff';
  /** `head` unitsPerEm, from 16 to 16384. */
  readonly unitsPerEm: number;
  /** `maxp` numGlyphs; glyph IDs run from 0 (.notdef) to glyphCount − 1. */
  readonly glyphCount: number;
  /**
   * The default line metrics: `OS/2` sTypoAscender, sTypoDescender and sTypoLineGap when USE_TYPO_METRICS is set in a version 4 or later `OS/2` table, as OpenType 1.9.1, OS/2, fsSelection recommends and as that chapter's rule to ignore bits 7 to 15 before version 4 requires; otherwise `hhea` ascender, descender and lineGap.
   * When `hhea` ascender and descender are both 0, the typo values are used instead, or, when those are 0 too, usWinAscent and −usWinDescent with a line gap of 0, which are the fallbacks FreeType applies to a face's ascender and descender.
   * FreeType differs in one case: it honours USE_TYPO_METRICS in an `OS/2` table older than version 4.
   * `lineMetrics.source` names the table used and `lineMetrics` holds every set of values.
   */
  readonly ascent: number;
  /** Negative below the baseline; see `ascent`. */
  readonly descent: number;
  /** See `ascent`. */
  readonly lineGap: number;
  readonly lineMetrics: OpenTypeLineMetrics;
  /** `head` xMin, yMin, xMax and yMax: the bounding box of all glyphs. */
  readonly bbox: readonly [number, number, number, number];
  /** `post` italicAngle in degrees counter-clockwise from the vertical, or undefined without a `post` table. */
  readonly italicAngle: number | undefined;
  /** `post` isFixedPitch, or undefined without a `post` table. */
  readonly isFixedPitch: boolean | undefined;
  /** `OS/2` usWeightClass, or undefined without an `OS/2` table. */
  readonly weightClass: number | undefined;
  /** `OS/2` sxHeight and sCapHeight, defined from version 2, or undefined. */
  readonly xHeight: number | undefined;
  readonly capHeight: number | undefined;
  /** `name` ID 6 and ID 1, preferring the Windows English (United States) record, or undefined when the font has none readable. */
  readonly postScriptName: string | undefined;
  readonly familyName: string | undefined;
  /** The `OS/2` fsType embedding rights, or undefined without an `OS/2` table. */
  readonly embedding: OpenTypeEmbedding | undefined;
  /** The tags of the font's tables, sorted. */
  readonly tableTags: ReadonlyArray<string>;
  /** A copy of the bytes of the table with this tag, inflated for a WOFF file, or undefined when the font has no such table. */
  readonly table: (tag: string) => Uint8Array<Backing> | undefined;
  /** The glyph ID the Unicode `cmap` subtable maps a code point to; 0 when it maps it to nothing, to a glyph past glyphCount, or when the argument is not a code point. */
  readonly glyphId: (codePoint: number) => number;
  /** Whether `glyphId(codePoint)` is not 0. */
  readonly hasGlyph: (codePoint: number) => boolean;
  /** The advance width of a glyph from `hmtx`; a glyph at or past numberOfHMetrics takes the last advance width the table lists. Throws InvalidArgumentError for an ID that is not from 0 to glyphCount − 1. */
  readonly advanceWidth: (glyphId: number) => number;
  /**
   * A glyph's ink box [xMin, yMin, xMax, yMax] in font units, returned frozen, or undefined for a glyph with no outline: an empty `loca` entry, a simple glyph whose numberOfContours is 0, or a charstring that draws nothing. No limit applies to its size.
   * For TrueType outlines it is the box the glyph's `glyf` header stores (OpenType 1.9.1, glyf, Glyph Headers), for a composite glyph too, which is the box `show` places marks by. That box covers all of the glyph's points, off-curve points included, so it contains the ink and can exceed it where an off-curve point lies outside the curve. A composite glyph whose components are all empty keeps the box its header stores.
   * The box is not moved by the glyph's `hmtx` left side bearing less its xMin, which `glyphOutline` moves the outline by, so for a glyph whose left side bearing differs from its xMin the outline lies that difference further right than the box.
   * For CFF outlines it is the box of the charstring's lines and of its curves' exact extrema, never the font's `FontBBox` (Adobe Technical Note #5177), in charstring units, which are font units because a FontMatrix that scales otherwise is refused.
   * Throws InvalidArgumentError with reason `glyph-id` for an ID outside the integer range 0 to glyphCount − 1; ParseError with reason `font-truncated` for a nonempty TrueType glyph shorter than its 10-byte header, and with reason `font-invalid` for the header of a glyph with contours, simple or composite, whose minimum exceeds its maximum on either axis; and UnsupportedFeatureError with reason `font-cff-font-matrix` for a CFF font whose FontMatrix, or Top DICT and Font DICT FontMatrix together, scale its outlines otherwise than its unitsPerEm within a thousandth or translate them, as `embedFont` refuses it, and with reason `font-glyph-bounds` for a charstring that uses the random operator.
   * A charstring whose walk the library refuses throws, in a CID-keyed font too, where `show` still draws it: ResourceLimitError with reason `font-charstring-steps` past 4,096 steps plus 64 for each byte of the glyph's charstring, UnsupportedFeatureError with reason `font-cff-seac` for the seac form of endchar in a name-keyed font, and ParseError with reason `font-invalid` for a charstring Adobe Technical Note #5177 does not allow, the seac form in a CID-keyed font included.
   */
  readonly glyphBounds: (glyphId: number) => readonly [xMin: number, yMin: number, xMax: number, yMax: number] | undefined;
  /**
   * A glyph's outline as `renderPage` draws it where `show` draws the glyph, in font units, y up, from the glyph's origin, returned as a fresh frozen value, or undefined for a glyph with no outline: an empty `loca` entry, a simple glyph whose numberOfContours is 0, a glyph whose contours and components draw no segment, or a charstring that draws nothing.
   * For TrueType outlines a run of off-curve points implies an on-curve point midway between each two of them, a composite glyph places its components by their offsets and transforms, and the outline is moved right by the glyph's `hmtx` left side bearing less its header's xMin, so that its first phantom point lies on the origin (OpenType 1.9.1, glyf, Simple Glyph Description, Composite Glyph Description and Phantom Points), from the last component that sets USE_MY_METRICS for a composite glyph that has one. `glyphBounds` keeps the stored header box, so for a glyph whose left side bearing differs from its xMin the two differ by that amount.
   * For CFF outlines the glyph is first checked as `glyphBounds` checks it, and then read in charstring units, which are font units because a FontMatrix that scales otherwise is refused (Adobe Technical Note #5177).
   * Each call reads the glyph again: the handle keeps no outline, since nothing would bound or release one kept for each glyph read (CWE-770), so a caller that draws a glyph more than once keeps the value it was given.
   * Throws as `glyphBounds` does, but with reason `font-glyph-outline` in place of `font-glyph-bounds` for a charstring that uses the random operator, whose value Adobe Technical Note #5177 leaves to the implementation, and also with ResourceLimitError reason `font-charstring-steps` where `glyphBounds` gives a box, for a CFF glyph that calls a subroutine more than once: drawing walks each call, where the check reuses the effect of a call made before in the same state, and `renderPage` draws nothing for such a glyph; ParseError with reason `font-truncated` or `font-invalid` for damaged TrueType glyph data; and ResourceLimitError with reason `glyph-outline-points`, `glyph-outline-contours`, `glyph-outline-components` or `glyph-outline-depth` for an outline of more than 65,536 points or 16,384 contours, or a TrueType glyph that places more than 4,096 component records or nests composite glyphs more than 16 deep.
   */
  readonly glyphOutline: (glyphId: number) => GlyphOutline | undefined;
  /**
   * A glyph’s vertical advance height, signed top side bearing and Y origin in font units, returned as an immutable object, or undefined when the font has neither `vhea` nor `vmtx`.
   * For TrueType, the origin is the glyph’s `glyf` yMax plus its top side bearing, using zero for yMax when the glyph has no outline data.
   * For composite glyphs with `USE_MY_METRICS`, the values still come from the composite’s own `vmtx` metrics and `glyf` bounds.
   * OpenType 1.9.1, `glyf`, Composite Glyph Description, limits the flag to horizontal metrics, so a rasteriser that applies it vertically can report different values.
   * For CFF, the origin comes from `VORG` when present, otherwise from the top of the charstring’s box after its FontMatrix, in font units, plus its top side bearing, using zero for an empty outline; a tolerated shear of y by x moves that top by the shear times the box’s left or right edge, whichever gives the higher top, so the origin is taken from the sheared box and can lie above the sheared outline’s top by at most the shear’s magnitude times the box’s width.
   * The origin falls back to the `OS/2` typographic ascender (sTypoAscender), then the `hhea` ascender, for a refused charstring walk, a charstring that uses `random`, a scaled box wider or taller than 16 ems, a top more than 16 ems above or below the baseline, or a FontMatrix that translates, has an axis scale that is not positive, or shears by more than a thousandth of 1 / unitsPerEm, the tolerance `embedFont` admits.
   * Throws InvalidArgumentError with reason `glyph-id` for an ID outside the integer range 0 to glyphCount − 1, or ParseError with reason `font-truncated` for a nonempty TrueType glyph with an incomplete header.
   */
  readonly verticalMetrics: (glyphId: number) => OpenTypeVerticalMetrics | undefined;
  /**
   * The vertical alternate of a glyph: the glyph the single substitutions of the `GSUB` `vert` feature turn it into, or the glyph itself when they do not substitute it or the font has no `GSUB` table.
   * Only `vert` is read, not `vrt2`. The feature registry describes `vrt2` as a superset of `vert` that also substitutes rotated forms of proportional glyphs, which a text engine that rotates such text itself does not want, and fonts give `vrt2` fewer vertical forms than `vert`: in Noto CJK, `vrt2` leaves ： horizontal in the Japanese face, ！：；？ in the Korean face and the curly quotes in the Chinese faces. A text engine that sets upright glyphs top to bottom, HarfBuzz among them, applies `vert`.
   * The script and language system come from `options`: the requested script's Script table, else the `DFLT` one (OpenType Layout Common Table Formats, ScriptList table), else the `latn` one as HarfBuzz falls back; within it the requested language system, else the default one (Script table); and the `vert` features it lists, with its required feature when that is `vert` (LangSys table), the lookups of every listed one applying where HarfBuzz applies the first. Beyond the specification and as HarfBuzz reads a font, a NULL Script or LangSys record offset selects an empty table, and when no Script table is found or the language system lists no `vert` feature, the first `vert` feature of the FeatureList applies as well. A font such as IPAGothic that lists only `hani`, `kana` and `latn` is read through `latn` without a script.
   * The lookups of the selected features apply once each in LookupList order, each to the result of the one before, and within a lookup the first subtable whose Coverage holds the glyph decides. Single substitution (lookup type 1, formats 1 and 2) is the only lookup type read, directly or wrapped in an extension lookup (type 7); a lookup of another type substitutes nothing. Lookup flags are not applied, since they need GDEF, which is not read, and a FeatureVariations table is not read.
   * `GSUB` is checked and read on the first call, whatever it selects: its header and three lists, every Script table and the LangSys tables they name, and every lookup a `vert` feature names, whose substitutions the handle keeps; a language system's features are resolved to its lookups on the first call that selects it. A malformed header, list, `vert` Feature table or lookup refuses every call; a malformed Script or LangSys table is refused only by the calls that select it, whichever selections came first. A feature index past the FeatureList is skipped, as HarfBuzz skips it. A NULL offset to a Feature, Lookup, Coverage or other subtable is never read as the offset of data: it names a table that adds nothing, except in an extension lookup with another subtable that wraps one, which a NULL subtable offset leaves substituting nothing and a NULL extensionOffset refuses, as HarfBuzz drops that lookup or the whole table. A list or table that would take the sum of their sizes past the bytes `GSUB` holds overlaps another and is refused without being counted, the Script tables and then the LangSys tables counted in offset order, so the reads of every call together are linear in the table's bytes and the glyphs its Coverage tables cover; resolving a language system makes Set additions linear in its LangSys table and the Feature tables it names, the first `vert` feature included, about maxVerticalLookups/2 per byte of `GSUB` at most over every language system.
   * Nothing else of `GSUB` is read: no other substitution, kerning or shaping is done.
   * Throws InvalidArgumentError with reason `glyph-id` for an ID outside the integer range 0 to glyphCount − 1, or with reason `layout-tag` for a tag that is not one to four printable ASCII characters; ParseError with reason `font-truncated` or `font-invalid` and an offset in `GSUB` for a malformed structure it reads; and ResourceLimitError past maxVerticalLookups, maxCoverageRecords or maxVerticalSubstitutions. A `GSUB` table that fails to read throws the same error on every call.
   */
  readonly verticalAlternate: (glyphId: number, options?: VerticalAlternateOptions) => number;
  /**
   * The advance width of a string at a font size, in the units of the size: the sum of the advance widths of its glyphs, divided by unitsPerEm and then multiplied by fontSize, so a width that a double can hold is finite at any size.
   * Measures a base and its following marks as `show` draws them. Uses NFC composition for clusters with attached nonspacing or enclosing marks and code points assigned by Unicode 16.0 when the composed glyphs exist. It preserves singleton mappings and explicit variation sequences.
   * Attached nonspacing and enclosing marks left after composition have zero advance with marks: 'place' (the default), or their nominal advance with marks: 'leave'.
   * An unmapped character that advances, including an unpaired surrogate, uses glyph 0 (.notdef), except that an unmapped character with the Default_Ignorable_Code_Point property, such as U+200B, U+200D, U+2060, U+FEFF or U+00AD, adds nothing, since such a character is ignored in rendering unless the font supports it (UAX #44, 5.3, Table 9).
   * Applies no substitution, kerning or ligatures, and reads no GPOS or GDEF; of GSUB, only verticalAlternate reads the vertical alternates. For text shaped separately and drawn with `drawGlyphs`, measure the supplied advances.
   * A variation selector (U+FE00 to U+FE0F, U+E0100 to U+E01EF, or a Mongolian free variation selector U+180B to U+180D or U+180F) adds nothing; when the font's format 14 subtable maps it and the code point before it to a glyph of their own, that glyph's advance replaces the advance of the code point before it.
   * Throws InvalidArgumentError when fontSize is not a finite number of 0 or more, or with reason text-marks for an invalid marks value. A combining cluster over 256 UTF-16 code units throws ResourceLimitError with reason glyph-cluster-text.
   */
  readonly textWidth: (text: string, fontSize: number, options?: TextOptions) => number;
  /**
   * The ink box [xMin, yMin, xMax, yMax] of a string as `show` draws it with a horizontal handle, in the units of the size from the run's origin, returned frozen, or undefined when no glyph drawn has an outline, as for the empty string or a space.
   * It lays the string out as `show` does with `missingGlyph: 'notdef'`, as `textWidth` measures it: the same clusters, compositions and variation sequences, glyph 0 (.notdef) for an unmapped character that advances, nothing for an unmapped default-ignorable one, and attached marks placed over their base by the boxes `show` places them by with marks: 'place' (the default), or drawn after it at their nominal advances with marks: 'leave'.
   * It is the union of the `glyphBounds` box of each glyph drawn, divided by unitsPerEm and multiplied by fontSize: a glyph that advances is placed at the sum of the advance widths before it, and a placed mark at its base's origin moved by the offset `show` writes for it, so a trailing space does not widen the box.
   * Character spacing, word spacing, horizontal scaling and rise are taken as 0, 0, 100 and 0, as `textWidth` takes them, and the box is exact, before the rounding to the document's fractionDigits that content applies. At fontSize 0 a string with ink gives [0, 0, 0, 0]. For text shaped separately and drawn with `drawGlyphs`, place each glyph's `glyphBounds` at the positions supplied.
   * Throws as `textWidth` does for fontSize, marks and a combining cluster over 256 UTF-16 code units, and as `glyphBounds` does for a glyph drawn, so a CFF glyph whose walk the library refuses or that uses random throws even where `show` still draws it, and a CFF font whose FontMatrix does not scale by unitsPerEm throws for any glyph.
   */
  readonly inkBounds: (text: string, fontSize: number, options?: TextOptions) => readonly [xMin: number, yMin: number, xMax: number, yMax: number] | undefined;
  /**
   * The glyphs `show` draws for a string with a horizontal handle, in the order it draws them, each with its origin in the units of the size from the run's origin, y positive upward, returned as a frozen array of frozen objects.
   * It lays the string out as `show` and `inkBounds` do: the same clusters, compositions and variation sequences, and attached marks placed over their base with marks: 'place' (the default), each drawn before its base at the base's origin moved by the offset `show` writes for it, or drawn after the base at their nominal advances with marks: 'leave'. A glyph that is not a placed mark is at the sum of the advance widths before it, divided by unitsPerEm and multiplied by fontSize. A space is listed, though it has no outline.
   * missingGlyph is 'throw' by default, as for `show`, so an unmapped character throws MissingGlyphError; with 'notdef' it gives glyph 0 (.notdef), and an unmapped character with the Default_Ignorable_Code_Point property gives no entry.
   * Character spacing, word spacing, horizontal scaling and rise are taken as 0, 0, 100 and 0, as `textWidth` takes them, and the positions are exact, before the rounding to the document's fractionDigits that content applies. At fontSize 0 every glyph is at (0, 0).
   * To draw the run, place each glyph's `glyphOutline`, multiplied by fontSize divided by unitsPerEm, at its origin. Text shaped separately and drawn with `drawGlyphs` needs no layout: its caller holds the glyph IDs and positions already.
   * Throws as `textWidth` does for fontSize, marks and a combining cluster over 256 UTF-16 code units, and InvalidArgumentError with reason `text-missing-glyph` for a missingGlyph value other than 'throw' and 'notdef'.
   */
  readonly textGlyphs: (text: string, fontSize: number, options?: TextGlyphsOptions) => ReadonlyArray<TextGlyph>;
}

// OpenType 1.9.1, OS/2, fsType: bits 0 to 3 hold one usage permission, bit 8 forbids subsetting and bit 9 allows only bitmaps to be embedded.
const embeddingOf = (os2: Os2Table): OpenTypeEmbedding => {
  const { fsType } = os2;
  const permission = (fsType & 0x8) !== 0 ? 'editable' : (fsType & 0x4) !== 0 ? 'preview-and-print' : (fsType & 0x2) !== 0 ? 'restricted' : 'installable';
  const later = os2.version >= 2;
  return Object.freeze({ fsType, permission, noSubsetting: later && (fsType & 0x1_00) !== 0, bitmapOnly: later && (fsType & 0x2_00) !== 0 });
};

const lineMetricsOf = (hhea: HheaTable, os2: Os2Table | undefined): OpenTypeLineMetrics => {
  const typo = os2?.typo;
  const win = os2?.win;
  const useTypoMetrics = os2?.useTypoMetrics ?? false;
  const hheaZero = hhea.ascender === 0 && hhea.descender === 0;
  const source =
    typo !== undefined && (useTypoMetrics || (hheaZero && (typo.ascender !== 0 || typo.descender !== 0)))
      ? 'typo'
      : hheaZero && win !== undefined && (typo === undefined || (typo.ascender === 0 && typo.descender === 0))
        ? 'win'
        : 'hhea';
  return Object.freeze({
    source,
    hhea: Object.freeze({ ascender: hhea.ascender, descender: hhea.descender, lineGap: hhea.lineGap }),
    typo: typo === undefined ? undefined : Object.freeze({ ...typo }),
    win: win === undefined ? undefined : Object.freeze({ ...win }),
    useTypoMetrics,
  });
};

const lineValues = (metrics: OpenTypeLineMetrics): readonly [number, number, number] => {
  if (metrics.source === 'typo' && metrics.typo !== undefined) {
    return [metrics.typo.ascender, metrics.typo.descender, metrics.typo.lineGap];
  }
  if (metrics.source === 'win' && metrics.win !== undefined) {
    return [metrics.win.ascent, -metrics.win.descent, 0];
  }
  return [metrics.hhea.ascender, metrics.hhea.descender, metrics.hhea.lineGap];
};

const readCmap = (table: Uint8Array): TrueTypeCmap => {
  let reading: ReturnType<typeof readCmapTable>;
  try {
    reading = readCmapTable(table);
  } catch (error) {
    if (error instanceof ParseError) {
      throw new ParseError(`the cmap table is damaged: ${error.message}`, error.offset, 'font-invalid');
    }
    throw error;
  }
  if (reading.kind === 'absent') {
    throw new UnsupportedFeatureError('the cmap table has no Unicode subtable of format 4 or 12', 'font-cmap');
  }
  return reading.cmap;
};

type GlyphBox = readonly [xMin: number, yMin: number, xMax: number, yMax: number];

// OpenType 1.9.1, glyf, Glyph Headers: a simple glyph whose numberOfContours is 0 draws nothing, whatever box its header states.
const trueTypeGlyphBox =
  (header: (glyph: number) => TrueTypeGlyphHeader) =>
  (glyph: number): GlyphBox | undefined => {
    const read = header(glyph);
    if (read === 'empty' || read.contours === 0) {
      return undefined;
    }
    const [xMin, yMin, xMax, yMax] = read.box;
    if (xMin > xMax || yMin > yMax) {
      throw new ParseError(`the glyf header of glyph ${String(glyph)} has a minimum above its maximum`, read.offset + 2, 'font-invalid');
    }
    return Object.freeze([xMin, yMin, xMax, yMax] as const);
  };

// The check `glyphBounds` and `glyphOutline` make of a CFF glyph, which refuses a charstring that uses random with `reason`, and the glyph's box.
const cffGlyphBox = (
  { cff, cffWalks }: Pick<CffOutlineInternals, 'cff' | 'cffWalks'>,
  unitsPerEm: number,
): ((glyph: number, reason: 'font-glyph-bounds' | 'font-glyph-outline') => GlyphBox | undefined) => {
  let scaled: boolean | undefined;
  return (glyph, reason) => {
    scaled ??= hasUnitsPerEmScale(cff, unitsPerEm);
    if (!scaled) {
      throw new UnsupportedFeatureError(
        "the CFF FontMatrix does not scale the outlines by the font's unitsPerEm, so charstring units are not font units",
        'font-cff-font-matrix',
      );
    }
    const refusal = cffWalks.refusal(glyph);
    if (refusal !== undefined) {
      throw charstringRefusalError(refusal, cff.keying);
    }
    const box = cffWalks.glyphSpaceBounds(glyph);
    if (box === 'undetermined') {
      throw new UnsupportedFeatureError(`the charstring of glyph ${String(glyph)} uses the random operator, so its outline is not determined`, reason);
    }
    if (box === undefined || box === 'empty') {
      return undefined;
    }
    const [xMin, yMin, xMax, yMax] = box;
    return Object.freeze([xMin, yMin, xMax, yMax] as const);
  };
};

// The letters of GlyphOutline's segments, by the verbs of glyphPath.ts: MOVE, LINE, QUADRATIC, CUBIC and CLOSE.
const SEGMENT_LETTERS = 'mlqch';

// A path as the frozen GlyphOutline it gives, or undefined for one with no segment.
const glyphOutlineOf = ({ verbs, points }: GlyphPath): GlyphOutline | undefined => {
  if (verbs.length === 0) {
    return undefined;
  }
  let segments = '';
  for (const verb of verbs) {
    segments += SEGMENT_LETTERS[verb] ?? '';
  }
  return Object.freeze({ segments, points: Object.freeze(Array.from(points)) });
};

const checkCffOutlines = (table: Uint8Array, glyphCount: number, unitsPerEm: number): Pick<CffOutlineInternals, 'cff' | 'cffWalks'> => {
  const cff = checkCffTable(table, glyphCount);
  return { cff, cffWalks: cffGlyphWalks(table, cff, unitsPerEm) };
};

/**
 * Reads an OpenType font file with TrueType or CFF outlines, a raw sfnt, a W3C WOFF File Format 1.0 file or one face of a font collection (`ttcf`) that `face` selects, and returns a handle for measuring text with it.
 * The font needs the `head`, `hhea`, `hmtx`, `maxp` and `cmap` tables, `loca` and `glyf` for TrueType outlines and `CFF ` for CFF outlines, and reads `OS/2`, `post` and `name` when present. Glyph lookup searches the decoded `cmap` ranges and reads one additional field for format 4 glyphIdArray entries, advanceWidth reads a decoded array, and textWidth maps and measures the glyphs of each cluster.
 * Vertical metrics use `vhea` and `vmtx` together, plus `VORG` when present for CFF outlines. The number of long metrics and the number of origin overrides are each bounded by `maxp` numGlyphs.
 * The `CFF ` table's header, INDEXes, DICTs, charset, FDArray, FDSelect, Private DICTs and subroutine INDEXes are checked without reading any charstring, and advance widths come from `hmtx` for both outline formats.
 * Malformed files throw ParseError with a `font-*` reason; CFF2 outlines (`font-cff2`), a synthetic CFF font (`font-cff-synthetic`), WOFF2 and fonts with no Unicode `cmap` subtable throw UnsupportedFeatureError; a collection without `face` throws InvalidArgumentError with reason `font-face-required`, and a face the file does not have with reason `font-face`; a font past `maxFontBytes`, `maxFontTables`, `maxFontFaces` or `maxFontNameRecords`, or a format 14 `cmap` subtable of more than 16,384 selector records, ranges and mappings, throws ResourceLimitError.
 */
export const parseOpenTypeFont = (data: Uint8Array, options: ParseOpenTypeFontOptions = {}): OpenTypeFont<ArrayBuffer> => {
  const { format, outlines, tables } = readFontTables(data, fontFileLimits(options), options.face);
  const verticalLimits = verticalLayoutLimits(options);
  const headValues = readHead(requiredTable(tables, 'head'));
  const glyphCount = readGlyphCount(requiredTable(tables, 'maxp'), outlines);
  const hhea = readHhea(requiredTable(tables, 'hhea'), glyphCount);
  const advances = readAdvances(requiredTable(tables, 'hmtx'), hhea, glyphCount);
  const cff = outlines === 'truetype' ? undefined : checkCffOutlines(requiredTable(tables, 'CFF '), glyphCount, headValues.unitsPerEm);
  if (outlines === 'truetype') {
    checkGlyphLocations(requiredTable(tables, 'loca'), requiredTable(tables, 'glyf'), headValues, glyphCount);
  }
  const cmap = readCmap(requiredTable(tables, 'cmap'));
  const os2Table = tables.get('OS/2');
  const os2 = os2Table === undefined ? undefined : readOs2(os2Table);
  const verticalMetrics = readVerticalMetrics(tables, glyphCount, outlines, headValues.longOffsets, os2?.typo?.ascender ?? hhea.ascender, cff?.cffWalks.yMax);
  const postTable = tables.get('post');
  const post = postTable === undefined ? undefined : readPost(postTable);
  const nameTable = tables.get('name');
  const names = nameTable === undefined ? undefined : readName(nameTable);
  const lineMetrics = lineMetricsOf(hhea, os2);
  const [ascent, descent, lineGap] = lineValues(lineMetrics);
  const lastAdvance = advances[hhea.longMetrics - 1] ?? 0;
  const advance = (glyph: number): number => (glyph < hhea.longMetrics ? (advances[glyph] ?? 0) : lastAdvance);
  const glyphId = (codePoint: number): number => {
    if (!Number.isInteger(codePoint) || codePoint < 0 || codePoint > 0x10_ff_ff) {
      return 0;
    }
    const glyph = cmap.glyph(codePoint) ?? 0;
    return glyph < glyphCount ? glyph : 0;
  };
  const verticalAlternates = verticalAlternateReader(tables.get('GSUB'), glyphCount, verticalLimits);
  const glyphBox =
    cff === undefined
      ? trueTypeGlyphBox(glyphHeaders(requiredTable(tables, 'loca'), requiredTable(tables, 'glyf'), headValues.longOffsets))
      : cffGlyphBox(cff, headValues.unitsPerEm);
  // The readers `renderPage` draws glyphs with, built on the first glyphOutline call from the tables and the checked CFF layout read above.
  let trueTypeReader: TrueTypeOutlines | undefined;
  let cffReader: CffOutlines | undefined;
  const glyphPath = (glyph: number): GlyphPath => {
    if (cff === undefined) {
      trueTypeReader ??= readTrueTypeOutlines(tag => tables.get(tag));
      // Refusing every component keeps none in the reader, so the handle holds no outline between calls.
      return trueTypeReader.outline(glyph, undefined, () => false).path;
    }
    cffReader ??= cffOutlinesOf(requiredTable(tables, 'CFF '), cff.cff);
    try {
      return cffReader.outline(glyph).path;
    } catch (error) {
      // The reader never reuses a subroutine's walk, so it can pass the step limit on a glyph whose checked walk reused one and stayed under it.
      if (error instanceof CharstringRefusalError) {
        throw charstringRefusalError(error, cff.cff.keying);
      }
      throw error;
    }
  };
  // The boxes `show` places marks by (embedFont.ts, fontObjects.ts), in ems.
  const placementBounds =
    cff === undefined
      ? glyphBoxes(requiredTable(tables, 'loca'), requiredTable(tables, 'glyf'), headValues.longOffsets, glyphCount, headValues.unitsPerEm)
      : cff.cffWalks.bounds;
  const internals: OpenTypeInternals =
    cff === undefined
      ? { outlines: 'truetype', tables, cmap, longOffsets: headValues.longOffsets, longMetrics: hhea.longMetrics, verticalAlternates }
      : { outlines: 'cff', tables, cmap, longMetrics: hhea.longMetrics, ...cff, verticalAlternates };
  const font: OpenTypeFont<ArrayBuffer> = Object.freeze({
    format,
    outlines,
    unitsPerEm: headValues.unitsPerEm,
    glyphCount,
    ascent,
    descent,
    lineGap,
    lineMetrics,
    bbox: Object.freeze(headValues.bbox),
    italicAngle: post?.italicAngle,
    isFixedPitch: post?.isFixedPitch,
    weightClass: os2?.weightClass,
    xHeight: os2?.xHeight,
    capHeight: os2?.capHeight,
    postScriptName: names?.postScriptName,
    familyName: names?.familyName,
    embedding: os2 === undefined ? undefined : embeddingOf(os2),
    tableTags: Object.freeze([...tables.keys()].toSorted()),
    table: (tag: string): Uint8Array<ArrayBuffer> | undefined => {
      const bytes = tables.get(tag);
      if (bytes === undefined) {
        return undefined;
      }
      // A copy that owns its memory, where slice on a subclass such as Node.js Buffer returns a view.
      const copy = allocateBytes(bytes.length, 'a copy of a font table');
      copy.set(bytes);
      return copy;
    },
    glyphId,
    hasGlyph: (codePoint: number): boolean => glyphId(codePoint) !== 0,
    advanceWidth: (glyph: number): number => {
      if (!Number.isInteger(glyph) || glyph < 0 || glyph >= glyphCount) {
        throw new InvalidArgumentError(`glyph ID ${String(glyph)} is not from 0 to ${String(glyphCount - 1)}`);
      }
      return advance(glyph);
    },
    glyphBounds: (glyph: number): GlyphBox | undefined => {
      if (!Number.isInteger(glyph) || glyph < 0 || glyph >= glyphCount) {
        throw new InvalidArgumentError(`glyph ID ${String(glyph)} is not from 0 to ${String(glyphCount - 1)}`, 'glyph-id');
      }
      return glyphBox(glyph, 'font-glyph-bounds');
    },
    glyphOutline: (glyph: number): GlyphOutline | undefined => {
      if (!Number.isInteger(glyph) || glyph < 0 || glyph >= glyphCount) {
        throw new InvalidArgumentError(`glyph ID ${String(glyph)} is not from 0 to ${String(glyphCount - 1)}`, 'glyph-id');
      }
      // The check glyphBounds makes refuses a CFF glyph as `show` refuses it, before the reader, which draws seac, reads it.
      return glyphBox(glyph, 'font-glyph-outline') === undefined ? undefined : glyphOutlineOf(glyphPath(glyph));
    },
    verticalMetrics: (glyph: number): OpenTypeVerticalMetrics | undefined => {
      if (!Number.isInteger(glyph) || glyph < 0 || glyph >= glyphCount) {
        throw new InvalidArgumentError(`glyph ID ${String(glyph)} is not from 0 to ${String(glyphCount - 1)}`, 'glyph-id');
      }
      return verticalMetrics?.(glyph);
    },
    verticalAlternate: (glyph: number, alternateOptions?: VerticalAlternateOptions): number => {
      if (!Number.isInteger(glyph) || glyph < 0 || glyph >= glyphCount) {
        throw new InvalidArgumentError(`glyph ID ${String(glyph)} is not from 0 to ${String(glyphCount - 1)}`, 'glyph-id');
      }
      return verticalAlternates.alternate(glyph, alternateOptions);
    },
    textWidth: (text: string, fontSize: number, options?: TextOptions): number => {
      const placeMarks = shouldPlaceMarks(options?.marks);
      if (!Number.isFinite(fontSize) || fontSize < 0) {
        throw new InvalidArgumentError('fontSize must be a finite number of 0 or more');
      }
      let units = 0;
      if (hasMarkCodePoints(text)) {
        for (const cluster of sourceClusters(text)) {
          for (const glyph of mapCluster(cluster.units, font, internals).glyphs) {
            if ((!placeMarks || !glyph.mark) && !isUnmappedIgnorable(glyph.glyph, glyph.codePoint)) {
              units += advance(glyph.glyph);
            }
          }
        }
        return (units / headValues.unitsPerEm) * fontSize;
      }
      // The code point before a variation selector and its advance; a base of -1 means there is none.
      let base = -1;
      let baseAdvance = 0;
      for (const character of text) {
        const codePoint = character.codePointAt(0) ?? 0;
        if (isVariationSelector(codePoint)) {
          // OpenType 1.9.1, cmap, format 14: a non-default UVS entry maps the sequence of a base character and this selector to a glyph of its own.
          const variant = base === -1 ? undefined : cmap.variant(base, codePoint);
          if (typeof variant === 'number' && variant > 0 && variant < glyphCount) {
            units += advance(variant) - baseAdvance;
          }
          base = -1;
          continue;
        }
        const glyph = baseGlyph(font, codePoint);
        baseAdvance = isUnmappedIgnorable(glyph, codePoint) ? 0 : advance(glyph);
        units += baseAdvance;
        base = codePoint;
      }
      // Scaling to the em first keeps a width that fits a double finite at any size.
      return (units / headValues.unitsPerEm) * fontSize;
    },
    inkBounds: (text: string, fontSize: number, options?: TextOptions): GlyphBox | undefined => {
      const placeMarks = shouldPlaceMarks(options?.marks);
      if (!Number.isFinite(fontSize) || fontSize < 0) {
        throw new InvalidArgumentError('fontSize must be a finite number of 0 or more');
      }
      const { unitsPerEm } = headValues;
      let box: [number, number, number, number] | undefined;
      for (const { glyph, pen, mark } of drawnGlyphs(text, font, internals, placeMarks, placementBounds, 'notdef')) {
        const ink = font.glyphBounds(glyph);
        if (ink !== undefined) {
          // ISO 32000-1:2008, 9.4.3–9.4.4: a mark is shown at its base's origin moved by thousandths of an em, as showCommands writes it with TJ and Ts.
          const [dx, dy] = mark === undefined ? [0, 0] : [mark.x / 1000, mark.y / 1000];
          const [xMin, yMin, xMax, yMax] = [
            ((pen + ink[0]) / unitsPerEm + dx) * fontSize,
            (ink[1] / unitsPerEm + dy) * fontSize,
            ((pen + ink[2]) / unitsPerEm + dx) * fontSize,
            (ink[3] / unitsPerEm + dy) * fontSize,
          ];
          box = box === undefined ? [xMin, yMin, xMax, yMax] : [Math.min(box[0], xMin), Math.min(box[1], yMin), Math.max(box[2], xMax), Math.max(box[3], yMax)];
        }
      }
      // Adding 0 turns a negative zero, which a size of 0 gives a negative edge, into 0.
      return box === undefined ? undefined : Object.freeze([box[0] + 0, box[1] + 0, box[2] + 0, box[3] + 0] as const);
    },
    textGlyphs: (text: string, fontSize: number, options?: TextGlyphsOptions): ReadonlyArray<TextGlyph> => {
      const placeMarks = shouldPlaceMarks(options?.marks);
      if (!Number.isFinite(fontSize) || fontSize < 0) {
        throw new InvalidArgumentError('fontSize must be a finite number of 0 or more');
      }
      const missingGlyph = missingGlyphMode(options?.missingGlyph);
      const { unitsPerEm } = headValues;
      return Object.freeze(
        drawnGlyphs(text, font, internals, placeMarks, placementBounds, missingGlyph).map(({ glyph, pen, mark }) => {
          // ISO 32000-1:2008, 9.4.3–9.4.4, as inkBounds places a mark.
          const [dx, dy] = mark === undefined ? [0, 0] : [mark.x / 1000, mark.y / 1000];
          // Adding 0 turns a negative zero, which a size of 0 gives a mark placed left of or below its base's origin, into 0.
          return Object.freeze({ glyphId: glyph, x: (pen / unitsPerEm + dx) * fontSize + 0, y: dy * fontSize + 0 });
        }),
      );
    },
  });
  registerOpenTypeInternals(font, internals);
  return font;
};
