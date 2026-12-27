import type { ContentSource, DrawEvent, DrawnEvent, DrawShape, MarkedContent, MissingAppearanceEvent, PaintEvent } from '../../content/contentEvents.ts';
import type { ObjectReader } from '../../content/defaultColorSpace.ts';
import type { ColorSpaceUse } from '../../content/graphicsState.ts';
import type { InspectWarning, InspectWarningCode } from '../../content/inspectWarning.ts';
import type { ContentLimits, InterpreterLimits } from '../../content/interpreterLimits.ts';
import type { AnnotationSelection, InterpretControl, InterpretOptions } from '../../content/interpretOptions.ts';
import type { OptionalContentSelection } from '../../content/optionalContent.ts';
import type { DocumentInternals } from '../../document/documentInternals.ts';
import type { LoadedDocument } from '../../document/loadDocument.ts';
import type { HeldCount, HeldMultiplier } from '../../error/heldCount.ts';
import type { CMapProvider } from '../../font/cmap/cmapProvider.ts';
import type { Matrix } from '../../number/matrix.ts';
import type { PdfDictionaryEntries, PdfDirectObject, PdfObject, PdfReference, ReadonlyPdfDirectObject } from '../../object/pdfObject.ts';
import type { HeldAccount, HeldBytes } from '../../operation/heldBytes.ts';
import type { IrregularToken } from '../../parse/lexer.ts';

import { sameBytes } from '../../bytes/compareBytes.ts';
import { paintAlpha, paintOverprint, paintOverprintMode } from '../../content/contentEvents.ts';
import { colorSpaceFamily, componentCount, componentRanges, DefaultColorSpaces, IndexedPalettes, withoutParameters } from '../../content/defaultColorSpace.ts';
import { PageWarnings } from '../../content/inspectWarning.ts';
import { interpretPage } from '../../content/interpreter.ts';
import { interpreterLimits } from '../../content/interpreterLimits.ts';
import { inspectedAnnotations, INSPECTION_KEPT_CONTENT_LIMITS, interpretationHolders } from '../../content/interpretOptions.ts';
import { FILLING_MODES, STROKING_MODES } from '../../content/operands.ts';
import { OptionalContent, optionalContentMode } from '../../content/optionalContent.ts';
import { TintTransforms } from '../../content/tintTransform.ts';
import { callLedger, withHeldDocument } from '../../document/documentHeld.ts';
import { heldBytesCap, processedBytesCap, requireInternals, requirePage, withCappedDocumentOperation } from '../../document/documentInternals.ts';
import { copiedBytes } from '../../error/allocation.ts';
import { InvalidArgumentError } from '../../error/invalidArgumentError.ts';
import { optionReader } from '../../error/optionReader.ts';
import { shownValue } from '../../error/shownValue.ts';
import { unreadable } from '../../error/unreadable.ts';
import { FONT_CACHE_HELD } from '../../font/boundedFonts.ts';
import { FontCache } from '../../font/fontCache.ts';
import { multiply } from '../../number/matrix.ts';
import { cloneDictionaryCharged } from '../../object/cloneObject.ts';
import { dictionaryOf, latin1, numberOf, referenceKey } from '../../object/objectValues.ts';
import { repeatsKeys } from '../../object/pdfDictionaryEntries.ts';
import { pdfName } from '../../object/pdfObject.ts';
import { chargeItems } from '../../operation/itemWork.ts';
import { currentMeter } from '../../operation/operation.ts';
import { REGULAR_NUMBER_LENGTH } from '../../parse/numberSpelling.ts';
import { colorantText } from '../colorantName.ts';

import { KeptResolutions } from './keptResolutions.ts';
import { isType3Text, markBeforeColour, ownSpaceCount, paintsInTextColour, patternMark, PendingType3Text, useOf } from './paintMark.ts';
import { SpellingStreams } from './spellingStreams.ts';

const COLOR_SPACE = pdfName('ColorSpace').bytes;
const PATTERN_TYPE = pdfName('PatternType').bytes;
const PATTERN_SHADING = pdfName('Shading').bytes;
const PATTERN_MATRIX = pdfName('Matrix').bytes;
const PATTERN_STATE = pdfName('ExtGState').bytes;
const STROKE_ALPHA = pdfName('CA').bytes;
const FILL_ALPHA = pdfName('ca').bytes;
const BLEND_MODE = pdfName('BM').bytes;
const SOFT_MASK = pdfName('SMask').bytes;
// The colours a walk keeps resolved by value, and the most components a colour kept has, so that the keys they hold stay small.
const MAX_KEPT_RESOLUTIONS = 4096;
const MAX_KEYED_COMPONENTS = 32;
const MCID = pdfName('MCID').bytes;
/** What each object number the walk reads is counted at under a held-bytes ledger with a bound, kept to check how the object is written once the walk ends: 80, above the 69.8 bytes a number, at most, that 4,097 to 262,145 numbers held in a set and in the arrays the check makes from it, on Node 26, measured as heap used plus ArrayBuffers after a forced collection, with 8 bytes more for the copy the sorted array is made from. */
const READ_OBJECT_HELD_BYTES = 80;

/** Selects which annotations are walked, how optional content is read, and the limits on the page, which count a form's content at each draw that is walked (see `forms`); an option outside its type throws InvalidArgumentError. */
export interface WalkPaintsOptions extends ContentLimits {
  /** Whose normal appearances are walked after the page content: those that print (ISO 32000-1:2008, 12.5.3, Table 165), all, or none, the default. Each annotation of an Annots array an edit set, written in a page dictionary an edit set or as an object an edit set or added, is charged 1,024 processed bytes before it is read, since no parse charges it. */
  readonly annotations?: AnnotationSelection;
  /** `default` reads optional content under the document's default configuration, as a printing application does (8.11.4.5); `print` does so too, except that a group OCProperties OCGs lists whose usage dictionary has a Print entry with a PrintState takes that state, ON or OFF (Table 102), as MuPDF 1.25.1 prints and `renderPage`'s `print` mode draws, where Ghostscript 10.05.1 with `-dPrinted` and pdf.js apply only OFF; `ignore` reads every paint as visible, as a reader without optional content support draws it; an `OptionalContentSelection` turns on the listed groups whose references `on` holds and turns off every other, reading membership dictionaries, OC entries and the configuration's Intent as `default` does (8.11.4.3, Table 101); `ignore` is not every group on, since a membership dictionary with policy AllOff or a visibility expression `[/Not …]` hides its content when every group is on. Default `default`. */
  readonly optionalContent?: 'default' | 'ignore' | 'print' | OptionalContentSelection;
  /**
   * The bytes the whole call may process, including the objects and streams it parses and decodes, the tint transforms it evaluates and, in `once-per-state` mode, the resource chains it builds past 4,096. Past it ResourceLimitError with reason `max-processed-bytes` is thrown.
   * The call runs under the smaller of this and the document's own limit, and inside an entry of a budget (`createBudget`), or a call on the same document, it also stops where that has no bytes left. Every call on the document, or synchronous read of a streamed save of it, made while the call runs, such as from a callback, is inside the cap: a paint callback's own reads of the document count against the walk's cap. Such a read from a call on another document, or of a streamed save, runs under budgets of its own without the option, so any cap, even one above the document's limit, counts it with the call. Building the fonts appended content shows, which the call does first, charges no processed bytes, so the cap does not bound it. Only processed bytes are capped: image limits are as without the option. Default: no cap.
   */
  readonly maxProcessedBytes?: number;
  /** Supplies predefined CMaps other than Identity-H and Identity-V for splitting text into glyphs. */
  readonly cmapProvider?: CMapProvider;
  /**
   * `every-draw`, the default, walks a form XObject's paints each time Do draws it. `once-per-state` walks them once for each distinct state that can change them and skips a later draw of the form in an equal state, so a page that places one form many times costs its distinct content: the limits count a skipped draw's Do operation and nothing of the form, neither its decode nor its content.
   * A skipped draw reports no paints and no warnings: its transforms, sources, marked content and optional content groups are not reported, and `paints` and `operations` count only what was walked. `visit` is called only for the paints walked, so it is called fewer times than in `every-draw`, and a callback that acts on its nth call, or returns `'stop'` after a count, sees a different paint there. The set of paints, compared without `sequence`, `transform`, `sources`, `markedContent` and `optionalContentGroups`, `complete` and every judgement made from that set are those of `every-draw`; counts, order and positions are not. The warning codes are the same when both walks keep all warnings. The exception is a form drawn under a finite current transformation matrix whose own `cm` operators or Matrix make a paint's matrix not finite at some placements only: the state compared leaves out the matrix, so a draw where they overflow, after one in an equal state where they do not, is skipped, and its `geometry-not-finite` paints, their `bad-operands` warnings and `complete` can differ from `every-draw`.
   * The state compared is everything a form inherits that can change a paint: the fill and stroke colour spaces and colours, the font, the text state, the alpha constants, the blend mode, whether a soft mask and a transfer function are set, the overprint flags and overprint mode, the enclosing transparency groups, whether optional content hides the draw, how many marked-content sequences are open and whether optional content hides one of them, in any reading and in one renderers agree on, the streams the draw is in and those being drawn, the resource dictionaries, and the document's revision. It is compared by value, except that a pattern, a colour of more than 32 components, a colour space or ColorSpace resource name that is not a name of at most 64 bytes, the streams a draw is in when one is a Type 3 glyph whose font and name together pass 1,024 characters, and a colour or set of streams whose description passes 1,024 characters or the bound below are compared by identity, as the resource dictionaries are; the font is compared by the identity the page's font cache gives it, so a font the cache dropped and read again is the same font while the cache keeps its record and no edit was made since the font was last selected, nor, for a font written directly in a resource dictionary, in the call, until its next selection after an edit that changed an object a load of it read, which reads it again with a new identity; after an edit made during the call that changed an object a font's load read, or the font a resource dictionary holds directly as the selecting stream's resources give it, the font's next selection reads it again with a new identity in both modes; and a font a graphics state still selects after the cache dropped it is a new font each time the 16 MiB counted of dropped fonts that graphics states keep lets it go, even when it is read again with the same identity, so the next draw in such a state is walked rather than skipped.
   * A form without an indirect reference, one an edit set or added, one whose run reads another stream an edit set or added, such as a nested form, a pattern cell, a glyph procedure, an Indexed lookup or the tint transform that a selected Separation or DeviceN colour space names directly, one whose run shows Type 3 text whose glyph paints in the colour of the text or has no procedure to run, and any form drawn under a current transformation matrix that is not finite, or in the cell of a tiling pattern that a paint under one draws, are walked at every draw. A stream an edit set or added that the run reads only as a subfunction of a stitching tint transform, through the Separation or DeviceN base of an Indexed space, or through a Separation or DeviceN Default space does not make the form walked at every draw, so past the bound on kept tint transforms, where `every-draw` builds such a transform again, the two modes can give different paints after a change made to that stream in place during the call. While Type 3 text of a glyph without a procedure to run waits for the next paint or clipping path at its depth or shallower, a draw whose first walk made one is walked again rather than skipped. A walk in which `visit` throws a ParseError or UnsupportedFeatureError, a font fails to load, or a paint is made under a current transformation matrix that is not finite, is not kept. Up to 4,096 states and 1,048,576 characters (UTF-16 code units) of keys and of the descriptions they share are kept for a page; past them, further draws are walked as in `every-draw`, and the states kept still skip.
   * A draw that is walked, in a new state or for any reason above, may read the form's content decoded earlier on the page rather than decoding it again, and then charges `maxProcessedBytes` what that decode charged for the stream's data and each filter's output. Since a skipped draw decodes nothing, a walked draw can decode the form where the same draw in `every-draw` reads kept content, and with a parsed-object cache too small to keep the objects that the form's Filter and DecodeParms name, that decode parses and charges them again, so the draw can charge more than in `every-draw`. `PaintWalk.formReuse` counts the draws skipped and the draws walked because the bounds were reached.
   */
  readonly forms?: 'every-draw' | 'once-per-state';
  /**
   * The most bytes the call may hold at once as its holders count them, a non-negative safe integer, capped by the document's own `LoadOptions.maxHeldBytes`; absent, the default, the document's cap alone bounds the call, and without one nothing does. A call made while another bounded call on the document runs counts what it holds of its own in the enclosing call's bound too, and a bounded call made from `visit` or a `cmapProvider` counts what it holds of its own in this call's bound, which bounds it even without a bound of its own; what the document holds is counted once, in the outermost call (CWE-770).
   * It counts the number of each object the walk reads, at 80 bytes, kept to check how each is written once the walk ends, and the object streams decoded again to read how objects are written, each buffer before it is allocated, the least recently read dropped for another; with `forms: 'once-per-state'`, each key of a form's state and each description keys share that the walk keeps, at 144 bytes beside two for each UTF-16 code unit, up to the 4,096 states and 1,048,576 characters above, and each resource name of more than 64 bytes kept for a read of content in the same way; the tint transforms kept, as the walk counts what they read and decode for its bound on them, and each stream a transform decodes as it decodes, each buffer before it is allocated, with 640 bytes for each evaluation kept and 16 for each number the evaluations hold; the fonts the content interpreter's font cache keeps, at 1.15 times what they count, their W and W2 lookups and a CIDToGIDMap stream as it is decoded, each buffer before it is allocated, until the font cache takes the count of its font; the operands, shown strings, optional content readings, kept content, clipping paths and dropped fonts the content interpreter holds; and what the document holds during the call, as `renderPage`'s `maxHeldBytes` counts it. The paints go to `visit` and are not kept. The figures are deterministic, not the heap.
   * When a reservation does not fit, the document's caches first drop what they keep, least recently used first, to be read and charged again when next needed; a reservation that still does not fit ends the call with ResourceLimitError `max-held-bytes`, whose detail names the holder, which every tolerant reader lets through (`mustPropagate`).
   */
  readonly maxHeldBytes?: number;
}

