import type { ClipClass, Quad } from '../../content/clip.ts';
import type { ObjectReader } from '../../content/defaultColorSpace.ts';
import type { InspectWarning } from '../../content/inspectWarning.ts';
import type { ContentSource, CoverEvent, GlyphDrawnEvent, GraphicsState, MarkedContent, TextShowEvent } from '../../content/interpreter.ts';
import type { OptionalContentSelection } from '../../content/optionalContent.ts';
import type { DocumentInternals } from '../../document/documentInternals.ts';
import type { ObjectEditHistory } from '../../document/editedObjects.ts';
import type { LoadedDocument } from '../../document/loadDocument.ts';
import type { HeldCount } from '../../error/heldCount.ts';
import type { CMapProvider } from '../../font/cmap/cmapProvider.ts';
import type { FontGlyph, FontModel } from '../../font/fontModel.ts';
import type { ReadSet } from '../../font/readSet.ts';
import type { WrittenForm } from '../../font/writtenForm.ts';
import type { PdfObject, PdfReference } from '../../object/pdfObject.ts';
import type { EmbeddedCmap } from './glyphEvidence.ts';
import type { GlyphGeometry } from './glyphGeometry.ts';
import type { GlyphBoxes, PageBox } from './pageEdge.ts';
import type { ActualTextSpan } from './textUnits.ts';

import { Clip, KeptClips } from '../../content/clip.ts';
import { colorSpaceFamily, processComponents } from '../../content/defaultColorSpace.ts';
import { HELD_FONTS_HELD } from '../../content/fontSelections.ts';
import { PageWarnings } from '../../content/inspectWarning.ts';
import { CLIP_PATHS_HELD, INSPECTION_KEPT_CONTENT_LIMITS, interpretPage, interpreterLimits } from '../../content/interpreter.ts';
import { FILLING_MODES, STROKING_MODES } from '../../content/operands.ts';
import { OptionalContent, optionalContentMode } from '../../content/optionalContent.ts';
import { holdDocument, nestHeld } from '../../document/documentHeld.ts';
import { heldBytesCap, internalsOf, processedBytesCap, withCappedDocumentOperation } from '../../document/documentInternals.ts';
import { createInheritedCache, effectiveBoxes, userUnitOf } from '../../document/loadedPage.ts';
import { InvalidArgumentError } from '../../error/invalidArgumentError.ts';
import { ResourceLimitError } from '../../error/resourceLimitError.ts';
import { shownValue } from '../../error/shownValue.ts';
import { unreadable } from '../../error/unreadable.ts';
import { FONT_CACHE_HELD } from '../../font/boundedFonts.ts';
import { FontCache } from '../../font/fontCache.ts';
import { fontDictionaryForm, sameFontDictionary } from '../../font/fontValueComparison.ts';
import { latin1, nameEquals, numberOf } from '../../object/objectValues.ts';
import { pdfName } from '../../object/pdfObject.ts';
import { HeldBytes } from '../../operation/heldBytes.ts';
import { chargeItems, operationMemo } from '../../operation/itemWork.ts';
import { PROCESS_NAMES } from '../colorants/colorSpaceColorants.ts';

import { CoverIndex, quadBounds } from './coverIndex.ts';
import { glyphGeometry } from './glyphGeometry.ts';
import { boxHolds, edgeBoxes, partInBox, reachesInto, somePoint, visibleBox } from './pageEdge.ts';
import { ActualTextSpans } from './textUnits.ts';

const MCID = pdfName('MCID').bytes;

/** The content stream a glyph was shown in: the page's own content, a form XObject, a tiling pattern's cell, an annotation's appearance, or a soft mask's transparency group. A form's `inPattern` says whether a tiling pattern's cell draws the form, directly or through other forms, so that the form's glyphs are painted again with each cell (ISO 32000-1:2008, 8.7.3.1). */
export type GlyphSource =
  | { readonly kind: 'page' }
  | { readonly kind: 'form'; readonly reference: PdfReference | undefined; readonly inPattern: boolean }
  | { readonly kind: 'pattern'; readonly reference: PdfReference | undefined }
  | { readonly kind: 'annotation'; readonly index: number }
  | { readonly kind: 'soft-mask'; readonly group: PdfReference | undefined };

/**
 * Why a glyph has no text, or why the glyph's code selects .notdef regardless of its text.
 *
 * - `notdef` — The code selects the font's .notdef glyph.
 * - `no-mapping` — Nothing maps the glyph to text.
 * - `predefined-cmap-unavailable` — The CMap provider did not supply the predefined CMap or registry–ordering–UCS2 map the text depends on.
 * - `undecodable` — The font cannot decode the shown string.
 */
export type GlyphTextReason = 'notdef' | 'no-mapping' | 'predefined-cmap-unavailable' | 'undecodable';

/** Why a glyph paints nothing that can be seen; the first that applies, in this order. */
export type InvisibleBecause = 'optional-content' | 'render-mode' | 'alpha' | 'soft-mask-group' | 'degenerate' | 'empty-glyph';

/** A marked-content sequence a glyph lies in (ISO 32000-1:2008, 14.6), with the MCID its property list gives (14.7.4.2). */
export interface GlyphMarkedContent {
  readonly tag: Uint8Array;
  readonly mcid: number | undefined;
}

/**
 * One character code shown on the page, in content order.
 * Positions are in the page's default user space (ISO 32000-1:2008, 7.7.3.3), before the page's Rotate and UserUnit, which `page.boxes()` reports.
 */