/** How a walk with `forms: 'once-per-state'` treated the draws of forms on its page. */
export interface FormReuse {
  /** The draws skipped because the form was walked before in an equal state. */
  readonly skipped: number;
  /**
   * The draws walked in a state that would have been kept but that the page could not keep, because it had reached its bound of 4,096 states or of 1,048,576 characters (see `WalkPaintsOptions.forms`). Every draw in such a state counts, the first among them, and each is walked as in `every-draw`.
   * The bounds are one reason among several that a draw is walked rather than skipped, and the others count in neither field: a new state that the page keeps; a form without an indirect reference or one an edit set or added; a walk not kept because the document was edited during it, because it read a stream an edit set or added, because it showed Type 3 text whose glyph paints in the colour of the text or has no procedure, or because `visit` threw a ParseError or UnsupportedFeatureError or a font failed to load in it; a draw walked again while Type 3 text waits; and a state that differs only in a value compared by identity, while the page has room for it.
   */
  readonly pastBounds: number;
}

/** The result of walking a page's paints. */
export interface PaintWalk {
  readonly page: number;
  /** False when some content could not be read or interpreted; a caller deciding what the page shows treats it as unknown. */
  readonly complete: boolean;
  /** Whether the callback stopped the walk; the paints after it were not walked. */
  readonly stopped: boolean;
  /** The content operations executed, counting the one whose paint stopped the walk. */
  readonly operations: number;
  /** The paints the callback received. */
  readonly paints: number;
  readonly warnings: ReadonlyArray<InspectWarning>;
  /** With `forms: 'once-per-state'`, how the walk treated the draws of forms, counted for this call alone; absent with `every-draw`. */
  readonly formReuse?: FormReuse;
}

/** The painting operation a paint is: a path's fill or stroke, a glyph's fill or stroke, an image, an image mask, a shading, or an annotation whose appearance is missing. */
export type PaintOperation = 'fill' | 'stroke' | 'text-fill' | 'text-stroke' | 'image' | 'image-mask' | 'shading' | 'annotation';

/** The colour space a colour is given in, with the component count for ICCBased and colorant names for Separation and DeviceN. */
export type PaintColorSpace =
  | { readonly family: 'DeviceGray' | 'DeviceRGB' | 'DeviceCMYK' | 'CalGray' | 'CalRGB' | 'Lab' }
  | { readonly family: 'ICCBased'; readonly components: number }
  | {
      readonly family: 'Separation';
      /**
       * The name decoded as UTF-8, retaining a leading U+FEFF, or `undefined` if the bytes are invalid UTF-8.
       * Compare text with `===`, since `trim()` can remove a leading U+00A0 (`#C2#A0`) or U+FEFF from a valid name.
       * Compare `colorantBytes` when the text is `undefined`.
       */
      readonly colorant: string | undefined;
      /** A fresh copy of the original PDF name bytes. */
      readonly colorantBytes: Uint8Array;
    }
  | {
      readonly family: 'DeviceN';
      /**
       * Names in component order, each decoded as UTF-8, retaining a leading U+FEFF, or `undefined` if its bytes are invalid UTF-8.
       * Compare text with `===`, since `trim()` can remove a leading U+00A0 (`#C2#A0`) or U+FEFF from a valid name.
       * When an entry is `undefined`, compare the bytes at its index in `colorantBytes`.
       */
      readonly colorants: ReadonlyArray<string | undefined>;
      /** Fresh copies of the original PDF name bytes in the same order as `colorants`. */
      readonly colorantBytes: ReadonlyArray<Uint8Array>;
    };

/**
 * A colour a paint deposits, resolved: its components clamped to the space's ranges, after Default colour space substitution (ISO 32000-1:2008, 8.6.5.6) and an Indexed space's lookup (8.6.6.3).
 * For a Separation or DeviceN space, `alternate` is the colour its tint transform gives in the alternate space (8.6.6.4), which a device without the colorants paints; undefined in any other space.
 */
export interface PaintColor {
  readonly space: PaintColorSpace;
  readonly components: ReadonlyArray<number>;
  /** Whether a Default colour space replaced the device space the content gave. */
  readonly substituted: boolean;
  readonly alternate: PaintColor | undefined;
}

/** A content stream a paint is in, outermost first: the page, a form, a tiling pattern's cell, a Type 3 glyph procedure with the name of its glyph and its first operator, d0 or d1 (Table 113), an annotation's appearance, or the group of a soft mask; a stream is named by its object number where it is an indirect object. */
export type PaintSource =
  | { readonly kind: 'page' }
  | {
      readonly kind: 'form';
      /** The object number of the form XObject, undefined where it is not an indirect object. */
      readonly objectNumber: number | undefined;
    }
  | {
      readonly kind: 'tiling-pattern';
      /** The object number of the pattern's stream, undefined where it is not an indirect object. */
      readonly objectNumber: number | undefined;
      /** Whether the pattern is coloured (PaintType 1), not uncoloured (PaintType 2; 8.7.3.3). */
      readonly colored: boolean;
    }
  | {
      readonly kind: 'type3-glyph';
      /** The object number of the glyph procedure's stream, undefined where it is not an indirect object. */
      readonly objectNumber: number | undefined;
      /** The glyph's name in the font's CharProcs. It is read as Latin-1, one byte per character. */
      readonly glyphName: string;
      /** The procedure's first operator, d0 or d1 (Table 113), undefined where it begins with another. */
      readonly described: 'd0' | 'd1' | undefined;
    }
  | {
      readonly kind: 'annotation';
      /** The annotation's index in the page's Annots array. */
      readonly index: number;
      /** Whether its flags make it print (12.5.3, Table 165). */
      readonly printable: boolean;
    }
  | {
      readonly kind: 'soft-mask';
      /** The object number of the soft mask's group XObject, undefined where it is not an indirect object. */
      readonly objectNumber: number | undefined;
    };

/** A marked-content sequence open at a paint (ISO 32000-1:2008, 14.6): its tag, its MCID, and the visibility optional content gives it. */
export interface PaintMarkedContent {
  /** The tag is read as Latin-1, one byte per character. */
  readonly tag: string;
  readonly mcid: number | undefined;
  readonly optionalContent: 'visible' | 'hidden' | undefined;
  /**
   * For a sequence with the tag OC and a named property list, the optional content groups whose states decide its visibility, in the order first named: the group the list names, or a membership dictionary's groups, those of its visibility expression VE where that is valid and otherwise those of its OCGs (ISO 32000-1:2008, 8.11.2.2, Table 99), whatever their states, its policy and its Not operators. A group OCProperties OCGs does not list, or whose intents the configuration does not use, has no effect and is left out (8.11.2.3).
   * Empty for any other sequence, for an inline property list, which 8.11.3.2 does not make optional content, and with `optionalContent: 'ignore'`, which reads no optional content. Compare references by object number and generation.
   */
  readonly optionalContentGroups: ReadonlyArray<PdfReference>;
}

/**
 * Why a paint leaves no mark.
 *
 * - `optional-content` — Optional content hides it (ISO 32000-1:2008, 8.11.3.1).
 * - `alpha` — Its alpha constant multiplied by that of its groups is 0 or less. For a `d1` Type 3 glyph that constant is the fill alpha, and in every render mode but 0 and 4 both alpha constants must be 0 because Ghostscript 10.05.1 or MuPDF 1.25.1 paints the glyph with the stroke alpha there. For an image or image mask, only the groups' alpha counts because Ghostscript 10.05.1 draws a downsampled image or image mask at any value of its own alpha.
 * - `soft-mask-group` — It is in the group of a soft mask, whose paints make the mask (11.6.5.2).
 * - `empty-pattern` — It paints in a Pattern space with no pattern chosen, whose initial colour "causes nothing to be painted" (8.6.8, Table 74).
 */
export type NoMarkReason = 'optional-content' | 'alpha' | 'soft-mask-group' | 'empty-pattern';

/**
 * Why the colour a paint deposits is not known.
 *
 * - `image-samples` — An image, whose samples are not read.
 * - `shading` — A shading, or a shading pattern.
 * - `color-unresolved` — A colour space or colour that cannot be read or resolved, a tint transform that cannot be evaluated, an Indexed index past hival, which renderers paint differently, or a Type 3 glyph whose procedure cannot be read.
 * - `none-colorant` — A Separation space whose colorant is None, or a DeviceN space whose colorants are all None. ISO 32000-1:2008, 8.6.6.4 requires no visible output, but MuPDF 1.25.1 paints the Separation space and Ghostscript 10.05.1 paints the DeviceN space in the alternate space.
 * - `no-appearance` — An annotation without a normal appearance to draw, or a widget whose appearance a reader constructs (12.7.2, NeedAppearances), which renderers draw differently.
 * - `default-color-space` — A device colour whose Default space is not ICCBased or whose replacement differs between resource dictionaries. ISO 32000-1:2008, 8.6.5.6 uses the current resource dictionary. MuPDF 1.25.1 skips non-ICCBased replacements. Ghostscript 10.05.1 uses the nearest stream drawing the content that has a Default space, and Poppler 25.03 uses the stream that selected the colour.
 * - `optional-content` — A paint that some renderers hide and others draw because of a visibility expression VE, the AllOn policy, a policy other than the four of Table 99, an OCGs entry that is not an array of groups, or an annotation's OC entry (ISO 32000-1:2008, 8.11.2.2 and 8.11.3.3). Ghostscript 10.05.1 ignores VE and, when printing, an annotation's OC. MuPDF 1.25.1 ignores VE and reads the AllOn policy and null OCGs entries differently. Poppler 25.03 reads an unknown policy differently.
 * - `blend-mode` — A blend mode other than Normal, which composites the colour with what is below.
 * - `transfer-function` — A transfer function, which changes the colour a device receives (10.4).
 * - `geometry-not-finite` — The current transformation matrix at the paint, or at the paint that draws the tiling pattern whose cell it is in, is not finite, as products of finite `cm` operands can make it (ISO 32000-1:2008, 8.3.4), so the paint has no position and `renderPage` does not draw it; it is given in place of any other reason the colour is unknown.
 * - `type3-stroke-color` — A paint of a `d1` Type 3 glyph procedure in a render mode that strokes, where the stroke colour differs from the fill colour of the text. ISO 32000-1:2008, 9.3.6 and Table 113 paint the glyph in the fill colour in every mode, but MuPDF 1.25.1 strokes it in the stroke colour.
 */
export type UnknownReason =
  | 'image-samples'
  | 'shading'
  | 'color-unresolved'
  | 'none-colorant'
  | 'no-appearance'
  | 'default-color-space'
  | 'optional-content'
  | 'blend-mode'
  | 'transfer-function'
  | 'geometry-not-finite'
  | 'type3-stroke-color';

/** What every paint carries. */
export interface PaintCommon {
  /** The paint's position among the paints of the walk. */
  readonly sequence: number;
  readonly operation: PaintOperation;
  /** Whether the paint is an inline image or image mask. */
  readonly inline: boolean;
  /** The alpha constant the paint is painted at (ca for fills and images, CA for strokes), times that of the transparency groups it is in; undefined when that product is not finite, which a `bad-operands` warning reports. */
  readonly alpha: number | undefined;
  /** The blend mode the paint is composited with: that of the groups it is in when not Normal, else its own. */
  readonly blendMode: string;
  /** Whether a soft mask applies to the paint or to a group it is in. */
  readonly softMasked: boolean;
  /** Whether a transfer function applies to the paint: TR or TR2 set in its graphics state, or in that of the paint that draws the tiling cell it is in. */
  readonly transfer: boolean;
  /** Whether the paint overprints (ISO 32000-1:2008, 8.6.7): the stroking overprint flag OP for strokes and text strokes, the nonstroking flag op for fills, images, shadings and text fills, as gs last set them (8.4.5, Table 58), or as the ExtGState of a shading pattern the paint is in sets them while it is painted (8.7.4.1, Table 76). */
  readonly overprint: boolean;
  /** The overprint mode OPM in force at the paint (8.6.7), whether or not it overprints, which a shading pattern's ExtGState can set as for `overprint`. */
  readonly overprintMode: 0 | 1;
  /** Whether optional content hides the paint. */
  readonly hidden: boolean;
  /** The current transformation matrix at the paint, mapping user space to the page's default user space; undefined when the matrix is not finite, which a `bad-operands` warning reports. */
  readonly transform: readonly [number, number, number, number, number, number] | undefined;
  /** The content streams the paint is in, outermost first. */
  readonly sources: ReadonlyArray<PaintSource>;
  /** The marked-content sequences open at the paint, outermost first. */
  readonly markedContent: ReadonlyArray<PaintMarkedContent>;
  /** The optional content groups the paint is under, outermost first and each once, as `PaintMarkedContent.optionalContentGroups` reads them: those of the sequences in `markedContent` and of the OC entries of the annotation, forms and image drawing the paint, each of which 8.11.3.3 applies to everything it draws. Empty with `optionalContent: 'ignore'`. */
  readonly optionalContentGroups: ReadonlyArray<PdfReference>;
}

/**
 * One painting operation of a page, and what it marks: `none` when it leaves no mark, `color` when it deposits `color` composited Normal with no transfer function, `unknown` when the walk cannot say what colour it leaves.
 * `none` is given before `unknown`, and `unknown` before `color`; an `unknown` paint carries the colour where it is resolved.
 */
export type PagePaint = PaintCommon &
  (
    | { readonly mark: 'none'; readonly noMarkBecause: NoMarkReason }
    | { readonly mark: 'color'; readonly color: PaintColor }
    | { readonly mark: 'unknown'; readonly unknownBecause: UnknownReason; readonly color: PaintColor | undefined }
  );

// What a paint marks, apart from what every paint carries; frozen, and shared between paints.
type Outcome =
  | { readonly mark: 'none'; readonly noMarkBecause: NoMarkReason }
  | { readonly mark: 'color'; readonly color: PaintColor }
  | { readonly mark: 'unknown'; readonly unknownBecause: UnknownReason; readonly color: PaintColor | undefined };

const none = (noMarkBecause: NoMarkReason): Outcome => Object.freeze({ mark: 'none', noMarkBecause });
const unknown = (unknownBecause: UnknownReason): Outcome => Object.freeze({ mark: 'unknown', unknownBecause, color: undefined });

const NONE = {
  'optional-content': none('optional-content'),
  alpha: none('alpha'),
  'soft-mask-group': none('soft-mask-group'),
  'empty-pattern': none('empty-pattern'),
} as const satisfies Record<NoMarkReason, Outcome>;

const UNRESOLVED = Object.freeze({ mark: 'unknown', unknownBecause: 'color-unresolved', color: undefined } as const);
const TYPE3_STROKE_COLOUR = unknown('type3-stroke-color');
const IMAGE_SAMPLES = unknown('image-samples');
const SHADING = unknown('shading');
const NO_APPEARANCE = unknown('no-appearance');
const CONTESTED = unknown('optional-content');
// A tiling pattern's paint, whose cell's paints are the walk's.
const CELLS = Symbol('cells');

const DEVICE_FAMILIES = ['DeviceGray', 'DeviceRGB', 'DeviceCMYK', 'CalGray', 'CalRGB', 'Lab'] as const;

const deviceFamily = (family: string): (typeof DEVICE_FAMILIES)[number] | undefined => DEVICE_FAMILIES.find(name => name === family);

const PAGE_SOURCES: ReadonlyArray<PaintSource> = Object.freeze([Object.freeze({ kind: 'page' })]);
const NO_MARKED_CONTENT: ReadonlyArray<PaintMarkedContent> = Object.freeze([]);
const NO_GROUPS: ReadonlyArray<PdfReference> = Object.freeze([]);
const NO_VALUES: ReadonlyArray<PdfDirectObject> = Object.freeze([]);
const IDENTITY: NonNullable<PaintCommon['transform']> = Object.freeze([1, 0, 0, 1, 0, 0] as const);

// Whether a paint is in the cell of a tiling pattern drawn by a paint with `depth` sources, or nested in one: the cell adds one source to those of the paint drawing it.
const inUnplacedCell = (sources: ReadonlyArray<ContentSource>, depth: number): boolean => sources[depth]?.kind === 'tiling-pattern';

type ResourceChain = PaintEvent['resourceChain'];

// A colour space as paints carry it, and the ranges of its components, flattened as `componentRanges` gives them.
interface ReadSpace {
  readonly described: PaintColorSpace;
  readonly ranges: ReadonlyArray<number>;
}

// The name bytes behind each Separation and DeviceN space described, which its `colorantBytes` copies at each read.
const nameBytesOf = new WeakMap<PaintColorSpace, ReadonlyArray<Uint8Array>>();

const sameNames = (left: ReadonlyArray<Uint8Array>, right: ReadonlyArray<Uint8Array>): boolean =>
  left.length === right.length &&
  left.every((name, index) => {
    const other = right[index];
    if (other?.length !== name.length) {
      return false;
    }
    currentMeter().charge(name.length);
    return sameBytes(name, other);
  });

const sameSpace = (left: PaintColorSpace, right: PaintColorSpace): boolean => {
  if (left.family === 'ICCBased' && right.family === 'ICCBased') {
    return left.components === right.components;
  }
  return left === right || (left.family === right.family && sameNames(nameBytesOf.get(left) ?? [], nameBytesOf.get(right) ?? []));
};

// The space a paint in `given` uses under a chain of resource dictionaries, with whether every renderer takes that one.
const underDefaults = (
  read: ObjectReader,
  defaults: DefaultColorSpaces,
  given: PdfObject | undefined,
  chain: ResourceChain,
): { readonly space: PdfObject | undefined; readonly agreed: boolean } => {
  // 8.6.5.6: the Default space of "the current resource dictionary", which renderers read from other streams drawing the content too.
  const space = defaults.device(given, chain.at(-1));
  // Ghostscript 10.05.1 reads the first of a repeated Default key, the others the last.
  const agreed =
    chain.every(resources => defaults.device(given, resources) === space) &&
    (!withoutParameters(given) ||
      !chain.some(resources => {
        const category = dictionaryOf(read(resources?.get(COLOR_SPACE)));
        return category !== undefined && repeatsKeys(category);
      }));
  return { space, agreed };
};

// The components and names are charged as they are compared (CWE-770).
const sameColour = (left: PaintColor | undefined, right: PaintColor | undefined): boolean => {
  if (left === undefined || right === undefined || left === right) {
    return left === right;
  }
  if (left.components.length !== right.components.length || left.substituted !== right.substituted) {
    return false;
  }
  chargeItems(left.components.length);
  return (
    left.components.every((value, index) => value === right.components[index]) &&
    sameSpace(left.space, right.space) &&
    sameColour(left.alternate, right.alternate)
  );
};

const freezeSource = (source: ContentSource): PaintSource => {
  switch (source.kind) {
    case 'page': {
      return Object.freeze({ kind: 'page' });
    }
    case 'form': {
      return Object.freeze({ kind: 'form', objectNumber: source.reference?.objectNumber });
    }
    case 'tiling-pattern': {
      return Object.freeze({ kind: 'tiling-pattern', objectNumber: source.reference?.objectNumber, colored: source.coloured });
    }
    case 'type3-glyph': {
      return Object.freeze({ kind: 'type3-glyph', objectNumber: source.reference?.objectNumber, glyphName: source.glyphName, described: source.described });
    }
    case 'annotation': {
      return Object.freeze({ kind: 'annotation', index: source.index, printable: source.printable });
    }
    case 'soft-mask': {
      return Object.freeze({ kind: 'soft-mask', objectNumber: source.group?.objectNumber });
    }
  }
};

/**
 * What a walk adds to each paint beside the fields `walkPaints` gives, and the events it gives `visit` beside paints, made once when the walk starts from what the walker lends it (`PaintWalkHandle`).
 * The fields are spread into the paint's own object, so a walk still makes one object a paint.
 */
export interface PaintExtension<G extends object, E extends object> {
  readonly start: (walk: PaintWalkHandle<E>) => PaintFields<G>;
  /** The bounds on the clipping paths kept that the walk gives the content interpretation in place of its defaults, with a clip node for each text clip whose glyphs are all lost (InterpretOptions `lostTextClips`), and what `kept.clips` takes for the walk's copy of each clipping path kept while a held-bytes ledger with a bound counts it (InterpretOptions `kept.clipCopies`); absent, the interpretation's defaults and no copies. */
  readonly clips?: Required<Pick<InterpretOptions, 'maxClipPaths' | 'maxClipPathBytes'>> & {
    readonly copies: { readonly node: number; readonly point: number };
  };
  /** Whether the walk also evaluates each Separation space's tint transform at tint 1.0 as it resolves a colour in the space, for `PaintWalkHandle.fullTintAlternate`; absent, it does not. */
  readonly fullTints?: boolean;
}