export interface PageGlyph {
  /** The glyph's position in content order. */
  readonly index: number;
  /** The character code's bytes as shown; for a string the font could not split, the whole string. */
  readonly code: Uint8Array;
  readonly cid: number | undefined;
  readonly gid: number | undefined;
  /** The key of the font, as `listFonts` reports it. */
  readonly font: string;
  /** The glyph's own text: its ToUnicode text, else its encoding text; never ActualText. Null when the code's CID depends on a CMap the provider did not supply, since the glyph shown is then unknown. */
  readonly text: string | null;
  /** The text the font's ToUnicode CMap maps the code to. */
  readonly toUnicode: string | null;
  /** The text the code's glyph name or CID collection stands for. */
  readonly encodingText: string | null;
  /** Why `text` is null, or `notdef` whenever the glyph is a .notdef glyph. */
  readonly reason: GlyphTextReason | undefined;
  /** Whether the code selects the font's .notdef glyph. */
  readonly notdef: boolean;
  /** Whether the glyph is a Type 3 glyph whose procedure paints nothing. */
  readonly empty: boolean;
  /** The index in `PageText.actualText` of the outermost ActualText span the glyph is shown in. */
  readonly actualText: number | undefined;
  /** The font's writing mode, as stored. */
  readonly writingMode: 0 | 1;
  /** Where the glyph is painted: origin 0 in horizontal writing, origin 1 in vertical writing (ISO 32000-1:2008, 9.2.4). */
  readonly origin: readonly [number, number];
  /** The glyph's own displacement, without the TJ numbers after it. */
  readonly advance: readonly [number, number];
  /** The horizontal displacement w0 the font gives the code (ISO 32000-1:2008, 9.2.4), in text space, where the em is 1; undefined when the font gives none. */
  readonly width: number | undefined;
  /** The advance box's corners in painting order: origin side bottom, far side bottom, far side top, origin side top in horizontal writing; origin side right, far side right, far side left, origin side left in vertical writing. */
  readonly quad: Quad;
  /** The length of the text-space unit along the glyph's vertical axis on the page, which is Tfs scaled by the text matrix and the CTM. */
  readonly fontSize: number;
  /** Tr, 0 to 7 (ISO 32000-1:2008, 9.3.6, Table 106). */
  readonly renderMode: number;
  /**
   * False for text that optional content hides under the document's default configuration (ISO 32000-1:2008, 8.11), with each listed group's own PrintState applied in `print` mode or with the groups an `OptionalContentSelection` names on and every other off, and for a Type 3 glyph whose procedure paints only where optional content hides it; for render modes 3 and 7 (for a Type 3 font only 3), text whose render mode paints only at alpha 0 (for a d1 Type 3 glyph the fill alpha, for any other every paint its description makes), text inside a soft mask's transparency group, text too small to see, and an empty Type 3 glyph.
   * Text is too small to see, `degenerate`, when its em square is under half a point across on paper in its thinnest direction, `UserUnit` included, and, for a Type 3 font, whose glyphs can be many ems large, so is a square as wide as the longer side of the glyph's d1 box and of the FontBBox.
   * Text painted under a soft mask stays visible, with `softMasked` set.
   */
  readonly visible: boolean;
  readonly invisibleBecause: InvisibleBecause | undefined;
  /** The nonstroking alpha the glyph is seen at: the ExtGState ca in force times the alpha of the transparency groups it is drawn in, and in a tiling pattern's cell also the alpha of the paint that draws the cell; undefined when that product is not finite, which a `bad-operands` warning reports. */
  readonly fillAlpha: number | undefined;
  /** The stroking alpha, CA, times the alpha of the enclosing transparency groups; undefined when that product is not finite, which a `bad-operands` warning reports. */
  readonly strokeAlpha: number | undefined;
  /** Whether a soft mask was active where the glyph was painted, by an ExtGState SMask or on an enclosing transparency group. */
  readonly softMasked: boolean;
  /** Whether later opaque fills of rectangles with sides parallel to the page axes cover the advance box where the clip shows it, tested at a 5 × 5 grid of points. Fills of other shapes, images and shadings are not considered, nor are overprinting fills that can leave the glyph on its plate (ISO 32000-1:2008, 8.6.7): in a Separation or DeviceN space, in a space of four components in overprint mode 1 unless every component is above 0, or over a glyph in a Pattern space, in a Separation or DeviceN space that names a colorant other than Cyan, Magenta, Yellow, Black and None, or in a Type 3 font. */
  readonly covered: boolean;
  /**
   * How much of the glyph's ink box the clip, later opaque rectangle fills or the edge of the page hide, the clip and the fills tested at a 5 × 5 grid of points over the part of it on the page: `entirely`; `partly` when they cut more than CORE_BOX_TOLERANCE (0.1 em) into it from some side; otherwise `none`, as also where the clip's shape is unknown.
   * The edge of the page is the CropBox reduced to the MediaBox (ISO 32000-1:2008, 14.11.2.1); a glyph that reaches no more than CORE_BOX_TOLERANCE into it is hidden `entirely`, and a glyph in a tiling pattern's cell, whose place is unknown, is not tested against it.
   * The ink box is the bounding box of an embedded TrueType glyph or the d1 box of a Type 3 glyph, so that a cut through the blank part of a glyph's em, such as the space beside a punctuation mark, does not count.
   * Where the font gives no ink box (other font programs, d0 glyphs, glyphs without outlines, damaged programs), the core box stands in: the advance box limited, in horizontal writing, to the ideographic em box from 0.12 em below the baseline to 0.88 em above it, and in vertical writing to one em across the column centred on the glyph. An ascent above the em box and a Latin descender below 0.12 em lie outside it.
   * The edge of the page is measured against less of a horizontal core box where the glyph's text is a Latin letter, a digit or common punctuation, so that a page cropped to its text does not cut it: from the baseline up, unless the character descends in most typefaces, and to the height of the font's capitals, its CapHeight or 0.65 em where it gives none over 0.3 em, or 0.7 of that for a small letter without an ascender. Other text keeps the whole core box, so that a page cropped to it can report a cut where only blank space is cut off.
   * In a Type 3 font drawn in device pixels, whose glyphs are more than two units of text space wide, or whose em square is too small to see, the box is the glyph's whole d1 box or FontBBox extent, and the tolerance 0.1 units of text space.
   */
  readonly coreHidden: 'none' | 'partly' | 'entirely';
  /** How the advance box lies against the clipping path it was painted under; `unknown` past the clip's limit of 10,000 vertices, under a clip made from glyph outlines (render modes 4 to 7), which are not read, and in a tiling pattern's cell, whose placement depends on where the pattern is painted. */
  readonly clip: ClipClass;
  /** False after a glyph whose width is unknown or a string that could not be split, until a text-positioning operator sets the position again. */
  readonly positionKnown: boolean;
  /** Whether the box's vertical extent is the default of −200 to 800 in glyph space, because neither the font descriptor's Descent and Ascent nor a FontBBox gives one. */
  readonly extentEstimated: boolean;
  readonly source: GlyphSource;
  /** The open marked-content sequences, outermost first. */
  readonly markedContent: ReadonlyArray<GlyphMarkedContent>;
}

/** A font the page shows glyphs with. */
export interface TextFont {
  /** The font's key, as `listFonts` reports it. */
  readonly key: string;
  /** Whether this is a simple TrueType font with character names from its Encoding; false when the page shows the font from loads that may draw from different programs (see `cmap`). */
  readonly simpleTrueType: boolean;
  /**
   * The Unicode cmap of the font's embedded TrueType program (FontFile2, ISO 32000-1:2008, Table 122), for a Type 0 font with a CIDFontType2 descendant, whose glyph indexes are known from CIDToGIDMap (Table 117).
   * Undefined for other fonts, when the program has no readable Unicode cmap, and when shows of a font may draw from different programs, in which case `matchText` judges those glyphs by text alone.
   * Two loads of a font may draw from different programs when an edit between the loads changed an object either load read, including the program stream and its decoding dependencies.
   * For a font written directly in a resource dictionary, differing font dictionaries may also name different programs; the page keeps the canonical form of the first shown dictionary, an encoding of its values, rather than the dictionary, and compares other dictionaries with it in at most 4,096 steps, past which they count as unequal.
   * A font read again after its cache dropped it keeps the evidence when no edit between the two loads changed an object either load read, the reads that decode its program included, and, for a font written directly, its dictionaries are equal. A load made after the cache forgot the record of a dropped font, in a call with no edit before it, counts as reading every object, since it may take the widths and program an earlier load of its key built, so any edit between it and another load withholds the evidence, as it does for a load its cache dropped while the content still draws with it once that load reads the program such a load decoded.
   */
  readonly cmap: EmbeddedCmap | undefined;
  /** Whether such a font embeds a TrueType program whose Unicode cmap is absent or cannot be read, so that nothing in the program confirms which glyph a code shows. */
  readonly cmapMissing: boolean;
}

/** Glyphs, fonts, ActualText spans, page boxes, completeness, and nonfatal warnings from a zero-based page under ISO 32000-1:2008, 9.10 and 14.9.3. */
export interface PageText {
  /** The 0-based page index. */
  readonly page: number;
  readonly glyphs: ReadonlyArray<PageGlyph>;
  /** The fonts glyphs are shown with, in the order of first use. */
  readonly fonts: ReadonlyArray<TextFont>;
  /** The ActualText spans glyphs are shown in, in the order their first glyphs are shown. */
  readonly actualText: ReadonlyArray<ActualTextSpan>;
  /** The page's CropBox, [llx lly urx ury]; undefined when the page's boxes cannot be read. */
  readonly cropBox: readonly [number, number, number, number] | undefined;
  /** The page's MediaBox, [llx lly urx ury]; undefined when the page's boxes cannot be read. */
  readonly mediaBox: readonly [number, number, number, number] | undefined;
  /** False when some content could not be read or interpreted. */
  readonly complete: boolean;
  readonly warnings: ReadonlyArray<InspectWarning>;
}

/** Controls annotation appearances, predefined CMaps, and the limits on a page: annotations default to none, maxGlyphs to one million, maxOperations to 10,000,000 and maxContentBytes to 256 MiB; exceeding a limit raises ResourceLimitError under ISO 32000-1:2008, 9.7 and 12.5.3. */
export interface ExtractTextOptions {
  /** Which annotations' normal appearances are read after the page content: none (the default), those that print (ISO 32000-1:2008, 12.5.3, Table 165), or all. Each annotation of an Annots array an edit set, written in a page dictionary an edit set or as an object an edit set or added, is charged 1,024 processed bytes before it is read, since no parse charges it. */
  readonly annotations?: 'printable' | 'none' | 'all';
  /** Supplies predefined CMaps other than Identity-H and Identity-V, and registry–ordering–UCS2 maps. */
  readonly cmapProvider?: CMapProvider;
  /** The glyphs the page may show, counting those of a form each time it is drawn and those a Type 3 glyph procedure shows each time it runs, which are not extracted; past it ResourceLimitError is thrown. Default 1,000,000. */
  readonly maxGlyphs?: number;
  /** The content operations a page may execute, counting each operator and counting a form's operators each time it is drawn, as for every form, tiling pattern cell, Type 3 glyph procedure, soft-mask group and annotation appearance; the limit applies to each page, and past it ResourceLimitError is thrown. Default 10,000,000, also when `null`. */
  readonly maxOperations?: number;
  /** The decoded content bytes a page may lex, summed over its content streams and counting a form's stream each time it is drawn, as for every form, tiling pattern cell, Type 3 glyph procedure, soft-mask group and annotation appearance; the limit applies to each page, and past it ResourceLimitError is thrown. Default 268,435,456 (256 MiB), also when `null`. */
  readonly maxContentBytes?: number;
  /**
   * The bytes the whole call may process, the objects and streams it parses and decodes, counted as `LoadOptions.maxProcessedBytes` counts them for one operation; past it ResourceLimitError with reason `max-processed-bytes` is thrown.
   * The call runs under the smaller of this and the document's own limit, and inside an entry of a budget (`createBudget`), or a call on the same document, it also stops where that has no bytes left. Every call on the document, or synchronous read of a streamed save of it, made while the call runs, such as from a callback or a `cmapProvider`, is inside the cap. Such a read from a call on another document, or of a streamed save, runs under budgets of its own without the option, so any cap, even one above the document's limit, counts it with the call. Building the fonts appended content shows, which the call does first, charges no processed bytes, so the cap does not bound it. Only processed bytes are capped: image limits are as without the option. Default: no cap, also when `null`.
   */
  readonly maxProcessedBytes?: number;
  /**
   * The most bytes the call may hold at once as its holders count them, a non-negative safe integer, capped by the document's own `LoadOptions.maxHeldBytes`; absent, the default, also when `null`, the document's cap alone bounds the call, and without one nothing does. A call made while another bounded call on the document runs, such as from a `cmapProvider`, also counts what it holds of its own in the enclosing call's bound, which bounds it even without a bound of its own, and what the document holds is counted once, in the outermost call (CWE-770).
   * It counts each glyph record the call returns before it is kept (ISO 32000-1:2008, 9.4.3), at 608 bytes beside a byte for each byte of its `code`, two for each UTF-16 code unit of its `text`, `toUnicode` and `encodingText`, 120 for each marked-content sequence of each list of open sequences, which consecutive glyphs shown in the same sequences share, each ActualText span at 256 bytes beside 20 for each glyph it lists and two for each UTF-16 code unit of its text, which the spans that name one string share, and 336 bytes a glyph more for its boxes and 48 for each show of text in a spot colour or a Type 3 font, kept until the call ends; 768 bytes for each clipping path a glyph or fill was painted under, kept as long, with 32 for each edge of its flattened path, or 640 and 72 an edge for a path of 16 edges or more; 152 bytes for each opaque rectangle fill kept to test the glyphs against, and what the index of the fills that reach a glyph adds; 136 bytes for each glyph of a Type 3 font waiting for its procedure; the fonts the content interpreter's font cache keeps, at 1.15 times what they count, their W and W2 lookups, a CIDToGIDMap stream as it is decoded, each buffer before it is allocated, until the font cache takes the count of its font, and each embedded TrueType program it decodes for the call, taken as it decodes, each buffer its filters write before it is allocated, and kept at its decoded length unless it is a view of a file held in memory; the operands, shown strings, optional content readings, kept content, clipping paths and dropped fonts the content interpreter holds; and what the document holds during the call, as `renderPage`'s `maxHeldBytes` counts it. The figures are deterministic, not the heap: measured on Node 26, the returned records hold about 540 to 604 bytes a glyph, and the call holds at its peak about 930 bytes a glyph and 150 a fill.
   * When a reservation does not fit, the document's caches first drop what they keep, least recently used first, to be read and charged again when next needed; a reservation that still does not fit ends the call with ResourceLimitError `max-held-bytes`, whose detail names the holder, which every tolerant reader lets through (`mustPropagate`).
   */
  readonly maxHeldBytes?: number;
  /**
   * `default` hides the optional content that the document's default configuration turns off, as a printing application does (ISO 32000-1:2008, 8.11.4.5); `print` does so too, except that a group OCProperties OCGs lists whose usage dictionary has a Print entry with a PrintState takes that state, ON or OFF (Table 102), as MuPDF 1.25.1 prints and `renderPage`'s `print` mode draws, where Ghostscript 10.05.1 with `-dPrinted` and pdf.js apply only OFF; `ignore` reads every glyph as a reader without optional content support draws it (8.11.3.1, NOTE 5), which is what some renderers and RIPs print.
   * An `OptionalContentSelection` turns on the listed groups whose references `on` holds and turns off every other, reading membership dictionaries, OC entries and the configuration's Intent as `default` does (8.11.4.3, Table 101); `ignore` is not every group on, since a membership dictionary with policy AllOff or a visibility expression `[/Not …]` hides its content when every group is on.
   * Default `default`, also when `null`.
   */
  readonly optionalContent?: 'default' | 'ignore' | 'print' | OptionalContentSelection;
}

/** The default for `ExtractTextOptions.maxGlyphs`. */
const MAX_GLYPHS = 1_000_000;

/**
 * What a glyph's record is counted at under a held-bytes ledger with a bound, beside the bytes of its code and two bytes for each UTF-16 code unit of its texts: 608, above the 603.8 bytes a glyph, at most, that 50,000 to 400,000 glyphs of Helvetica, each shown by a Tj of its own, kept in the returned records on Node 26, measured as heap used plus ArrayBuffers after a forced collection, their code and texts included, which the font's store of glyphs shares between records.
 * A glyph of its own Tj is the most a record holds, since the source each text-show event makes is its alone; 100 glyphs a TJ kept 541 bytes a glyph.
 */
const GLYPH_RECORD_HELD_BYTES = 608;

/** What each marked-content sequence of a list of open sequences is counted at, once for the list, which every glyph shown while the same sequences are open shares: 120, above the 117.9 bytes a glyph more, at most, that the same glyphs held at the in-call peak each in a sequence of its own with an MCID. */
const MARKED_CONTENT_HELD_BYTES = 120;

/** What the collector keeps for each glyph beside its record until the call ends, its event sequence, clip and two quads of its core box, is counted at: 336, above the 331 bytes a glyph, at most, the glyphs measured for GLYPH_RECORD_HELD_BYTES held beside their records at the in-call peak, under a clip, as the fills are tested against them. */
const GLYPH_BOXES_HELD_BYTES = 336;

/** What each text-show event whose text can paint spot colorants is counted at, for its entry in the set of them: 48, above the 26.4 bytes an entry that 50,000 to 400,000 of them held on Node 26. */
const SPOT_SHOW_HELD_BYTES = 48;

/** What a glyph of a Type 3 font is counted at while it waits for its procedure, until the next text-show event: 136, above the 130 bytes each of 100,000 to 300,000 such entries with what decides their visibility held on Node 26. */
const PENDING_TYPE3_HELD_BYTES = 136;

/** What each opaque rectangle fill kept to test the glyphs against is counted at: 152, above the 150.4 bytes a fill, at most, that 100,000 to 400,000 distinct fills after one glyph held once the content was interpreted, on Node 26. */
const COVER_HELD_BYTES = 152;

/** The counts a TextCollector takes what it keeps through, under a held-bytes ledger with a bound. */
interface CollectorHeld {
  readonly records: HeldCount;
  readonly boxes: HeldCount;
  readonly clips: HeldCount;
  readonly pending: HeldCount;
}

// What a glyph's record counts: GLYPH_RECORD_HELD_BYTES, a byte for each byte of its code and two for each UTF-16 code unit of each of its texts.
const recordHeldBytes = (code: Uint8Array, texts: ReadonlyArray<string | null>): number => {
  let bytes = GLYPH_RECORD_HELD_BYTES + code.length;
  for (const text of texts) {
    bytes += 2 * (text?.length ?? 0);
  }
  return bytes;
};

// The innermost content stream other than the page's own; `inPattern` says whether a tiling pattern's cell is among the sources.
const sourceOf = (sources: ReadonlyArray<ContentSource>, inPattern: boolean): GlyphSource => {
  for (const source of sources.toReversed()) {
    if (source.kind === 'form') {
      return { kind: 'form', reference: source.reference, inPattern };
    }
    if (source.kind === 'tiling-pattern') {
      return { kind: 'pattern', reference: source.reference };
    }
    if (source.kind === 'annotation') {
      return { kind: 'annotation', index: source.index };
    }
    if (source.kind === 'soft-mask') {
      return { kind: 'soft-mask', group: source.group };
    }
  }
  return { kind: 'page' };
};

/** Whether a tiling pattern's cell shows the glyph, directly or in a form the cell draws: the cell is replicated over the area painted (ISO 32000-1:2008, 8.7.3.1), so the glyph's place says nothing about where it prints. */
export const inPatternCell = ({ source }: PageGlyph): boolean => source.kind === 'pattern' || (source.kind === 'form' && source.inPattern);

// An MCID that cannot be read is reported as absent: the glyph is still shown.
const mcidOf = (document: DocumentInternals, properties: MarkedContent['properties']): number | undefined => {
  try {
    const mcid = numberOf(document.objects.deref(properties?.get(MCID)));
    return mcid !== undefined && Number.isInteger(mcid) ? mcid : undefined;
  } catch (error: unknown) {
    if (!unreadable(error)) {
      throw error;
    }
    return undefined;
  }
};

/**
 * A glyph's own text and why it has none, by the order of ISO 32000-1:2008, 9.10.2: the ToUnicode CMap; then, for a simple font, the Unicode value of the glyph name its encoding gives the code, and for a composite font the CID mapped through the registry–ordering–UCS2 map, both of which the font model reads as the encoding text.
 * 9.10.2: "If these methods fail to produce a Unicode value, there is no way to determine what the character code represents".
 */