/** What a walker lends its extension. */
export interface PaintWalkHandle<E extends object> {
  /** Reports a warning, `bad-operands` unless `code` is given, and leaves the walk incomplete. */
  readonly damaged: (detail: string, code?: InspectWarningCode) => void;
  /** Gives `visit` an event that is not a paint, made `depth` content streams deep, first giving the Type 3 text paint waiting for its glyph procedure where a paint that deep would show the procedure did not run; the event is not counted among the paints. */
  readonly report: (depth: number, make: () => E) => InterpretControl;
  /** The frozen snapshots paints carry of their sources and marked content. */
  readonly sources: (sources: ReadonlyArray<ContentSource>) => ReadonlyArray<PaintSource>;
  readonly markedContent: (sequences: ReadonlyArray<MarkedContent>) => ReadonlyArray<PaintMarkedContent>;
  /** The optional content groups a paint with these open sequences and `PaintEvent.optionalContentValues` is under, as `PaintCommon.optionalContentGroups` gives them. */
  readonly optionalContentGroups: (sequences: ReadonlyArray<MarkedContent>, values: ReadonlyArray<PdfDirectObject> | undefined) => ReadonlyArray<PdfReference>;
  /** The transform a paint in these streams under `ctm` carries; `notFinite` names the matrix for want of which it has none. */
  readonly transform: (sources: ReadonlyArray<ContentSource>, ctm: PaintEvent['state']['ctm']) => PaintCommon['transform'];
  readonly notFinite: (sources: ReadonlyArray<ContentSource>) => string;
  /** A count named `holder` on the call's held-bytes ledger while it has a bound, counted at `multiplier`, undefined otherwise; what it holds when the walk ends, returns or throws, is given back then. */
  readonly account: (holder: string, multiplier?: HeldMultiplier) => HeldCount | undefined;
  /** With `PaintExtension.fullTints`, the alternate colour at tint 1.0 of the Separation colour the walk resolved for an event's space at `owner`, directly or as an Indexed space's base, resolved as a paint's `alternate` is; undefined where the walk resolved no alternate colour there, for any other space, for the colorants All and None, for an image and a shading, whose space the walk does not resolve, and for text in a Type 3 font, whose colour its glyph procedures give. It is taken from what resolving the colour kept, so it reads nothing. */
  readonly fullTintAlternate: (event: PaintEvent, owner: number) => PaintColor | undefined;
  /** How the Default colour spaces around an image event replace the device space its samples are in, their Indexed space's base is or their Separation or DeviceN space's alternate is, judged as a paint's are: the space, `unknown` where renderers would take different ones, and undefined where nothing replaces it or the image has no such space. */
  readonly imageSubstitute: (event: PaintEvent) => PaintColorSpace | 'unknown' | undefined;
  /** The shading a paint event shows in its own space at `owner`: that of `sh`, or of the shading pattern that is the space's colour; undefined for any other colour and for a shading that cannot be read, neither of which gives a warning. */
  readonly shading: (event: PaintEvent, shape: DrawShape | undefined, owner: number) => PaintShading | undefined;
}

/**
 * A shading a paint shows (ISO 32000-1:2008, 8.7.4): `shading`, the reference of the shading dictionary or stream, or a copy of a dictionary written directly where the shading is named; `pattern`, whether it is the shading of a shading pattern (8.7.4.1), in which its Background applies, and not what `sh` paints (8.7.4.2); `composited`, whether the pattern's ExtGState sets an alpha constant other than 1, a blend mode other than Normal or a soft mask, which composite the pattern before the paint does (11.6.7) and which `renderPage` and the paint's own fields leave out; `transform`, which maps the space of its coordinates to the page's default user space, the current transformation matrix for `sh`, and for a pattern its Matrix followed by the matrix at the start of the pattern's parent content stream (8.7.2), undefined where that is not finite; and `substitute`, how the Default colour spaces around the paint replace the device space its ColorSpace is or is over, as `imageSubstitute` gives it for an image.
 */
export interface PaintShading {
  readonly shading: ReadonlyPdfDirectObject;
  readonly pattern: boolean;
  readonly composited: boolean;
  readonly transform: PaintCommon['transform'];
  readonly substitute: PaintColorSpace | 'unknown' | undefined;
}

/** What an extension does in a walk. */
export interface PaintFields<G extends object> {
  /** The fields of a paint from its operation, its event and shape where it has them, its sequence, its transform and the index of the event's own space it paints, 0 for a paint without an event. */
  readonly fields: (
    operation: PaintOperation,
    event: PaintEvent | undefined,
    shape: DrawShape | undefined,
    sequence: number,
    transform: PaintCommon['transform'],
    owner: number,
  ) => G;
  /** Called with every paint event, before its paints are given. */
  readonly paint: (event: PaintEvent) => void;
  /** Called for each of a paint event's own spaces, `owner`, whose colour is a tiling pattern, which is no paint of its own, before the paints of the spaces after it. */
  readonly cells: (event: PaintEvent, operation: PaintOperation, owner: number, shape: DrawShape | undefined) => InterpretControl;
  /** The interpreter's draw handler, which makes it give each path paint its shape and keep the line parameters and clipping paths; undefined to interpret without one. */
  readonly draw: ((event: DrawEvent) => InterpretControl) | undefined;
}

const NO_FIELDS: object = Object.freeze({});
const NO_EXTENSION: PaintExtension<object, never> = {
  start: () => ({ fields: () => NO_FIELDS, paint: () => undefined, cells: () => undefined, draw: undefined }),
};

/** Walks one page's paints for one call, keeping frozen snapshots of what paints share. */
class PaintWalker<G extends object, E extends object> {
  private readonly read: ObjectReader;
  private readonly objects: DocumentInternals['objects'];
  private readonly defaults: DefaultColorSpaces;
  private readonly palettes: IndexedPalettes;
  private readonly tints: TintTransforms;
  private readonly streams: SpellingStreams;
  // The counts the extension made, given back when the call ends.
  private readonly accounts: Array<HeldAccount> = [];
  private readonly visit: (item: (PagePaint & G) | E) => InterpretControl;
  readonly extension: PaintFields<G>;
  private readonly sourceSnapshots = new WeakMap<ReadonlyArray<ContentSource>, ReadonlyArray<PaintSource>>();
  private readonly markedSnapshots = new WeakMap<ReadonlyArray<MarkedContent>, ReadonlyArray<PaintMarkedContent>>();
  // The reader optional content is read with, which names the groups of each value; undefined when optional content is ignored.
  private readonly optionalContent: OptionalContent | undefined;
  // The frozen reference of each group named, by the key of object number and generation the reader gives it, so that every list naming a group holds the same object.
  private readonly groupReferences = new Map<string, PdfReference>();
  // The marked-content entry of each sequence, which the interpreter keeps as one object while it is open, however often the open sequences change around it.
  private readonly markedEntries = new WeakMap<MarkedContent, PaintMarkedContent>();
  // The groups of each value, by the list of keys the reader keeps for it, so that every sequence and paint under the value alone shares one list.
  private readonly valueGroups = new WeakMap<ReadonlyArray<string>, ReadonlyArray<PdfReference>>();
  // The merge of each pair of lists of groups, outer then inner, so that a paint pays only for the pairs no paint before it merged.
  private readonly mergedGroups = new WeakMap<ReadonlyArray<PdfReference>, WeakMap<ReadonlyArray<PdfReference>, ReadonlyArray<PdfReference>>>();
  // The groups of each pair of open sequences and OC entries of the annotation, forms and image a paint is under, both as the interpreter shares them between paints.
  private readonly paintGroups = new WeakMap<ReadonlyArray<MarkedContent>, WeakMap<ReadonlyArray<PdfDirectObject>, ReadonlyArray<PdfReference>>>();
  private readonly transforms = new WeakMap<PaintEvent['state']['ctm'], NonNullable<PaintCommon['transform']>>();
  // Keyed weakly by the chain as well, so that a chain no stream or paint holds any longer is dropped with its resolutions.
  private readonly resolutions = new WeakMap<ColorSpaceUse, WeakMap<ResourceChain, Outcome | typeof CELLS>>();
  // Resolutions by the space, a family name by its spelling, then the resource chain, then the live reference and the components; see `resolveByValue`.
  private readonly kept = new KeptResolutions<PdfObject, ResourceChain, Outcome>(MAX_KEPT_RESOLUTIONS);
  // The object revision the kept resolutions were made at; an edit can change what a kept resolution read without a counted read, such as a tint transform's function, so an edit drops them.
  private keptRevision = 0;
  // What was read of each Separation and DeviceN space, and the object revision it was read at.
  private spaces = new WeakMap<PdfObject, ReadSpace>();
  private spacesRevision = 0;
  // The indirect objects the walk has read, each of which the parsed-object cache may have dropped and a later read parses again.
  private indirectReads = 0;
  private readonly blended = new WeakMap<Outcome, Outcome>();
  private readonly transferred = new WeakMap<Outcome, Outcome>();
  private readonly contested = new WeakMap<Outcome, Outcome>();
  private readonly comparedColours = new WeakMap<PaintColor, WeakMap<PaintColor, boolean>>();
  // With `PaintExtension.fullTints`, the colour at tint 1.0 that goes with each colour `colourIn` resolved in a Separation space, the alternate the space's tint transform gives at 1.0, and with each alternate colour resolved beside one, the alternate space's colour at 1.0.
  private readonly fullTintOf: WeakMap<PaintColor, PaintColor | undefined> | undefined;
  // The alternate colour at tint 1.0 of each Separation space object under each resource chain, dropped at an edit, which can change the tint transform a kept one read.
  private fullTints = new WeakMap<PdfObject, WeakMap<ResourceChain, PaintColor | undefined>>();
  private fullTintRevision = 0;
  // What `imageSubstitute` gave for each resource chain, by the device family, dropped at an edit, which can change a Default space.
  private imageSubstitutes = new WeakMap<ResourceChain, Map<string, PaintColorSpace | 'unknown' | undefined>>();
  private imageSubstituteRevision = 0;
  // The copy of each shading dictionary a paint shows that is no indirect object.
  private readonly directShadings = new WeakMap<PdfDictionaryEntries, PaintShading['shading']>();
  // A Type 3 text paint in the fill colour, which a d1 glyph procedure's paints follow; when no procedure runs for it, it is reported once the walk is past it.
  private readonly type3 = new PendingType3Text();
  // The number of sources of a paint that draws a tiling pattern under a current transformation matrix that is not finite, while its cell's paints, one source deeper, follow: the area the cell is replicated over has no position (ISO 32000-1:2008, 8.7.3.1), so they are reported without a transform.
  private unplacedCells: number | undefined = undefined;
  readonly warnings = new PageWarnings('with-repeats');
  private irregularContent: string | undefined = undefined;
  complete = true;
  count = 0;
  stopped = false;

  constructor(
    parts: DocumentInternals,
    visit: (item: (PagePaint & G) | E) => 'stop' | undefined,
    extension: PaintExtension<G, E>,
    optionalContent: OptionalContent | undefined,
    holding?: HeldBytes,
  ) {
    this.optionalContent = optionalContent;
    this.fullTintOf = extension.fullTints === true ? new WeakMap() : undefined;
    this.read = value => {
      if (value?.kind === 'reference') {
        this.indirectReads++;
      }
      try {
        return value?.kind === 'stream' ? value : parts.objects.deref(value);
      } catch (error: unknown) {
        if (!unreadable(error)) {
          throw error;
        }
        this.warnings.add('content-unreadable', `an object cannot be read: ${error.message}`, 1, error.reason);
        this.complete = false;
        return undefined;
      }
    };
    this.objects = parts.objects;
    this.defaults = new DefaultColorSpaces(this.read);
    this.palettes = new IndexedPalettes(parts, this.read);
    this.streams = new SpellingStreams(holding);
    this.tints = new TintTransforms(parts, this.read, undefined, holding?.account('The tint transforms'), this.streams);
    // A callback without type checking can return anything; only `stop` stops.
    this.visit = item => (visit(item) === 'stop' ? 'stop' : undefined);
    this.extension = extension.start({
      damaged: (detail, code = 'bad-operands') => {
        this.warnings.add(code, detail);
        this.complete = false;
      },
      report: (depth, make) => this.report(depth, make),
      sources: sources => this.sources(sources),
      markedContent: sequences => this.markedContent(sequences),
      optionalContentGroups: (sequences, values = NO_VALUES) => this.groupsOfPaint(sequences, values),
      transform: (sources, ctm) => this.transformIn(sources, ctm),
      notFinite: sources => this.notFinite(sources),
      account: (holder, multiplier) => {
        const account = holding?.account(holder, multiplier);
        if (account !== undefined) {
          this.accounts.push(account);
        }
        return account;
      },
      fullTintAlternate: (event, owner) => this.fullTintAlternate(event, owner),
      imageSubstitute: event => this.defaultSubstitute(event, event.colorSpaces[0]?.space),
      shading: (event, shape, owner) => this.shading(event, shape, owner),
    });
  }