const glyphText = (font: FontModel, glyph: FontGlyph): Pick<PageGlyph, 'text' | 'reason' | 'toUnicode'> => {
  // Read once for the glyph, since a font its cache dropped builds and charges the text again at each read.
  const toUnicode = font.toUnicodeText(glyph) ?? null;
  // ISO 32000-1:2008, 9.7.6.2 and Table 120, UseCMap: a code the Encoding CMap leaves to a CMap no provider supplied selects a glyph that is not known, whatever its ToUnicode text.
  if (glyph.cmapUnavailable !== undefined) {
    return { text: null, reason: 'predefined-cmap-unavailable', toUnicode };
  }
  const text = toUnicode ?? glyph.encodingText ?? null;
  if (glyph.notdef) {
    return { text, reason: 'notdef', toUnicode };
  }
  if (text !== null) {
    return { text, reason: undefined, toUnicode };
  }
  return { text, reason: font.collectionMap?.available === false ? 'predefined-cmap-unavailable' : 'no-mapping', toUnicode };
};

// A string the font cannot split has no text: its CMap was not supplied, or it cannot be decoded.
const unsplitText = (unsplit: NonNullable<TextShowEvent['unsplit']>): Pick<PageGlyph, 'text' | 'reason' | 'toUnicode'> => ({
  text: null,
  reason: unsplit.kind === 'cmap-unavailable' ? 'predefined-cmap-unavailable' : 'undecodable',
  toUnicode: null,
});

interface Visibility {
  /** Whether optional content hides the text, or, for a d0 glyph or one whose procedure declares neither, every paint of its procedure. */
  readonly hidden: boolean;
  readonly type3: boolean;
  /** Whether a paint of a d0 glyph's procedure is seen at its alpha, which replaces the text's alphas; undefined for other glyphs. */
  readonly seen: boolean | undefined;
  readonly sources: ReadonlyArray<ContentSource>;
  readonly degenerate: boolean;
  readonly empty: boolean;
}

const finiteNumbers = (values: ReadonlyArray<number>): boolean => values.every(value => Number.isFinite(value));

// Whether every number of a glyph's geometry that its record reports is finite, so that it has a place to report; the core boxes, which are not reported, are only tested against fills and the clip.
const finiteGeometry = ({ origin, advance, quad, fontSize }: GlyphGeometry): boolean =>
  Number.isFinite(fontSize) && finiteNumbers(origin) && finiteNumbers(advance) && finiteNumbers(quad);

// ISO 32000-1:2008, 8.11.3.1: hidden optional content "shall not be drawn". 9.3.6, Table 106 and 8.4.5, Table 58: what a glyph's render mode paints with, and whether any of it is seen; a transparency group's alpha applies to everything in it (11.6.4.4).
const invisibility = (state: GraphicsState, { hidden, type3, seen, sources, degenerate, empty }: Visibility): InvisibleBecause | undefined => {
  if (hidden) {
    return 'optional-content';
  }
  const { renderMode } = state;
  // 9.3.6: "Only a value of 3 for text rendering mode shall have any effect on text displayed in a Type 3 font", whose glyphs are painted as in mode 0 unless their procedure's own paints say otherwise.
  const fills = type3 ? renderMode !== 3 : FILLING_MODES.has(renderMode);
  const strokes = !type3 && STROKING_MODES.has(renderMode);
  if (!fills && !strokes) {
    return 'render-mode';
  }
  if (!(seen ?? ((fills && state.fillAlpha * state.group.alpha > 0) || (strokes && state.strokeAlpha * state.group.alpha > 0)))) {
    return 'alpha';
  }
  if (sources.some(source => source.kind === 'soft-mask')) {
    return 'soft-mask-group';
  }
  if (degenerate) {
    return 'degenerate';
  }
  return empty ? 'empty-glyph' : undefined;
};

// The advance box is sampled on a grid of this many points per side to test what covers it.
const COVER_SAMPLES = 5;

// The sampled points spread evenly over the quad, corners and edges included, row by row from its first edge: the point at `column` and `row` of the grid lies at u = column / (COVER_SAMPLES - 1) along the edges from corner 0 to 1 and from 3 to 2, and at v = row / (COVER_SAMPLES - 1) of the way between them.
// One coordinate of that point, from the same coordinate of the four corners, so that the points are computed one at a time as they are tested.
const sampleCoordinate = (corner0: number, corner1: number, corner2: number, corner3: number, column: number, row: number): number => {
  const u = column / (COVER_SAMPLES - 1);
  const v = row / (COVER_SAMPLES - 1);
  const bottom = corner0 + (corner1 - corner0) * u;
  const top = corner3 + (corner2 - corner3) * u;
  return bottom + (top - bottom) * v;
};

// What a test of a glyph's boxes needs beside them: the clip the glyph was painted under, and whether it can paint spot colorants, which an overprinting fill leaves (`CoverEvent.leavesSpots`).
interface PaintedGlyph {
  readonly clip: Clip;
  readonly spot: boolean;
}

/**
 * Whether later opaque rectangles cover the glyph's box where the clip lets it show: every sampled point of the box inside the glyph's clip lies in one of them, inside that rectangle's own clip.
 * Rectangles are tested together, so adjacent fills that hide a glyph between them count, and the part of the box a clip hides needs no cover.
 */
const coveredBy = (covers: CoverIndex, quad: Quad, { clip, spot }: PaintedGlyph): boolean => {
  // The points are classified one at a time, so that the first one shown and not hidden ends the test: the fills are asked about the same points in the same order as when every point is classified first.
  const [x0, y0, x1, y1, x2, y2, x3, y3] = quad;
  let shown = 0;
  for (let row = 0; row < COVER_SAMPLES; row++) {
    for (let column = 0; column < COVER_SAMPLES; column++) {
      const x = sampleCoordinate(x0, x1, x2, x3, column, row);
      const y = sampleCoordinate(y0, y1, y2, y3, column, row);
      if (clip.classifyPoint(x, y) !== 'outside') {
        shown++;
        if (!covers.hides(x, y, spot)) {
          return false;
        }
      }
    }
  }
  return shown > 0;
};

// Whether some sampled point of the quad is hidden, when `hidden` is true, or shown, when it is false, by `hides`. The points are tested in order up to the first that answers.
const someSample = (quad: Quad, hides: (x: number, y: number) => boolean, hidden: boolean): boolean => {
  const [x0, y0, x1, y1, x2, y2, x3, y3] = quad;
  for (let row = 0; row < COVER_SAMPLES; row++) {
    for (let column = 0; column < COVER_SAMPLES; column++) {
      const x = sampleCoordinate(x0, x1, x2, x3, column, row);
      const y = sampleCoordinate(y0, y1, y2, y3, column, row);
      if (hides(x, y) === hidden) {
        return true;
      }
    }
  }
  return false;
};

// What a glyph's boxes are tested against beside its clip: the fills added to the index, and the page's visible box where it cuts the core box, undefined where it does not.
interface Hiders extends PaintedGlyph {
  readonly covers: CoverIndex;
  readonly box: PageBox | undefined;
}

// How much of a glyph the clip, the fills or the edge of the page hide, the first two at the same grid of points as covers are tested.
// The core box is entirely hidden when every point is; partly when a point of the box inset by CORE_BOX_TOLERANCE is, so that a cut must reach that deep from some side.
// The edge of the page is not sampled, since a page can lie between the points of a large glyph: a glyph whose inset box does not reach into the page is entirely hidden, so that one set just past the edge does not count as showing, and the points are spread over the part of each box on the page.
const hiddenPart = (glyph: PageGlyph, boxes: GlyphBoxes, { covers, clip, spot, box }: Hiders): PageGlyph['coreHidden'] => {
  const { core, inner } = boxes;
  const hides = (x: number, y: number): boolean => clip.classifyPoint(x, y) === 'outside' || covers.hides(x, y, spot);
  if (box === undefined) {
    if (!someSample(core, hides, false)) {
      return 'entirely';
    }
    return someSample(inner, hides, true) ? 'partly' : 'none';
  }
  const { shown, whole } = edgeBoxes(boxes, glyph);
  if (!reachesInto(shown, box) || !somePoint(partInBox(core, box), COVER_SAMPLES, (x, y) => !hides(x, y))) {
    return 'entirely';
  }
  return !boxHolds(box, whole) || somePoint(partInBox(inner, box), COVER_SAMPLES, hides) ? 'partly' : 'none';
};

interface ComparedReads {
  readonly first: ReadonlyArray<number>;
  readonly other: ReadonlyArray<number>;
}

interface ComparedInterval extends ComparedReads {
  readonly earlier: number;
  readonly later: number;
}

// A font dictionary a shown font compares later loads with: the mark it gave the dictionary in its call's `ShownMarks`, and the dictionary's canonical form (`fontDictionaryForm`), for a model that keeps a copy the form of the dictionary as written, at most about 36 KiB and kept for the call.
interface KeptDictionary {
  readonly mark: object;
  readonly form: WrittenForm;
}

// The mark of each font dictionary a call's shown fonts compare later loads with, so that a shown font tells the dictionary when a later load holds it again: a weak map keeps nothing alive once the dictionary is unreachable, where a weak reference keeps its target to the end of the job, which the call is. Each call has its own, so that a call made during it, such as from a `cmapProvider`, marks the dictionaries it shows in its own map. A later font of the same call marking the same dictionary replaces the mark, so that the earlier font compares the dictionary's form instead, which counts as unequal past MAX_COMPARED_FONT_STEPS.
type ShownMarks = WeakMap<object, object>;

const keptDictionary = (marks: ShownMarks, { dictionary, written }: FontModel): KeptDictionary => {
  const mark = {};
  marks.set(written, mark);
  return { mark, form: fontDictionaryForm(dictionary) };
};

// The first contributing show's font supplies the evidence for its key.
// Keep its read set, which gains objects on lazy reads, and for a direct font with program evidence a mark of its font dictionary in a weak map and the dictionary's canonical form, so later loads can be compared to it without the dictionary being kept.
interface ShownFont {
  readonly key: string;
  readonly identitySerial: number;
  readonly direct: boolean;
  readonly dictionary: KeptDictionary | undefined;
  equalSerial: number;
  readonly reads: ReadSet | undefined;
  readonly loadRevision: number;
  programRead: boolean;
  comparedInterval: ComparedInterval | undefined;
  readonly contributed: boolean;
  mixed: boolean;
  simpleTrueType: boolean;
  embeddedCmap: FontModel['embeddedCmap'] | undefined;
}

// What a shown font reports, from `font`.
const shownFont = (marks: ShownMarks, font: FontModel, contributed: boolean): ShownFont => {
  const direct = font.reference === undefined;
  const simpleTrueType = font.subtype === 'TrueType';
  const embeddedCmap = font.descendant?.subtype === 'CIDFontType2' ? font.embeddedCmap : undefined;
  return {
    key: font.key,
    identitySerial: font.identitySerial,
    direct,
    dictionary: direct && (simpleTrueType || embeddedCmap !== undefined) ? keptDictionary(marks, font) : undefined,
    equalSerial: font.identitySerial,
    reads: font.reads,
    loadRevision: font.loadRevision,
    programRead: false,
    comparedInterval: undefined,
    contributed,
    mixed: false,
    simpleTrueType,
    embeddedCmap,
  };
};

// The reading of a program's cmap through `read`, a program that cannot be read giving `unreadable`.
const readingOf = (read: NonNullable<ShownFont['embeddedCmap']>): ReturnType<typeof read> => {
  try {
    return read();
  } catch (error: unknown) {
    if (!unreadable(error)) {
      throw error;
    }
    return { kind: 'unreadable', reason: 'the program cannot be read' };
  }
};

// Whether a font dictionary is the kept one or equal to it as FontCache compares direct values, the kept one on the left.
const sameDictionary = (marks: ShownMarks, kept: KeptDictionary, shown: FontModel): boolean =>
  marks.get(shown.written) === kept.mark || sameFontDictionary(kept.form, shown.dictionary);

// Whether an edit between the two loads changed an object either read; when none did, the checked interval is recorded in `shown`. Each interval shares the first show's load revision as an endpoint. Extend a known interval only where it has not yet been checked for these dependencies.
const checkEditsAndExtendInterval = (changedBetween: ObjectEditHistory, shown: ShownFont, reads: ReadSet, otherReads: ReadSet, revision: number): boolean => {
  const earlier = Math.min(shown.loadRevision, revision);
  const later = Math.max(shown.loadRevision, revision);
  const first = reads.membership;
  const other = otherReads.membership;
  const previous = shown.comparedInterval;
  const read = (number: number): boolean => reads.has(number) || otherReads.has(number);
  if (previous?.first === first && previous.other.length === other.length && previous.other.every((number, index) => number === other[index])) {
    if (
      (earlier < previous.earlier && changedBetween(earlier, previous.earlier, read)) ||
      (later > previous.later && changedBetween(previous.later, later, read))
    ) {
      return true;
    }
    shown.comparedInterval = { first, other, earlier: Math.min(earlier, previous.earlier), later: Math.max(later, previous.later) };
  } else {
    if (changedBetween(earlier, later, read)) {
      return true;
    }
    shown.comparedInterval = { first, other, earlier, later };
  }
  return false;
};

// Whether `font` may draw from a program other than the shown font's, recording in `shown` what it checked: the identity serial of an equal dictionary, the interval checked for edits and the program's cmap as read.
// Check the dependencies already known to either load before decoding a lazy program that an edit may have made irrelevant.
// If the program still matters, keep its cmap as read now and include any dependencies its decoding added.
const compareAndRecordLoad = (changedBetween: ObjectEditHistory, marks: ShownMarks, shown: ShownFont, font: FontModel): boolean => {
  const { reads, embeddedCmap, dictionary } = shown;
  if (reads === undefined || font.reads === undefined || (shown.direct && dictionary === undefined)) {
    return true;
  }
  if (dictionary !== undefined && font.identitySerial !== shown.equalSerial) {
    if (!sameDictionary(marks, dictionary, font)) {
      return true;
    }
    shown.equalSerial = font.identitySerial;
  }
  const otherReads = font.reads;
  const changed = (): boolean => checkEditsAndExtendInterval(changedBetween, shown, reads, otherReads, font.loadRevision);
  if (changed()) {
    return true;
  }
  if (embeddedCmap !== undefined && !shown.programRead) {
    const reading = readingOf(embeddedCmap);
    shown.embeddedCmap = () => reading;
    shown.programRead = true;
    return changed();
  }
  return false;
};

// The embedded cmap of a CIDFontType2 font, and whether it embeds a TrueType program without a usable one; a program that cannot be read has none.
const embeddedCmapOf = (font: ShownFont): Pick<TextFont, 'cmap' | 'cmapMissing'> => {
  if (font.embeddedCmap === undefined) {
    return { cmap: undefined, cmapMissing: false };
  }
  try {
    const reading = font.embeddedCmap();
    if (reading === undefined) {
      return { cmap: undefined, cmapMissing: false };
    }
    return reading.kind === 'cmap' ? { cmap: reading.cmap, cmapMissing: false } : { cmap: undefined, cmapMissing: true };
  } catch (error: unknown) {
    if (!unreadable(error)) {
      throw error;
    }
    return { cmap: undefined, cmapMissing: true };
  }
};

// The colorant names that put nothing on the plate of a spot colorant: the process colorants, and None, which paints nothing (ISO 32000-1:2008, 8.6.6.4).
const NAMES_WITHOUT_SPOT = [...PROCESS_NAMES, 'None'];

const namesNoSpot = (name: PdfObject | undefined): boolean => NAMES_WITHOUT_SPOT.some(text => nameEquals(name, text));

// Whether a DeviceN space names no spot colorant, by its array of names, which every show of text in the space asks.
const allNameNoSpot = operationMemo<boolean>(() => 0);

class TextCollector {
  readonly glyphs: Array<PageGlyph> = [];
  private readonly shownFonts = new Map<string, ShownFont>();
  private readonly shownMarks: ShownMarks = new WeakMap();
  private comparedReads: WeakMap<ReadSet, ComparedReads> | undefined;
  private readonly tags = new Map<string, Uint8Array>();
  private readonly tagArrays = new WeakMap<Uint8Array, Uint8Array>();
  // The open sequences the last recorded glyph was shown in, which the interpreter gives as one array until a sequence opens or ends, and the list its record and those after it share.
  private marked: { readonly open: ReadonlyArray<MarkedContent>; readonly listed: ReadonlyArray<GlyphMarkedContent> } | undefined;
  // The interpreter's event sequence of each glyph's text-show event, so that only fills after it can cover it.
  readonly sequences: Array<number> = [];
  // The clip each glyph was painted under, so that only the part of its box the clip shows needs covering.
  private readonly clips: Array<Clip> = [];
  // The event sequence of each text-show event whose text can paint spot colorants, so that a fill that leaves them does not cover it.
  private readonly spotShows = new Set<number>();
  /** Counts the clips the glyphs and the covers after them keep until the call ends. */
  readonly keptClips: KeptClips;
  // Each glyph's core box, that box inset by CORE_BOX_TOLERANCE, and the font's CapHeight where the core box stands in for its ink.
  private readonly cores: Array<GlyphBoxes> = [];
  // The latest text-show event's sequence, and for each of its glyphs in a Type 3 font the index of its PageGlyph and what decides its visibility, until its procedure has run.
  private type3: { sequence: number; glyphs: Array<{ index: number; state: GraphicsState; visibility: Visibility } | undefined> } | undefined;
  readonly spans: ActualTextSpans;
  // False once a glyph is left out because its geometry is not finite or the paint replicating its tiling cell is under a matrix that is not, or reported without an alpha that is not.
  complete = true;
  private readonly document: DocumentInternals;
  private readonly pageIndex: number;
  private readonly maxGlyphs: number;
  // The page's UserUnit, once a glyph's size has asked for it.
  private userUnit: number | undefined;
  private readonly changedBetween: ObjectEditHistory;
  private readonly warnings: PageWarnings;
  private readonly held: CollectorHeld | undefined;
  // What is taken through `held`: for the records, for the boxes and sequences of the glyphs, and for the pending Type 3 glyphs of the latest text-show event, and of the one before it while this one's are added.
  private heldRecords = 0;
  private heldBoxes = 0;
  private heldPending = 0;