  /** Gives back what the walker took through its counts, when the call ends. */
  releaseHeld(): void {
    this.tints.releaseHeld();
    this.streams.releaseHeld();
    for (const account of this.accounts) {
      account.release(account.rawBytes);
    }
  }

  private deliver(paint: PagePaint & G): InterpretControl {
    this.count++;
    const control = this.visit(paint);
    if (control === 'stop') {
      this.stopped = true;
    }
    return control;
  }

  private report(depth: number, make: () => E): InterpretControl {
    if (this.type3.endsAt(depth) && this.flush() === 'stop') {
      return 'stop';
    }
    const control = this.visit(make());
    if (control === 'stop') {
      this.stopped = true;
    }
    return control;
  }

  private sources(sources: ReadonlyArray<ContentSource>): ReadonlyArray<PaintSource> {
    if (sources.length === 1 && sources[0]?.kind === 'page') {
      return PAGE_SOURCES;
    }
    let snapshot = this.sourceSnapshots.get(sources);
    if (snapshot === undefined) {
      snapshot = Object.freeze(sources.map(source => freezeSource(source)));
      this.sourceSnapshots.set(sources, snapshot);
    }
    return snapshot;
  }

  private markedContent(sequences: ReadonlyArray<MarkedContent>): ReadonlyArray<PaintMarkedContent> {
    if (sequences.length === 0) {
      return NO_MARKED_CONTENT;
    }
    let snapshot = this.markedSnapshots.get(sequences);
    if (snapshot === undefined) {
      snapshot = Object.freeze(sequences.map(sequence => this.markedEntry(sequence)));
      this.markedSnapshots.set(sequences, snapshot);
    }
    return snapshot;
  }

  private markedEntry(sequence: MarkedContent): PaintMarkedContent {
    let entry = this.markedEntries.get(sequence);
    if (entry === undefined) {
      const { tag, properties, optionalContent, optionalContentValue } = sequence;
      const mcid = numberOf(properties?.get(MCID));
      entry = Object.freeze({
        tag: latin1(tag),
        mcid: mcid !== undefined && Number.isInteger(mcid) ? mcid : undefined,
        optionalContent,
        optionalContentGroups: this.groupsOf(optionalContentValue),
      });
      this.markedEntries.set(sequence, entry);
    }
    return entry;
  }

  private reference(key: string): PdfReference {
    let reference = this.groupReferences.get(key);
    if (reference === undefined) {
      const space = key.indexOf(' ');
      reference = Object.freeze({ kind: 'reference', objectNumber: Number(key.slice(0, space)), generation: Number(key.slice(space + 1)) });
      this.groupReferences.set(key, reference);
    }
    return reference;
  }

  // The groups one optional content value names; a value is read only where the interpreter recorded one, so that content without optional content reads no OCProperties.
  private groupsOf(value: PdfDirectObject | undefined): ReadonlyArray<PdfReference> {
    const keys = value === undefined ? undefined : this.optionalContent?.groupsOf(value);
    if (keys === undefined || keys.length === 0) {
      return NO_GROUPS;
    }
    let groups = this.valueGroups.get(keys);
    if (groups === undefined) {
      groups = Object.freeze(keys.map(key => this.reference(key)));
      this.valueGroups.set(keys, groups);
    }
    return groups;
  }

  // The groups of `outer` followed by those of `inner` it lacks. Each distinct pair is merged once, charged both lists' groups to the reader's entry budget, since the pairs a page can make grow with its operators and a merge with the groups of both; a merge that adds nothing is `outer` itself.
  private merged(reader: OptionalContent, outer: ReadonlyArray<PdfReference>, inner: ReadonlyArray<PdfReference>): ReadonlyArray<PdfReference> {
    if (inner.length === 0 || inner === outer) {
      return outer;
    }
    if (outer.length === 0) {
      return inner;
    }
    let byInner = this.mergedGroups.get(outer);
    const known = byInner?.get(inner);
    if (known !== undefined) {
      return known;
    }
    reader.chargeEntries(outer.length + inner.length);
    const present = new Set(outer);
    const added = inner.filter(group => !present.has(group));
    const groups = added.length === 0 ? outer : Object.freeze([...outer, ...added]);
    if (byInner === undefined) {
      byInner = new WeakMap();
      this.mergedGroups.set(outer, byInner);
    }
    byInner.set(inner, groups);
    return groups;
  }

  // The groups a paint is under, outermost first and each once. A sequence lies inside the first `optionalContentDepth` OC entries of the chain and outside the rest, since a stream continues the sequences of the stream drawing it and the chain grows by one entry for each annotation, form or image with an OC entry drawn.
  private groupsOfPaint(sequences: ReadonlyArray<MarkedContent>, values: ReadonlyArray<PdfDirectObject>): ReadonlyArray<PdfReference> {
    const reader = this.optionalContent;
    if (reader === undefined || (sequences.length === 0 && values.length === 0)) {
      return NO_GROUPS;
    }
    let byValues = this.paintGroups.get(sequences);
    const known = byValues?.get(values);
    if (known !== undefined) {
      return known;
    }
    let groups = NO_GROUPS;
    let next = 0;
    for (const { optionalContentValue, optionalContentDepth = 0 } of sequences) {
      if (optionalContentValue !== undefined) {
        while (next < Math.min(optionalContentDepth, values.length)) {
          groups = this.merged(reader, groups, this.groupsOf(values[next++]));
        }
        groups = this.merged(reader, groups, this.groupsOf(optionalContentValue));
      }
    }
    while (next < values.length) {
      groups = this.merged(reader, groups, this.groupsOf(values[next++]));
    }
    if (byValues === undefined) {
      byValues = new WeakMap();
      this.paintGroups.set(sequences, byValues);
    }
    byValues.set(values, groups);
    return groups;
  }

  // Undefined for a matrix that is not finite, so that no NaN or infinity reaches `visit`.
  private transform(ctm: PaintEvent['state']['ctm']): PaintCommon['transform'] {
    let snapshot = this.transforms.get(ctm);
    if (snapshot === undefined) {
      if (!ctm.every(value => Number.isFinite(value))) {
        return undefined;
      }
      snapshot = Object.freeze([ctm[0], ctm[1], ctm[2], ctm[3], ctm[4], ctm[5]] as const);
      this.transforms.set(ctm, snapshot);
    }
    return snapshot;
  }

  private unplaced(sources: ReadonlyArray<ContentSource>): boolean {
    return this.unplacedCells !== undefined && inUnplacedCell(sources, this.unplacedCells);
  }

  // The transform of a paint or clip in the streams `sources` under `ctm`; undefined in the cell of a tiling pattern that a paint under a matrix that is not finite draws, too.
  private transformIn(sources: ReadonlyArray<ContentSource>, ctm: PaintEvent['state']['ctm']): PaintCommon['transform'] {
    return this.unplaced(sources) ? undefined : this.transform(ctm);
  }

  // The matrix for want of which `transformIn` gives none, as a warning names it.
  private notFinite(sources: ReadonlyArray<ContentSource>): string {
    return this.unplaced(sources) ? 'that of the paint drawing its tiling pattern' : 'the current transformation matrix';
  }

  // The colour space a colour of `count` components is given in and their ranges, or undefined for a space of another count. What is read of a Separation or DeviceN space is kept for the space object until an edit, so that selecting a colour in it again reads none of its names again.
  private readSpace(space: PdfObject | undefined, count: number): ReadSpace | undefined {
    if (this.spacesRevision !== this.objects.objectRevision) {
      this.spacesRevision = this.objects.objectRevision;
      this.spaces = new WeakMap();
    }
    const known = space === undefined ? undefined : this.spaces.get(space);
    if (known !== undefined) {
      return known.ranges.length === count * 2 ? known : undefined;
    }
    // Compared first, so that what follows reads as many names or ranges as the colour has components.
    if (componentCount(this.read, space) !== count) {
      return undefined;
    }
    const described = this.describe(space);
    const ranges = componentRanges(this.read, space);
    if (described === undefined || ranges === undefined) {
      return undefined;
    }
    const read: ReadSpace = { described, ranges };
    if (space !== undefined && (described.family === 'Separation' || described.family === 'DeviceN')) {
      this.spaces.set(space, read);
    }
    return read;
  }

  // A colorant name of a colour space. A direct one was charged as its space was parsed, but any number of spaces and items can refer to an indirect one (CWE-770), whose bytes are charged as they are decoded.
  private colorantName(value: PdfDirectObject | undefined): PdfObject | undefined {
    const name = this.read(value);
    if (value?.kind === 'reference' && name?.kind === 'name') {
      currentMeter().charge(name.bytes.length);
    }
    return name;
  }

  // The colour space a colour is given in, or undefined for one the walk does not describe.
  private describe(space: PdfObject | undefined): PaintColorSpace | undefined {
    const family = colorSpaceFamily(this.read, space);
    if (family === undefined) {
      return undefined;
    }
    const device = deviceFamily(family);
    if (device !== undefined) {
      return Object.freeze({ family: device });
    }
    const second = space?.kind === 'array' ? space.items[1] : undefined;
    if (family === 'ICCBased') {
      const components = componentCount(this.read, space);
      return components === undefined ? undefined : Object.freeze({ family, components });
    }
    if (family === 'Separation') {
      const name = this.colorantName(second);
      if (name?.kind !== 'name') {
        return undefined;
      }
      const { bytes } = name;
      const space: PaintColorSpace = Object.freeze({
        family,
        colorant: colorantText(bytes),
        get colorantBytes(): Uint8Array {
          return copiedBytes(bytes, 'the bytes of a colorant name');
        },
      });
      nameBytesOf.set(space, [bytes]);
      return space;
    }
    if (family === 'DeviceN') {
      const array = this.read(second);
      if (array?.kind !== 'array') {
        return undefined;
      }
      // Any number of spaces can refer to one array of names (CWE-770).
      chargeItems(array.items.length);
      const names = array.items.map(item => this.colorantName(item));
      if (names.length === 0 || !names.every(name => name?.kind === 'name')) {
        return undefined;
      }
      const space: PaintColorSpace = Object.freeze({
        family,
        colorants: Object.freeze(names.map(({ bytes }) => colorantText(bytes))),
        get colorantBytes(): ReadonlyArray<Uint8Array> {
          return names.map(({ bytes }) => copiedBytes(bytes, 'the bytes of a colorant name'));
        },
      });
      nameBytesOf.set(
        space,
        names.map(({ bytes }) => bytes),
      );
      return space;
    }
    return undefined;
  }

  // Runs what `walkPaints` does not read, with a reader that adds what cannot be read to `unread`: it gives no warning and the objects read do not count among those `written` judges.
  private aside<T>(run: (read: ObjectReader, unread: ReadonlyArray<unknown>) => T): T {
    return this.objects.store.watch(
      () => undefined,
      () => {
        const unread: Array<unknown> = [];
        return run(value => {
          try {
            return value?.kind === 'stream' ? value : this.objects.deref(value);
          } catch (error: unknown) {
            if (!unreadable(error)) {
              throw error;
            }
            unread.push(error);
            return undefined;
          }
        }, unread);
      },
    );
  }

  // See `PaintWalkHandle.shading`. A shading written directly where it is painted is copied once, however many paints show it.
  private shading(event: PaintEvent, shape: DrawShape | undefined, owner: number): PaintShading | undefined {
    const { sources } = event.context;
    if (shape?.kind === 'shading') {
      const entries = dictionaryOf(shape.shading);
      return entries === undefined
        ? undefined
        : Object.freeze({
            shading: this.sharedShading(shape.reference, entries),
            pattern: false,
            composited: false,
            transform: this.transformIn(sources, event.state.ctm),
            substitute: this.defaultSubstitute(event, event.colorSpaces[0]?.space),
          });
    }
    const pattern = useOf(event, owner)?.pattern;
    if (pattern === undefined) {
      return undefined;
    }
    return this.aside(read => {
      const dictionary = dictionaryOf(read(pattern.value));
      const written = dictionary?.get(PATTERN_SHADING);
      const entries = dictionaryOf(read(written));
      if (numberOf(read(dictionary?.get(PATTERN_TYPE))) !== 2 || entries === undefined) {
        return undefined;
      }
      // ISO 32000-1:2008, 8.7.2: the pattern matrix maps pattern space to the default space of the pattern's parent content stream; an entry that is not a matrix is the identity, as a renderer reads it.
      const matrix = read(dictionary?.get(PATTERN_MATRIX));
      const [a, b, c, d, e, f] = matrix?.kind === 'array' && matrix.items.length === 6 ? matrix.items.map(item => numberOf(read(item))) : [];
      const placed: Matrix =
        a === undefined || b === undefined || c === undefined || d === undefined || e === undefined || f === undefined ? IDENTITY : [a, b, c, d, e, f];
      const state = dictionaryOf(read(dictionary?.get(PATTERN_STATE)));
      const mode = read(state?.get(BLEND_MODE));
      const mask = read(state?.get(SOFT_MASK));
      const opaque = [STROKE_ALPHA, FILL_ALPHA].every(name => (numberOf(read(state?.get(name))) ?? 1) === 1);
      const normal = mode === undefined || (mode.kind === 'name' && ['Normal', 'Compatible'].includes(latin1(mode.bytes)));
      return Object.freeze({
        shading: this.sharedShading(written?.kind === 'reference' ? written : undefined, entries),
        pattern: true,
        composited: !opaque || !normal || (mask !== undefined && mask.kind !== 'name'),
        transform: this.transformIn(sources, multiply(placed, pattern.parentState.ctm)),
        substitute: this.defaultSubstitute(event, read(entries.get(COLOR_SPACE))),
      });
    });
  }

  private sharedShading(reference: PdfReference | undefined, entries: PdfDictionaryEntries): PaintShading['shading'] {
    if (reference !== undefined) {
      return Object.freeze({ kind: 'reference', objectNumber: reference.objectNumber, generation: reference.generation });
    }
    let copy = this.directShadings.get(entries);
    if (copy === undefined) {
      copy = Object.freeze({ kind: 'dictionary', entries: cloneDictionaryCharged(entries, 'the shading', currentMeter()) });
      this.directShadings.set(entries, copy);
    }
    return copy;
  }

  // See `PaintWalkHandle.imageSubstitute`, for the space of a paint whose colour the walk does not resolve. Kept by the device family and the resource chain, which such paints share, so that an image drawn again reads no dictionary again.
  private defaultSubstitute(event: PaintEvent, space: PdfObject | undefined): PaintColorSpace | 'unknown' | undefined {
    return this.aside((read, unread) => {
      const family = colorSpaceFamily(read, space);
      // 8.6.6.3 and 8.6.6.4: the base of an Indexed space is its second item, and the alternate of a Separation or DeviceN space its third.
      const at = family === 'Indexed' ? 1 : family === 'Separation' || family === 'DeviceN' ? 2 : undefined;
      const given = space?.kind === 'array' && at !== undefined ? read(space.items[at]) : space;
      const name = withoutParameters(given) ? colorSpaceFamily(read, given) : undefined;
      const device = name === undefined ? undefined : deviceFamily(name);
      if (device === undefined) {
        return undefined;
      }
      if (this.imageSubstituteRevision !== this.objects.objectRevision) {
        this.imageSubstituteRevision = this.objects.objectRevision;
        this.imageSubstitutes = new WeakMap();
      }
      let byDevice = this.imageSubstitutes.get(event.resourceChain);
      if (byDevice === undefined) {
        byDevice = new Map();
        this.imageSubstitutes.set(event.resourceChain, byDevice);
      }
      if (byDevice.has(device)) {
        return byDevice.get(device);
      }
      const under = underDefaults(read, new DefaultColorSpaces(read), given, event.resourceChain);
      const components = colorSpaceFamily(read, under.space) === 'ICCBased' ? componentCount(read, under.space) : undefined;
      const substitute =
        under.agreed && under.space === given && unread.length === 0
          ? undefined
          : under.agreed && components !== undefined
            ? Object.freeze({ family: 'ICCBased' as const, components })
            : 'unknown';
      byDevice.set(device, substitute);
      return substitute;
    });
  }

  // A colour in a space that is not Indexed or Pattern: a device space replaced by its Default space, components clamped to the space's ranges, and a spot space's alternate colour; `alternate` is set for the alternate space itself, which 8.6.6.4 says "may be any device or CIE-based colour space but may not be another special colour space".
  // `reference` is the indirect object `given` was read from, when it was one.
  private colourIn(
    given: PdfObject | undefined,
    components: ReadonlyArray<number>,
    chain: ResourceChain,
    alternateSpace = false,
    reference?: PdfReference,
    fullTint?: ReadonlyArray<number>,
  ): Outcome {
    const { space, agreed } = underDefaults(this.read, this.defaults, given, chain);
    const read = this.readSpace(space, components.length);
    if (read === undefined) {
      return UNRESOLVED;
    }
    const { described, ranges } = read;
    const clamp = (values: ReadonlyArray<number>): ReadonlyArray<number> =>
      Object.freeze(values.map((value, index) => Math.min(Math.max(value, ranges[index * 2] ?? 0), ranges[index * 2 + 1] ?? 1)));
    const clamped = clamp(components);
    const substituted = space !== given;
    let doubted = !agreed || (substituted && described.family !== 'ICCBased');
    if (described.family !== 'Separation' && described.family !== 'DeviceN') {
      const colour: PaintColor = Object.freeze({ space: described, components: clamped, substituted, alternate: undefined });
      // `fullTint` holds the components the tint transform gives at 1.0 in this alternate space, read with the space and resources the colour at the painted tint read.
      if (fullTint !== undefined && fullTint.length === components.length) {
        this.fullTintOf?.set(colour, Object.freeze({ space: described, components: clamp(fullTint), substituted, alternate: undefined }));
      }
      return Object.freeze(doubted ? { mark: 'unknown', unknownBecause: 'default-color-space', color: colour } : { mark: 'color', color: colour });
    }
    if (alternateSpace) {
      return UNRESOLVED;
    }
    const evaluated = this.tints.alternate(space, clamped, space === given ? reference : undefined);
    // 8.6.6.4: the alternate at tint 1.0, evaluated beside the first colour resolved in the space under the chain, so that it reads only what that colour reads. All and None name no colorant an alternate stands in for.
    const fullTints =
      this.fullTintOf !== undefined && space !== undefined && described.family === 'Separation' && described.colorant !== 'All' && described.colorant !== 'None'
        ? this.fullTintsUnder(space)
        : undefined;
    const known = fullTints?.has(chain) === true;
    let alternate: PaintColor | undefined;
    if (evaluated !== undefined) {
      const full = fullTints === undefined || known ? undefined : this.tints.alternate(space, [1], space === given ? reference : undefined);
      // 8.6.5.6 replaces the alternate space by a Default space "only if the alternate colour space is actually selected", as it is where the alternate is painted.
      const resolved = this.colourIn(evaluated.space, evaluated.components, chain, true, undefined, full?.components);
      if (resolved.mark === 'color' || (resolved.mark === 'unknown' && resolved.unknownBecause === 'default-color-space')) {
        alternate = resolved.color;
        doubted ||= resolved.mark === 'unknown';
      }
    }
    const colour: PaintColor = Object.freeze({ space: described, components: clamped, substituted, alternate });
    if (fullTints !== undefined && alternate !== undefined) {
      const fullAlternate = known ? fullTints.get(chain) : this.fullTintOf?.get(alternate);
      fullTints.set(chain, fullAlternate);
      this.fullTintOf?.set(colour, fullAlternate);
    }
    // 8.6.6.4: "The special colorant name None shall not produce any visible output", which renderers do not all follow.
    if (
      (described.family === 'Separation' && described.colorant === 'None') ||
      (described.family === 'DeviceN' && described.colorants.every(name => name === 'None'))
    ) {
      return Object.freeze({ mark: 'unknown', unknownBecause: 'none-colorant', color: colour });
    }
    if (alternate === undefined) {
      return Object.freeze({ mark: 'unknown', unknownBecause: 'color-unresolved', color: colour });
    }
    return Object.freeze(doubted ? { mark: 'unknown', unknownBecause: 'default-color-space', color: colour } : { mark: 'color', color: colour });
  }

  // What a paint in a Pattern space marks; see `patternMark`.
  private pattern(use: ColorSpaceUse): Outcome | typeof CELLS {
    const mark = patternMark(this.read, use);
    return mark === 'cells' ? CELLS : mark === 'empty-pattern' ? NONE['empty-pattern'] : mark === 'shading' ? SHADING : UNRESOLVED;
  }

  // The outcome of a colour space use, read once for each use and chain of resource dictionaries, since colour operators make a use and paints share it.
  private resolve(use: ColorSpaceUse, chain: ResourceChain): Outcome | typeof CELLS {
    let byResources = this.resolutions.get(use);
    const known = byResources?.get(chain);
    if (known !== undefined) {
      return known;
    }
    const resolution = this.resolveByValue(use, chain);
    if (byResources === undefined) {
      byResources = new WeakMap();
      this.resolutions.set(use, byResources);
    }
    byResources.set(chain, resolution);
    return resolution;
  }

  // The outcome of a use, kept by its value for the walk, so that a colour operator that selects a colour again in the same space and resources resolves nothing again.
  // Only a resolution that read no indirect object and charged nothing is kept, so that it gives what resolving again would: a read of an indirect object can parse it again, charging and warning, once the parsed-object cache has dropped it, and a tint lookup charges each time. A use in a Pattern space with a pattern, in an Indexed space whose lookup is a stream, or of more than MAX_KEYED_COMPONENTS components, whose components are charged at each selection instead, is not kept, nor any past the first MAX_KEPT_RESOLUTIONS.
  private resolveByValue(use: ColorSpaceUse, chain: ResourceChain): Outcome | typeof CELLS {
    // An Indexed lookup held in a stream can be an array that an edit set and the caller changes during the walk without another edit, which the palette reads at each selection without a counted read (see `WalkPaintsOptions.forms`).
    const streamLookup = use.space?.kind === 'array' && use.space.items[3]?.kind === 'reference' && colorSpaceFamily(this.read, use.space) === 'Indexed';
    if (use.components.length > MAX_KEYED_COMPONENTS) {
      chargeItems(use.components.length);
    }
    if (use.pattern !== undefined || use.components.length > MAX_KEYED_COMPONENTS || streamLookup) {
      return this.resolveUse(use, chain);
    }
    // A family name is the same space however often the content spells it. The reference a space was read from is one `colourIn` hands the tint transforms while no edit has changed it.
    const space = use.space?.kind === 'name' ? (colorSpaceFamily(this.read, use.space) ?? use.space) : use.space;
    const live = use.reference !== undefined && use.revision === this.objects.objectRevision ? referenceKey(use.reference) : '';
    const key = `${live}/${use.components.join(' ')}`;
    if (this.keptRevision !== this.objects.objectRevision) {
      this.keptRevision = this.objects.objectRevision;
      this.kept.clear();
    }
    const known = this.kept.get(space, chain, key);
    if (known !== undefined) {
      return known;
    }
    const meter = currentMeter();
    const used = meter.used;
    const reads = this.indirectReads;
    const resolution = this.resolveUse(use, chain);
    if (resolution !== CELLS && meter.used === used && this.indirectReads === reads) {
      this.kept.set(space, chain, key, resolution);
    }
    return resolution;
  }