  constructor(
    document: DocumentInternals,
    { pageIndex, maxGlyphs }: { pageIndex: number; maxGlyphs: number },
    changedBetween: ObjectEditHistory,
    warnings: PageWarnings,
    held?: CollectorHeld,
  ) {
    this.document = document;
    this.pageIndex = pageIndex;
    this.maxGlyphs = maxGlyphs;
    this.changedBetween = changedBetween;
    this.warnings = warnings;
    this.held = held;
    this.keptClips = new KeptClips(held?.clips);
    this.spans = new ActualTextSpans(document, held?.records);
  }

  /** Gives back what the collector took through its counts, when the call ends. */
  releaseHeld(): void {
    this.held?.records.release(this.heldRecords);
    this.spans.releaseHeld();
    this.held?.boxes.release(this.heldBoxes);
    this.held?.pending.release(this.heldPending);
    this.keptClips.releaseHeld();
    this.heldRecords = 0;
    this.heldBoxes = 0;
    this.heldPending = 0;
  }

  // 7.7.3.3, Table 30. One that cannot be read is taken as 1, the default, and reported with the page boxes, which are read with it.
  private readonly readUserUnit = (): number => {
    if (this.userUnit === undefined) {
      const page = this.document.pages[this.pageIndex];
      try {
        this.userUnit = page === undefined ? 1 : userUnitOf(this.document.objects, page);
      } catch (error: unknown) {
        if (!unreadable(error)) {
          throw error;
        }
        this.userUnit = 1;
      }
    }
    return this.userUnit;
  };

  private tag(bytes: Uint8Array): Uint8Array {
    const known = this.tagArrays.get(bytes);
    if (known !== undefined) {
      return known;
    }
    const spelling = latin1(bytes);
    const shared = this.tags.get(spelling) ?? bytes;
    this.tags.set(spelling, shared);
    this.tagArrays.set(bytes, shared);
    return shared;
  }

  // The list of a glyph's open sequences for its record, counted before it is made (CWE-770).
  private listed(open: ReadonlyArray<MarkedContent>): ReadonlyArray<GlyphMarkedContent> {
    if (this.marked?.open !== open) {
      this.reserveRecords(open.length * MARKED_CONTENT_HELD_BYTES);
      this.marked = { open, listed: open.map(({ tag, properties }) => ({ tag: this.tag(tag), mcid: mcidOf(this.document, properties) })) };
    }
    return this.marked.listed;
  }

  private reserveRecords(bytes: number): void {
    this.held?.records.reserve(bytes);
    this.heldRecords += bytes;
  }

  private compareFont(shown: ShownFont, font: FontModel): void {
    const first = shown.reads;
    const other = font.reads;
    const compared = other === undefined ? undefined : this.comparedReads?.get(other);
    if (compared !== undefined && compared.first === first?.membership && compared.other === other?.membership) {
      return;
    }
    if (compareAndRecordLoad(this.changedBetween, this.shownMarks, shown, font)) {
      shown.mixed = true;
      shown.simpleTrueType = false;
      shown.embeddedCmap = undefined;
    } else if (first !== undefined && other !== undefined) {
      this.comparedReads ??= new WeakMap();
      this.comparedReads.set(other, { first: first.membership, other: other.membership });
    }
  }

  // Whether painting in a space can paint a colorant other than the process colorants, as it can in a Pattern space, one that cannot be read, and a Separation or DeviceN space, on its own or as the base of an Indexed one, that names another (8.6.6.3 to 8.6.6.5).
  private spotSpace(read: ObjectReader, space: PdfObject | undefined): boolean {
    if (processComponents(read, space) !== undefined) {
      return false;
    }
    const base = space?.kind === 'array' && colorSpaceFamily(read, space) === 'Indexed' ? read(space.items[1]) : space;
    const family = colorSpaceFamily(read, base);
    if (base?.kind !== 'array' || (family !== 'Separation' && family !== 'DeviceN')) {
      return true;
    }
    const names = read(base.items[1]);
    if (family === 'Separation') {
      return !namesNoSpot(names);
    }
    if (names?.kind !== 'array') {
      return true;
    }
    return !allNameNoSpot(names, this.document.objects, () =>
      names.items.every(name => {
        chargeItems(1);
        return namesNoSpot(read(name));
      }),
    );
  }

  // Whether text can paint a colorant other than the process colorants: in a space of its fill or stroke that can, or as the operators of a Type 3 font's procedures, which run after the event, do.
  private paintsSpot(font: FontModel, { renderMode, fill, stroke }: GraphicsState): boolean {
    if (font.type3 !== undefined) {
      return true;
    }
    const read = (value: PdfObject | undefined): PdfObject | undefined => {
      try {
        return value?.kind === 'stream' ? value : this.document.objects.deref(value);
      } catch (error: unknown) {
        if (!unreadable(error)) {
          throw error;
        }
        return undefined;
      }
    };
    return (FILLING_MODES.has(renderMode) && this.spotSpace(read, fill.space)) || (STROKING_MODES.has(renderMode) && this.spotSpace(read, stroke.space));
  }

  add(event: TextShowEvent): void {
    const { font, state } = event;
    // One Tj is one operation however many glyphs it shows, so maxOperations does not bound the glyphs a page collects.
    if (this.glyphs.length + event.shown.glyphs.length + (event.unsplit === undefined ? 0 : 1) > this.maxGlyphs) {
      throw new ResourceLimitError('max-glyphs', `the page shows more than maxGlyphs (${String(this.maxGlyphs)}) glyphs`);
    }
    // A show of no glyph and no text gives no evidence, so it changes what the font reports only when it is the font's first show.
    const contributes = event.shown.glyphs.length > 0 || event.unsplit !== undefined;
    const shown = this.shownFonts.get(font.key);
    if (shown === undefined || (contributes && !shown.contributed)) {
      this.shownFonts.set(font.key, shownFont(this.shownMarks, font, contributes));
    }
    const { unsplit } = event;
    // ISO 32000-1:2008, 8.7.3.1: "Painting with the pattern replicates the cell at fixed horizontal and vertical intervals to fill an area"; the area is not tracked, so where the cell's glyphs land is unknown.
    const inPattern = event.context.sources.some(({ kind }) => kind === 'tiling-pattern');
    const source = sourceOf(event.context.sources, inPattern);
    // Indexed as the event's glyphs are, so a glyph left out holds its place.
    const pending: Array<{ index: number; state: GraphicsState; visibility: Visibility } | undefined> = [];
    // What `held` took for the entries pending from the previous text-show event, which this event's replace once it is done.
    const earlierPending = this.heldPending;
    // The glyph's text matrix is read in place, `textMatrix[at]` to `textMatrix[at + 5]`, from the string's packed matrices.
    const push = (
      glyph: FontGlyph | undefined,
      place: { textMatrix: ArrayLike<number>; at: number; positionKnown: boolean },
      layers: Pick<PageGlyph, 'text' | 'reason' | 'toUnicode'>,
    ): void => {
      const geometry = glyphGeometry(font, glyph, { state, textMatrix: place.textMatrix, at: place.at, userUnit: this.readUserUnit });
      // Products of finite operands can overflow (ISO 32000-1:2008, 8.3.4, 9.4.4); a glyph with no finite place is left out, so that no NaN or infinity reaches the caller. A glyph in a tiling cell runs at the finite pattern matrix (8.7.3.1), but a cell replicated under a matrix that is not finite gives it no place either.
      if (event.unplaced || !finiteGeometry(geometry)) {
        this.warnings.add(
          'bad-operands',
          event.unplaced
            ? 'a glyph is not reported: it is in the cell of a tiling pattern painted under a current transformation matrix that is not finite'
            : "a glyph is not reported: its place in the page's default user space is not finite",
        );
        this.complete = false;
        // The place it holds is counted as a pending glyph is, so that a string of such glyphs is bounded as one of drawn glyphs (CWE-770).
        if (glyph !== undefined && font.type3 !== undefined) {
          this.held?.pending.reserve(PENDING_TYPE3_HELD_BYTES);
          this.heldPending += PENDING_TYPE3_HELD_BYTES;
          pending.push(undefined);
        }
        return;
      }
      const index = this.glyphs.length;
      const fillAlpha = this.finiteAlpha(state.fillAlpha * state.group.alpha, 'nonstroking');
      const strokeAlpha = this.finiteAlpha(state.strokeAlpha * state.group.alpha, 'stroking');
      const empty = glyph?.empty ?? false;
      const visibility: Visibility = {
        hidden: event.hidden,
        type3: font.type3 !== undefined,
        seen: undefined,
        sources: event.context.sources,
        degenerate: geometry.degenerate,
        empty,
      };
      const invisibleBecause = invisibility(state, visibility);
      const code = glyph?.bytes ?? event.string;
      const encodingText = glyph?.encodingText ?? null;
      if (this.held !== undefined) {
        // ISO 32000-1:2008, 9.4.3: each string a text-showing operator shows makes one record a glyph, kept for the call and returned, so the records are counted before each is kept (CWE-770, CWE-400).
        this.reserveRecords(recordHeldBytes(code, [layers.text, layers.toUnicode, encodingText]));
        this.held.boxes.reserve(GLYPH_BOXES_HELD_BYTES);
        this.heldBoxes += GLYPH_BOXES_HELD_BYTES;
      }
      if (glyph !== undefined && visibility.type3) {
        this.held?.pending.reserve(PENDING_TYPE3_HELD_BYTES);
        this.heldPending += PENDING_TYPE3_HELD_BYTES;
        pending.push({ index, state, visibility });
      }
      this.keptClips.keep(state.clip);
      this.sequences.push(event.sequence);
      this.clips.push(state.clip);
      this.cores.push({ core: geometry.core, inner: geometry.coreInner, capHeight: geometry.capHeight });
      this.glyphs.push({
        index,
        code,
        cid: glyph?.cid,
        gid: glyph?.gid,
        font: font.key,
        text: layers.text,
        reason: layers.reason,
        toUnicode: layers.toUnicode,
        encodingText,
        notdef: glyph?.notdef ?? false,
        empty,
        actualText: this.spans.add(index, event.markedContent),
        writingMode: font.writingMode,
        origin: geometry.origin,
        advance: geometry.advance,
        width: glyph?.width,
        quad: geometry.quad,
        fontSize: geometry.fontSize,
        renderMode: state.renderMode,
        visible: invisibleBecause === undefined,
        invisibleBecause,
        fillAlpha,
        strokeAlpha,
        softMasked: state.softMask !== undefined || state.group.softMasked,
        covered: false,
        coreHidden: 'none',
        clip: inPattern ? 'unknown' : state.clip.classifyQuad(geometry.quad),
        positionKnown: place.positionKnown,
        extentEstimated: geometry.extentEstimated,
        source,
        markedContent: this.listed(event.markedContent),
      });
    };
    const before = this.glyphs.length;
    if (unsplit !== undefined) {
      push(undefined, { textMatrix: event.textMatrix, at: 0, positionKnown: event.positionKnown }, unsplitText(unsplit));
    }
    const { glyphs, textMatrices, positionKnown } = event.shown;
    for (const [index, glyph] of glyphs.entries()) {
      push(glyph, { textMatrix: textMatrices, at: 6 * index, positionKnown: positionKnown[index] === 1 }, glyphText(font, glyph));
    }
    if (this.glyphs.length > before && this.paintsSpot(font, state)) {
      this.held?.boxes.reserve(SPOT_SHOW_HELD_BYTES);
      this.heldBoxes += SPOT_SHOW_HELD_BYTES;
      this.spotShows.add(event.sequence);
    }
    if (shown?.contributed === true && contributes && !shown.mixed && shown.identitySerial !== font.identitySerial) {
      this.compareFont(shown, font);
    }
    this.type3 = { sequence: event.sequence, glyphs: pending };
    this.held?.pending.release(earlierPending);
    this.heldPending -= earlierPending;
  }

  // Table 58 gives the alpha constants as numbers, and products of finite ones can overflow; such a product is not reported, and visibility is judged from it as a renderer clamps it.
  private finiteAlpha(product: number, kind: 'nonstroking' | 'stroking'): number | undefined {
    if (Number.isFinite(product)) {
      return product;
    }
    this.warnings.add('bad-operands', `a glyph is reported without its ${kind} alpha: the product of its alpha constants is not finite`);
    this.complete = false;
    return undefined;
  }

  // Table 113: a d0 glyph's procedure "specifies both its shape and its colour", so whether it is hidden or seen at alpha 0 is what its own paints say, as for a procedure that declares neither; a d1 glyph's shape is painted with the text's colour and fill alpha, and only where its procedure paints, so a procedure that paints only in hidden content draws nothing.
  drawn(event: GlyphDrawnEvent): void {
    const glyph = this.type3?.sequence === event.text ? this.type3.glyphs[event.glyph] : undefined;
    const record = glyph === undefined ? undefined : this.glyphs[glyph.index];
    if (glyph === undefined || record === undefined || event.paints === 0) {
      return;
    }
    const hidden = glyph.visibility.hidden || event.visiblePaints === 0;
    if (event.described === 'd1' && !hidden) {
      return;
    }
    const seen = event.described === 'd1' ? undefined : event.seenPaints > 0;
    const invisibleBecause = invisibility(glyph.state, { ...glyph.visibility, hidden, seen });
    this.glyphs[glyph.index] = { ...record, visible: invisibleBecause === undefined, invisibleBecause };
  }

  fonts(): Array<TextFont> {
    return [...this.shownFonts.values()].map(font => {
      const { cmap, cmapMissing } = embeddedCmapOf(font);
      return { key: font.key, cmap, cmapMissing, simpleTrueType: font.simpleTrueType };
    });
  }

  // The advance boxes and then the core boxes of the glyphs, one at a time, so that no array of them is made beside the glyphs.
  private *boxes(): Generator<Quad> {
    for (const glyph of this.glyphs) {
      yield glyph.quad;
    }
    for (const { core } of this.cores) {
      yield core;
    }
  }

  /**
   * The glyphs, each marked covered when opaque rectangle fills after it cover its box, and with how much of its core box the clip, those fills and the edge of the page's visible box hide; covers come in content order.
   * A glyph marked so is replaced in the collector's own array, so that no copy of the array or of a record is held beside it; what the index of fills adds is taken through `held` and given back once the glyphs are marked.
   */
  markCoverage(covers: ReadonlyArray<CoverEvent>, visible: PageBox | undefined, held?: HeldCount): Array<PageGlyph> {
    // Without clipping or covers, and with every glyph within the page, the glyphs keep their initial cover and core visibility fields.
    if (covers.length === 0 && this.clips.every(clip => clip === Clip.NONE) && this.glyphs.every((glyph, at) => this.cutBy(visible, glyph, at) === undefined)) {
      return this.glyphs;
    }
    // The grid spans the core boxes as well as the advance boxes, since a glyph's ink box, which hiddenPart samples, can reach past its advance box.
    const bounds = quadBounds(this.boxes());
    if (bounds === undefined) {
      return this.glyphs;
    }
    const index = new CoverIndex(bounds, this.glyphs.length, held);
    try {
      this.markWith(index, covers, visible);
    } finally {
      index.releaseHeld();
    }
    return this.glyphs;
  }

  // The page's visible box where it cuts the core box of the glyph at an index; undefined where it does not, or where a tiling pattern's cell leaves the glyph's place unknown.
  private cutBy(visible: PageBox | undefined, glyph: PageGlyph, at: number): PageBox | undefined {
    const boxes = this.cores[at];
    return visible === undefined || boxes === undefined || inPatternCell(glyph) || boxHolds(visible, boxes.core) ? undefined : visible;
  }