  private resolveUse(use: ColorSpaceUse, chain: ResourceChain): Outcome | typeof CELLS {
    let resolution: Outcome | typeof CELLS = UNRESOLVED;
    const family = colorSpaceFamily(this.read, use.space);
    if (family === 'Pattern') {
      resolution = this.pattern(use);
    } else if (family === 'Indexed') {
      // 8.6.6.3: the index selects a colour in the base space, which a Default space replaces with the colour unchanged (8.6.5.6).
      const [index] = use.components;
      const looked = index === undefined || use.components.length !== 1 ? undefined : this.palettes.lookup(use.space, index);
      if (looked !== undefined && use.space?.kind === 'array') {
        const base = use.space.items[1];
        resolution = this.colourIn(this.read(base), looked, chain, false, base?.kind === 'reference' ? base : undefined);
      }
    } else {
      // A space read before an edit of the document may no longer be what its reference resolves to, so it is not known by the reference.
      resolution = this.colourIn(use.space, use.components, chain, false, use.revision === this.objects.objectRevision ? use.reference : undefined);
    }
    return resolution;
  }

  // A paint of an event, with the shape its draw event gives where the walk has a draw handler: the one object made for each paint.
  private build(event: PaintEvent, operation: PaintOperation, owner: number, outcome: Outcome, shape?: DrawShape): PagePaint & G {
    const { state } = event;
    const sequence = this.count;
    const inline = event.kind === 'inline-image' || event.kind === 'inline-image-mask';
    const product = paintAlpha(event, owner);
    // Table 58 gives the alpha constants as numbers, and products of finite ones can overflow; the mark is judged from the product, as a renderer clamps it.
    const alpha = Number.isFinite(product) ? product : undefined;
    if (alpha === undefined) {
      this.warnings.add('bad-operands', `paint ${String(sequence)} is reported without its alpha: the product of its alpha constants is not finite`);
      this.complete = false;
    }
    const blendMode = state.group.blendMode === 'Normal' ? state.blendMode : state.group.blendMode;
    const softMasked = state.softMask !== undefined || state.group.softMasked;
    const transfer = state.transfer !== undefined || state.group.transfer !== undefined;
    const overprint = paintOverprint(event, owner);
    const overprintMode = paintOverprintMode(event, owner);
    const { hidden } = event;
    const transform = this.transformIn(event.context.sources, state.ctm);
    const sources = this.sources(event.context.sources);
    const markedContent = this.markedContent(event.markedContent);
    const optionalContentGroups = this.groupsOfPaint(event.markedContent, event.optionalContentValues ?? NO_VALUES);
    if (transform === undefined) {
      this.warnings.add('bad-operands', `paint ${String(sequence)} is reported without its transform: ${this.notFinite(event.context.sources)} is not finite`);
      this.complete = false;
    }
    const extra = this.extension.fields(operation, event, shape, sequence, transform, owner);
    // A paint that marks has no position to mark under a matrix that is not finite.
    const marked: Outcome =
      transform === undefined && outcome.mark !== 'none' ? { mark: 'unknown', unknownBecause: 'geometry-not-finite', color: outcome.color } : outcome;
    return {
      sequence,
      operation,
      inline,
      alpha,
      blendMode,
      softMasked,
      transfer,
      overprint,
      overprintMode,
      hidden,
      transform,
      sources,
      markedContent,
      optionalContentGroups,
      ...marked,
      ...extra,
    };
  }

  // Why a paint leaves no mark, before its colour is considered; see `markBeforeColour`.
  private noMark(event: PaintEvent, owner: number): Outcome | undefined {
    const reason = markBeforeColour(event, owner);
    return reason === undefined ? undefined : reason === 'undescribed' ? UNRESOLVED : NONE[reason];
  }

  // What one of an event's own spaces marks; undefined for a tiling pattern, whose cell's paints follow.
  private outcomeOf(event: PaintEvent, operation: PaintOperation, owner: number, use: ColorSpaceUse | undefined): Outcome | undefined {
    // A tiling pattern's paint is not a paint of its own, whatever would make it leave no mark: its cell's paints say that themselves.
    const resolution = use === undefined || operation === 'image' || operation === 'shading' ? undefined : this.resolve(use, event.resourceChain);
    if (resolution === CELLS) {
      return undefined;
    }
    const none = this.noMark(event, owner);
    if (none !== undefined) {
      return none;
    }
    if (operation === 'image') {
      return IMAGE_SAMPLES;
    }
    if (operation === 'shading') {
      return SHADING;
    }
    if (resolution === undefined) {
      return UNRESOLVED;
    }
    if (resolution.mark !== 'color') {
      return resolution;
    }
    const { state } = event;
    if ((state.group.blendMode === 'Normal' ? state.blendMode : state.group.blendMode) !== 'Normal') {
      return this.qualified(resolution, 'blend-mode');
    }
    if (state.transfer !== undefined || state.group.transfer !== undefined) {
      return this.qualified(resolution, 'transfer-function');
    }
    return resolution;
  }

  // What a paint that only contested optional content hides marks: nothing where it would leave no mark if drawn, else what it would mark, unknown; made once for each outcome.
  private hiddenByContested(event: PaintEvent, outcome: Outcome): Outcome {
    if (!event.contested || outcome.mark === 'none') {
      return outcome;
    }
    let hidden = this.contested.get(outcome);
    if (hidden === undefined) {
      hidden = Object.freeze({ mark: 'unknown', unknownBecause: 'optional-content', color: outcome.color });
      this.contested.set(outcome, hidden);
    }
    return hidden;
  }

  // A resolved colour that a blend mode or transfer function makes unknown, made once for each colour.
  private qualified(resolution: Outcome & { readonly mark: 'color' }, reason: 'blend-mode' | 'transfer-function'): Outcome {
    const cache = reason === 'blend-mode' ? this.blended : this.transferred;
    let outcome = cache.get(resolution);
    if (outcome === undefined) {
      outcome = Object.freeze({ mark: 'unknown', unknownBecause: reason, color: resolution.color });
      cache.set(resolution, outcome);
    }
    return outcome;
  }

  // Whether two colours are the same, compared once however many paints of a run of text share them.
  private sameColours(left: PaintColor, right: PaintColor): boolean {
    let byRight = this.comparedColours.get(left);
    let same = byRight?.get(right);
    if (same === undefined) {
      same = sameColour(left, right);
      if (byRight === undefined) {
        byRight = new WeakMap();
        this.comparedColours.set(left, byRight);
      }
      byRight.set(right, same);
    }
    return same;
  }

  // The alternate colours at tint 1.0 kept for a Separation space object, by resource chain; an edit drops them all.
  private fullTintsUnder(space: PdfObject): WeakMap<ResourceChain, PaintColor | undefined> {
    if (this.fullTintRevision !== this.objects.objectRevision) {
      this.fullTintRevision = this.objects.objectRevision;
      this.fullTints = new WeakMap();
    }
    let byChain = this.fullTints.get(space);
    if (byChain === undefined) {
      byChain = new WeakMap();
      this.fullTints.set(space, byChain);
    }
    return byChain;
  }

  // See `PaintWalkHandle.fullTintAlternate`. Only a space `outcomeOf` resolved is looked up, from the resolution it kept: the walk builds an image or shading paint without resolving its space, and a Type 3 text paint in `flush`.
  private fullTintAlternate(event: PaintEvent, owner: number): PaintColor | undefined {
    const operation = this.operationOf(event, owner);
    const use = useOf(event, owner);
    if (this.fullTintOf === undefined || use === undefined || operation === 'image' || operation === 'shading' || isType3Text(event)) {
      return undefined;
    }
    const resolution = this.resolutions.get(use)?.get(event.resourceChain);
    const colour = resolution === undefined || resolution === CELLS || resolution.mark === 'none' ? undefined : resolution.color;
    return colour === undefined ? undefined : this.fullTintOf.get(colour);
  }

  // The operation each of an event's own spaces paints: fill, then stroke, for B and text that fills and strokes.
  private operationOf(event: PaintEvent, owner: number): PaintOperation {
    switch (event.kind) {
      case 'fill-stroke': {
        return owner === 0 ? 'fill' : 'stroke';
      }
      case 'text': {
        return owner === 0 && FILLING_MODES.has(event.state.renderMode) ? 'text-fill' : 'text-stroke';
      }
      case 'image':
      case 'inline-image': {
        return 'image';
      }
      case 'image-mask':
      case 'inline-image-mask': {
        return 'image-mask';
      }
      case 'fill':
      case 'stroke':
      case 'shading': {
        return event.kind;
      }
      case 'clip': {
        return 'fill';
      }
    }
  }

  // A Type 3 text paint no procedure followed: its glyph's procedure is missing or cannot be read.
  private flush(): InterpretControl {
    const pending = this.type3.take();
    if (pending === undefined) {
      return undefined;
    }
    return this.deliver(this.build(pending, 'text-fill', 0, this.hiddenByContested(pending, this.noMark(pending, 0) ?? UNRESOLVED)));
  }

  paint(event: PaintEvent, shape: DrawShape | undefined): InterpretControl {
    if (this.type3.endsAt(event.context.sources.length) && this.flush() === 'stop') {
      return 'stop';
    }
    if (this.unplacedCells !== undefined && !inUnplacedCell(event.context.sources, this.unplacedCells)) {
      this.unplacedCells = undefined;
    }
    this.extension.paint(event);
    if (event.kind === 'clip') {
      return undefined;
    }
    // 9.6.5, Table 113: a Type 3 glyph is painted by its procedure, whose paints follow; for a d1 glyph they are in the colour of the text.
    if (isType3Text(event)) {
      this.type3.wait(event);
      return undefined;
    }
    const d1 = paintsInTextColour(event);
    const owners = ownSpaceCount(event);
    for (let owner = 0; owner < owners; owner++) {
      const operation = this.operationOf(event, owner);
      let outcome = this.outcomeOf(event, operation, owner, useOf(event, owner));
      // 9.3.6 has a d1 glyph painted in the fill colour in every mode, but MuPDF 1.25.1 strokes it in the stroke colour where the mode strokes; where the two differ, the colour is unknown.
      if (d1 && outcome?.mark === 'color' && STROKING_MODES.has(event.state.renderMode)) {
        const stroked = this.outcomeOf(event, operation, owner, event.state.stroke);
        if (stroked?.mark !== 'color') {
          outcome = UNRESOLVED;
        } else if (!this.sameColours(stroked.color, outcome.color)) {
          outcome = TYPE3_STROKE_COLOUR;
        }
      }
      // A tiling pattern's cell paints follow; under a matrix that is not finite, they are reported as `build` reports a paint there. A cell already reported so keeps the depth of the outermost.
      if (outcome === undefined && this.unplacedCells === undefined && !event.state.ctm.every(value => Number.isFinite(value))) {
        this.warnings.add('bad-operands', "a tiling pattern's cell is placed by a paint whose current transformation matrix is not finite");
        this.complete = false;
        this.unplacedCells = event.context.sources.length;
      }
      if (outcome === undefined && this.extension.cells(event, operation, owner, shape) === 'stop') {
        return 'stop';
      }
      if (outcome !== undefined && this.deliver(this.build(event, operation, owner, this.hiddenByContested(event, outcome), shape)) === 'stop') {
        return 'stop';
      }
    }
    return undefined;
  }

  // Whether a paint event with `shallowest` sources would end the wait as `paint` does; a draw of a form whose first walk made such an event is walked rather than skipped, so that the wait ends, and `visit` runs, where every draw ends it.
  endsWait(shallowest: number): boolean {
    return this.type3.endsAt(shallowest);
  }

  drawn(event: DrawnEvent): InterpretControl {
    this.type3.drawn(event.paint);
    return undefined;
  }

  missingAppearance(event: MissingAppearanceEvent): InterpretControl {
    if (this.flush() === 'stop') {
      return 'stop';
    }
    const common = {
      sequence: this.count,
      operation: 'annotation',
      inline: false,
      alpha: 1,
      blendMode: 'Normal',
      softMasked: false,
      transfer: false,
      overprint: false,
      overprintMode: 0,
      hidden: event.hidden,
      transform: IDENTITY,
      sources: Object.freeze([Object.freeze({ kind: 'annotation', index: event.index, printable: event.printable })]),
      markedContent: NO_MARKED_CONTENT,
      optionalContentGroups: this.groupsOf(event.optionalContentValue),
    } as const;
    const extra = this.extension.fields('annotation', undefined, undefined, common.sequence, common.transform, 0);
    if (event.hidden && !event.contested) {
      return this.deliver({ ...common, ...NONE['optional-content'], ...extra });
    }
    return this.deliver({ ...common, ...(event.hidden ? CONTESTED : NO_APPEARANCE), ...extra });
  }