  private markWith(index: CoverIndex, covers: ReadonlyArray<CoverEvent>, visible: PageBox | undefined): void {
    const result = this.glyphs;
    let next = covers.length - 1;
    // From the last glyph back, adding each fill before the glyphs shown ahead of it, so that each glyph is tested against the fills after it only.
    for (let at = result.length - 1; at >= 0; at--) {
      const glyph = result[at];
      const sequence = this.sequences[at] ?? Infinity;
      for (let cover = covers[next]; cover !== undefined && cover.sequence > sequence; cover = covers[--next]) {
        index.add(cover);
      }
      const clip = this.clips[at] ?? Clip.NONE;
      const boxes = this.cores[at];
      if (glyph === undefined || boxes === undefined) {
        continue;
      }
      const painted: PaintedGlyph = { clip, spot: this.spotShows.has(sequence) };
      const covered = coveredBy(index, glyph.quad, painted);
      const coreHidden = hiddenPart(glyph, boxes, { ...painted, covers: index, box: this.cutBy(visible, glyph, at) });
      if (covered || coreHidden !== 'none') {
        result[at] = { ...glyph, covered, coreHidden };
      }
    }
  }
}

// ISO 32000-1:2008, 14.11.2.1: "The crop box defines the region to which the contents of the page shall be clipped (cropped) when displayed or printed".
const boxesOf = (document: DocumentInternals, pageIndex: number, warnings: PageWarnings): Pick<PageText, 'cropBox' | 'mediaBox'> => {
  const page = document.pages[pageIndex];
  if (page === undefined) {
    return { cropBox: undefined, mediaBox: undefined };
  }
  try {
    const boxes = effectiveBoxes(document.objects, page, createInheritedCache());
    return { cropBox: boxes.CropBox.rect, mediaBox: boxes.MediaBox.rect };
  } catch (error: unknown) {
    if (!unreadable(error)) {
      throw error;
    }
    warnings.add('content-unreadable', `the page boxes cannot be read: ${error.message}`, 0, error.reason);
    return { cropBox: undefined, mediaBox: undefined };
  }
};

/**
 * The glyphs a page shows, in content order, each with its code, font, text layers and advance box in the page's default user space.
 * Text that optional content hides under the document's default configuration is listed with `visible: false` and `invisibleBecause: 'optional-content'`, and a fill it hides covers nothing; `optionalContent: 'print'` also applies each listed group's own PrintState, and `optionalContent: 'ignore'` reads the page as a reader without optional content support draws it.
 * Each page can hold at most 65,536 colour values in arrays of more than 4 values created by content across its current and saved graphics states in all open streams, with shared arrays counted once. Past that it throws ResourceLimitError `graphics-state-operands`.
 * Damaged content never throws: it becomes warnings and `complete: false`. A glyph whose origin, advance, quad or font size is not finite, as products of finite operands can make them, or that is in the cell of a tiling pattern painted under a current transformation matrix that is not finite, is left out with a `bad-operands` warning, and an alpha that is not finite is reported as undefined with one, so none of these fields holds NaN or infinity. A page index that is not a page, or an `annotations`, `optionalContent`, `maxGlyphs`, `maxOperations`, `maxContentBytes`, `maxProcessedBytes` or `maxHeldBytes` value outside its type, throws InvalidArgumentError, and content past `maxOperations`, `maxContentBytes`, `maxGlyphs`, `maxProcessedBytes`, the interpreter's fixed limits or the limits on reading optional content throws ResourceLimitError, as do tests of glyphs and fills against the clipping path past the processed bytes of the call, which they charge by the paths and edges they visit, and a reservation that `maxHeldBytes`, the document's `LoadOptions.maxHeldBytes` or the bound of a call on the document this one runs inside refuses once the document's caches have dropped what they keep, which throws ResourceLimitError `max-held-bytes`.
 */
export const extractText = (document: LoadedDocument, pageIndex: number, options: ExtractTextOptions = {}): PageText =>
  extractTextHeld(document, pageIndex, options, undefined);

/**
 * extractText with `ledger` as the call's held-bytes ledger in place of the one `maxHeldBytes` makes, which it then does not read, so that a test can read what each holder takes and gives back.
 */
export const extractTextHeld = (document: LoadedDocument, pageIndex: number, options: ExtractTextOptions, ledger: HeldBytes | undefined): PageText =>
  withCappedDocumentOperation(document, processedBytesCap('extractText', options), () => {
    const parts = internalsOf(document);
    if (parts === undefined) {
      throw new InvalidArgumentError('the document was not loaded by loadDocument');
    }
    const maxGlyphs = options.maxGlyphs ?? MAX_GLYPHS;
    // A limit that is not a count is refused rather than compared: no glyph count is ever past NaN.
    if (!Number.isSafeInteger(maxGlyphs) || maxGlyphs < 0) {
      throw new InvalidArgumentError(`extractText: maxGlyphs ${shownValue(maxGlyphs)} is not a non-negative safe integer`);
    }
    const limits = interpreterLimits('extractText', options);
    const optionalContent = optionalContentMode('extractText', options.optionalContent);
    const maxHeldBytes = heldBytesCap('extractText', options, parts);
    const held = ledger ?? new HeldBytes(maxHeldBytes === undefined ? undefined : { maxBytes: maxHeldBytes, reason: 'max-held-bytes', call: 'extractText' });
    const unnest = nestHeld(parts, held);
    try {
      // The holders take through the ledger only while it has a bound, its own or that of a call it runs inside, so that without one they do no counting work and nothing they decide depends on it.
      const holding = held.limited ? held : undefined;
      const release = holding === undefined ? undefined : holdDocument(parts, holding);
      try {
        return parts.objects.withEditHistory(changedBetween =>
          collectText(parts, pageIndex, options, { maxGlyphs, limits, optionalContent, changedBetween }, holding),
        );
      } finally {
        release?.();
      }
    } finally {
      unnest();
    }
  });

interface CollectSettings {
  readonly maxGlyphs: number;
  readonly limits: ReturnType<typeof interpreterLimits>;
  readonly optionalContent: ReturnType<typeof optionalContentMode>;
  readonly changedBetween: ObjectEditHistory;
}

// Interprets the page and collects its text, with the holders taking through `holding` when it is given and giving everything back before it returns or throws.
const collectText = (
  parts: DocumentInternals,
  pageIndex: number,
  options: ExtractTextOptions,
  settings: CollectSettings,
  holding: HeldBytes | undefined,
): PageText => {
  const { maxGlyphs, limits, optionalContent, changedBetween } = settings;
  const fonts = new FontCache(parts, options.cmapProvider, 'least-recently-used', 'all', {
    metrics: holding?.account('The font metrics lookups'),
    kept: holding?.account('The font cache', FONT_CACHE_HELD),
    programs: holding?.account('The font programs'),
  });
  const reader = optionalContent === 'ignore' ? 'ignore' : new OptionalContent(parts, optionalContent, holding?.account('The optional content'));
  const warnings = new PageWarnings('with-repeats');
  const collector = new TextCollector(
    parts,
    { pageIndex, maxGlyphs },
    changedBetween,
    warnings,
    holding === undefined
      ? undefined
      : {
          records: holding.account('The glyph records'),
          boxes: holding.account('The glyph boxes'),
          clips: holding.account('The clips of the glyphs'),
          pending: holding.account('The pending Type 3 glyphs'),
        },
  );
  const coversHeld = holding?.account('The covers');
  const indexHeld = holding?.account('The cover index');
  const covers: Array<CoverEvent> = [];
  try {
    const result = interpretPage(parts, pageIndex, {
      fonts,
      maxGlyphs,
      ...limits,
      ...INSPECTION_KEPT_CONTENT_LIMITS,
      held: holding?.account('The content interpretation'),
      kept:
        holding === undefined
          ? undefined
          : {
              clips: holding.account('The clipping paths', CLIP_PATHS_HELD),
              content: holding.account('The kept content'),
              fonts: holding.account('The dropped fonts kept', HELD_FONTS_HELD),
            },
      annotations: options.annotations ?? 'none',
      optionalContent: reader,
      text: event => {
        collector.add(event);
      },
      glyph: event => {
        collector.drawn(event);
      },
      cover: event => {
        // Keep the reservation for every fill. Only fills after the first glyph can enter the cover index.
        coversHeld?.reserve(COVER_HELD_BYTES);
        const first = collector.sequences[0];
        if (first !== undefined && event.sequence > first) {
          collector.keptClips.keep(event.clip);
          covers.push(event);
        }
      },
      warning: ({ code, detail, reason }) => {
        warnings.add(code, detail, 0, reason);
      },
    });
    const { cropBox, mediaBox } = boxesOf(parts, pageIndex, warnings);
    return {
      page: pageIndex,
      glyphs: collector.markCoverage(covers, visibleBox({ cropBox, mediaBox }), indexHeld),
      fonts: collector.fonts(),
      actualText: collector.spans.spans,
      cropBox,
      mediaBox,
      complete: result.complete && collector.complete && cropBox !== undefined,
      warnings: warnings.result(),
    };
  } finally {
    coversHeld?.release(coversHeld.rawBytes);
    collector.releaseHeld();
    fonts.releaseHeld();
    if (reader !== 'ignore') {
      reader.releaseHeld();
    }
  }
};