  ambiguous(detail: string): InterpretControl {
    this.warnings.add('renderers-differ', detail, 1);
    this.complete = false;
    return undefined;
  }

  finish(): void {
    if (!this.stopped) {
      this.flush();
    }
  }

  // Ghostscript 10.05.1 and MuPDF 1.25.1 read a number into 256 characters and cut a longer one, and renderers decode some names differently; only the first such token of the content is kept, as its offset.
  irregularToken(offset: number, kind: IrregularToken): void {
    // A string of content gives no colour: an inline image, whose colour space can hold a lookup string, is a paint of unknown colour.
    if (kind !== 'string') {
      this.irregularContent ??= `a ${kind} at offset ${String(offset)} of its content stream`;
    }
  }

  // What the walk read that renderers have been seen to read differently: content, and the objects the walk read, as `ObjectStore.spelling` describes them, where Ghostscript 10.05.1 fails to read an object with a number of 256 characters or more and paints black where the object is a colour space or a function.
  written(objects: ReadonlySet<number>): void {
    if (this.irregularContent !== undefined) {
      this.ambiguous(`${this.irregularContent} is a number of more than ${String(REGULAR_NUMBER_LENGTH)} characters or a name that renderers read differently`);
    }
    const numbers = [...objects].toSorted((left, right) => left - right);
    const spellings = numbers.map(objectNumber => this.objects.spelling(objectNumber, this.streams));
    const irregular = numbers.filter((_, index) => spellings[index]?.regular === false);
    if (irregular.length > 0) {
      const listed = irregular.slice(0, 8).join(', ');
      this.ambiguous(
        `${irregular.length === 1 ? 'object' : 'objects'} ${listed}${irregular.length > 8 ? ' and others' : ''} ${irregular.length === 1 ? 'is' : 'are'} not regularly written: a number of more than ${String(REGULAR_NUMBER_LENGTH)} characters, a name renderers read differently, an integer without endobj, an object the cross-reference data has no entry for, a stream that does not end where its Length says, an object stream whose header or Length renderers read differently, or an object that cannot be read again`,
      );
    }
    // 7.3.4.2 reads a carriage return in a literal string as a line feed, alone or with one; MuPDF 1.25.1 and Poppler 25.03 keep both bytes, and Ghostscript reads a line feed before it otherwise, which changes the colours of an Indexed lookup written as a string.
    if (this.palettes.readString && spellings.some(spelling => spelling.carriageReturn)) {
      this.ambiguous('an object holds a literal string with a carriage return where an Indexed lookup is a string, which renderers read differently');
    }
  }
}

/**
 * Walks the paints of a zero-based page in content order, then those of the chosen annotations, calling `visit` with each until it returns `'stop'`: every fill, stroke, glyph fill or stroke, image, image mask and shading, in forms, tiling pattern cells, Type 3 glyph procedures, soft-mask groups and annotation appearances, and each chosen annotation whose appearance is missing.
 * A fill and stroke (`B`) and text that fills and strokes give two paints, fill first. A tiling pattern's paint and a Type 3 glyph's text are not paints of their own: their cell's or procedure's paints follow. Paths that only clip and text in render modes that paint nothing are not paints.
 * Each paint says what it marks (`mark`): `none` with the reason it leaves no mark, `color` with the colour it deposits, or `unknown` with the reason the walk cannot say, which a caller deciding what the page shows treats as anything.
 * Each page can hold at most 65,536 colour values in arrays of more than 4 values created by content across its current and saved graphics states in all open streams, with shared arrays counted once. Past that it throws ResourceLimitError `graphics-state-operands`.
 * The objects given to `visit` are frozen or its own, and share no state with the document or with later calls. Damaged content never throws: it becomes warnings and `complete: false`. No `transform` or `alpha` given to `visit` holds NaN or infinity: a paint whose current transformation matrix is not finite, or that is in the cell of a tiling pattern drawn under such a matrix, is given with `transform: undefined`, a `bad-operands` warning and, unless it leaves no mark, `unknownBecause: 'geometry-not-finite'`, and one whose alpha is not finite with `alpha: undefined` and a `bad-operands` warning. A page index that is not a page, a `visit` that is not a function, or an option outside its type throws InvalidArgumentError, and content past the limits, `maxProcessedBytes` among them, throws ResourceLimitError, as does a reservation that `maxHeldBytes`, the document's `LoadOptions.maxHeldBytes` or the bound of a call on the document this one runs inside refuses once the document's caches have dropped what they keep, which throws ResourceLimitError `max-held-bytes`. The end check for inline image data past maxDecodedBytes reports an inline-image-decode-limit warning and leaves the walk incomplete.
 */
export const walkPaints = (
  document: LoadedDocument,
  pageIndex: number,
  visit: (paint: PagePaint) => 'stop' | undefined,
  options: WalkPaintsOptions = {},
): PaintWalk => walkPaintsHeld(document, pageIndex, visit, options, undefined);

/**
 * walkPaints with `ledger` as the call's held-bytes ledger in place of the one `maxHeldBytes` makes, which it then does not read, so that a test can read what each holder takes and gives back.
 */
export const walkPaintsHeld = (
  document: LoadedDocument,
  pageIndex: number,
  visit: (paint: PagePaint) => 'stop' | undefined,
  options: WalkPaintsOptions,
  ledger: HeldBytes | undefined,
): PaintWalk =>
  runPaintWalk(
    'walkPaints',
    document,
    pageIndex,
    visit,
    options,
    NO_EXTENSION,
    ledger,
    () => optionReader('walkPaints', 'inspect-options').oneOf('forms', options.forms, ['every-draw', 'once-per-state']) ?? 'every-draw',
  );

/**
 * Runs a walk of a page's paints for `call`, which names the call in the errors it throws: checks the document, `visit` and the options walkPaints takes but `forms`, which `formsOf` reads and checks after the content limits, and walks with `extension`'s fields on each paint and its events beside them, under `ledger` in place of the ledger `maxHeldBytes` makes when it is given.
 */
export const runPaintWalk = <G extends object, E extends object>(
  call: 'walkPaints' | 'walkGeometry',
  document: LoadedDocument,
  pageIndex: number,
  visit: (item: (PagePaint & G) | E) => 'stop' | undefined,
  options: Omit<WalkPaintsOptions, 'forms'>,
  extension: PaintExtension<G, E>,
  ledger: HeldBytes | undefined,
  formsOf: () => NonNullable<WalkPaintsOptions['forms']>,
): PaintWalk =>
  withCappedDocumentOperation(document, processedBytesCap(call, options), () => {
    const parts = requireInternals(document, call);
    requirePage(parts.pages, call, pageIndex);
    // A callback without type checking can be anything.
    const callback: unknown = visit;
    if (typeof callback !== 'function') {
      throw new InvalidArgumentError(`${call}: visit ${shownValue(callback)} is not a function`, 'inspect-options', 'visit');
    }
    const limits = interpreterLimits(call, options);
    const annotations = inspectedAnnotations(call, options.annotations) ?? 'none';
    const mode = optionalContentMode(call, options.optionalContent);
    const forms = formsOf();
    const held = ledger ?? callLedger(call, heldBytesCap(call, options, parts));
    return withHeldDocument(parts, held, holding => walk(parts, pageIndex, visit, options, { limits, annotations, mode, forms }, extension, holding));
  });

interface WalkSettings {
  readonly limits: InterpreterLimits;
  readonly annotations: AnnotationSelection;
  readonly mode: ReturnType<typeof optionalContentMode>;
  readonly forms: NonNullable<WalkPaintsOptions['forms']>;
}

// Walks the page's paints, with the holders taking through `holding` when it is given and giving everything back before it returns or throws.
const walk = <G extends object, E extends object>(
  parts: DocumentInternals,
  pageIndex: number,
  visit: (item: (PagePaint & G) | E) => 'stop' | undefined,
  options: Omit<WalkPaintsOptions, 'forms'>,
  settings: WalkSettings,
  extension: PaintExtension<G, E>,
  holding: HeldBytes | undefined,
): PaintWalk => {
  const { limits, annotations, mode, forms } = settings;
  const fonts = new FontCache(parts, options.cmapProvider, 'least-recently-used', 'all', {
    metrics: holding?.account('The font metrics lookups'),
    kept: holding?.account('The font cache', FONT_CACHE_HELD),
    programs: holding?.account('The font programs'),
  });
  const reader = mode === 'ignore' ? 'ignore' : new OptionalContent(parts, mode, holding?.account('The optional content'));
  const walker = new PaintWalker(parts, visit, extension, reader === 'ignore' ? undefined : reader, holding);
  const { draw } = walker.extension;
  const { clips } = extension;
  const { held, kept } = interpretationHolders(holding);
  const readHeld = holding?.account('The objects read');
  // Every object the walk reads from the source is one a renderer reads too, and a renderer that fails to read one draws the page otherwise.
  const read = new Set<number>();
  try {
    const result = parts.objects.store.watch(
      objectNumber => {
        if (readHeld !== undefined && !read.has(objectNumber)) {
          readHeld.reserve(READ_OBJECT_HELD_BYTES);
        }
        read.add(objectNumber);
      },
      () => {
        const interpreted = interpretPage(parts, pageIndex, {
          fonts,
          ...limits,
          ...INSPECTION_KEPT_CONTENT_LIMITS,
          ...(clips === undefined ? null : { maxClipPaths: clips.maxClipPaths, maxClipPathBytes: clips.maxClipPathBytes, lostTextClips: 'keep' }),
          annotations,
          optionalContent: reader,
          // The groups each paint is under, which optional content ignored does not read.
          optionalContentRecording: reader === 'ignore' ? 'off' : 'record',
          overprint: 'read',
          forms,
          // A form walked once for each state keys its state by the resource chain's identity.
          resourceChains: forms === 'once-per-state' ? 'all' : 'bounded',
          held,
          kept:
            holding === undefined || kept === undefined
              ? undefined
              : {
                  ...kept,
                  forms: holding.account('The form states'),
                  ...(clips === undefined ? null : { clipCopies: clips.copies }),
                },
          paint: (event, _font, shape) => walker.paint(event, shape),
          ...(draw === undefined ? null : { draw }),
          drawn: event => walker.drawn(event),
          endsWait: shallowest => walker.endsWait(shallowest),
          missingAppearance: event => walker.missingAppearance(event),
          ambiguous: detail => walker.ambiguous(detail),
          warning: ({ code, detail, reason }) => {
            walker.warnings.add(code, detail, 0, reason);
          },
          irregularToken: (offset, kind) => {
            walker.irregularToken(offset, kind);
          },
        });
        walker.finish();
        return interpreted;
      },
    );
    if (!walker.stopped) {
      walker.written(read);
      // A file whose cross-reference data cannot be read is one each renderer rebuilds its own way: none of the three draws a page of a file whose trailer names no catalog, which this finds by reading every object.
      if (parts.base === undefined) {
        walker.ambiguous('the cross-reference data of the file was reconstructed, which renderers do each their own way');
      }
    }
    const walked: PaintWalk = {
      page: pageIndex,
      complete: result.complete && walker.complete,
      stopped: walker.stopped,
      operations: result.operations,
      paints: walker.count,
      warnings: walker.warnings.result(),
    };
    return result.formReuse === undefined ? walked : { ...walked, formReuse: result.formReuse };
  } finally {
    readHeld?.release(readHeld.rawBytes);
    walker.releaseHeld();
    fonts.releaseHeld();
    if (reader !== 'ignore') {
      reader.releaseHeld();
    }
  }
};
