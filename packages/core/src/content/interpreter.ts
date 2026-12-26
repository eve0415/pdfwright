import type { DocumentInternals } from '../document/documentInternals.ts';
import type { InheritedCache } from '../document/loadedPage.ts';
import type { PageEntry } from '../document/pageTree.ts';
import type { HeldCount, HeldMultiplier } from '../error/heldCount.ts';
import type { WorkMeter } from '../error/workBudget.ts';
import type { FontRead } from '../font/boundedFonts.ts';
import type { CodespaceBudget } from '../font/cmap/cmap.ts';
import type { DrawFont } from '../font/drawFont.ts';
import type { FontGlyph, FontModel, FontString } from '../font/fontModel.ts';
import type { PdfStream } from '../object/objectValues.ts';
import type { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import type { PdfDirectObject, PdfObject, PdfReference } from '../object/pdfObject.ts';
import type { MemoryStreamBytes, StreamBytes } from '../object/streamBytes.ts';
import type { IrregularToken } from '../parse/lexer.ts';
import type { FillRule } from './clip.ts';
import type { ContentOperand, ContentOperation, InlineImage, SpannedContentOperation } from './contentOperations.ts';
import type { FontSelection } from './fontSelections.ts';
import type { InlineImageSpace } from './inlineImageEnd.ts';
import type { InspectWarning, InspectWarningCode, InspectWarningReason } from './inspectWarning.ts';
import type { Matrix } from './matrix.ts';
import type { OperandStorage } from './operands.ts';
import type { OptionalContent } from './optionalContent.ts';
import type { RawPath } from './rawPath.ts';

import { createInheritedCache, inherited } from '../document/loadedPage.ts';
import { ancestorsOf } from '../document/pageTree.ts';
import { allocate, copiedBytes } from '../error/allocation.ts';
import { HeldMirror } from '../error/heldCount.ts';
import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { shownValue } from '../error/shownValue.ts';
import { unreadable } from '../error/unreadable.ts';
import { decodedBytesOrError } from '../filter/readStream.ts';
import { drawFont } from '../font/drawFont.ts';
import { FontCache } from '../font/fontCache.ts';
import { fontKey, fontResourceOwner, graphicsStateFontOwner, pageResourcesOwner } from '../font/loadFont.ts';
import { nameIs } from '../object/nameBytes.ts';
import { dictionaryOf, latin1, nameEquals, numberOf, numbersOf } from '../object/objectValues.ts';
import { nullEntriesOf, parsedDictionaryEntries, repeatsKeys, storesNull } from '../object/pdfDictionaryEntries.ts';
import { pdfName } from '../object/pdfObject.ts';
import { byteAt, byteView } from '../object/spanView.ts';
import { chargeItems, operationMemo } from '../operation/itemWork.ts';
import { currentMeter, pollStop, withCredit } from '../operation/operation.ts';
import { annotationFlags } from '../resourceGraph/annotationFlags.ts';

import { Clip, rectanglePath } from './clip.ts';
import { directValues, MAX_OPERATIONS, readContentByteSpans, readTransientContent } from './contentOperations.ts';
import { colorSpaceFamily, componentCount, componentRanges, processComponents } from './defaultColorSpace.ts';
import { FontSelections } from './fontSelections.ts';
import { FORM_MEMO_LIMITS, FormMemo } from './formMemo.ts';
import { GraphicsStateOperands } from './graphicsStateOperands.ts';
import { endsWhereRenderersEnd } from './inlineImageEnd.ts';
import { inspectWarning, InspectWarnings } from './inspectWarning.ts';
import { IDENTITY, multiply, multiplyAt, transformPoint } from './matrix.ts';
import { checkOperands, isTextRenderingMode } from './operands.ts';
import { pageContent } from './pageContent.ts';
import { PathBuilder } from './path.ts';
import { MAX_PATH_POINTS, PathRecorder } from './rawPath.ts';

// The content operations a page executes between two runs of a caller's shouldStop.
const STOP_POLL_OPERATIONS = 256;

const RESOURCES = pdfName('Resources').bytes;
const FONT = pdfName('Font').bytes;
const COLOR_SPACE = pdfName('ColorSpace').bytes;
const PATTERN = pdfName('Pattern').bytes;
const EXT_G_STATE = pdfName('ExtGState').bytes;
const XOBJECT = pdfName('XObject').bytes;
const SHADING = pdfName('Shading').bytes;
const SUBTYPE = pdfName('Subtype').bytes;
const TYPE = pdfName('Type').bytes;
const PARENT = pdfName('Parent').bytes;
const IMAGE_MASK = pdfName('ImageMask').bytes;
const PROPERTIES = pdfName('Properties').bytes;
const FILL_ALPHA = pdfName('ca').bytes;
const STROKE_ALPHA = pdfName('CA').bytes;
const BLEND_MODE = pdfName('BM').bytes;
const STROKE_OVERPRINT = pdfName('OP').bytes;
const FILL_OVERPRINT = pdfName('op').bytes;
const OVERPRINT_MODE = pdfName('OPM').bytes;
const SOFT_MASK = pdfName('SMask').bytes;
const MASK_SUBTYPE = pdfName('S').bytes;
const MASK_GROUP = pdfName('G').bytes;
const MATRIX = pdfName('Matrix').bytes;
const BBOX = pdfName('BBox').bytes;
const PATTERN_TYPE = pdfName('PatternType').bytes;
const GROUP = pdfName('Group').bytes;
const TRANSPARENCY = pdfName('Transparency').bytes;
const PAINT_TYPE = pdfName('PaintType').bytes;
const ANNOTS = pdfName('Annots').bytes;
const APPEARANCE = pdfName('AP').bytes;
const NORMAL_APPEARANCE = pdfName('N').bytes;
const APPEARANCE_STATE = pdfName('AS').bytes;
const FLAGS = pdfName('F').bytes;
const RANGE = pdfName('Range').bytes;
const COMPONENT_COUNT = pdfName('N').bytes;
const RECT = pdfName('Rect').bytes;
const OPTIONAL_CONTENT = pdfName('OC').bytes;
const BITS_PER_COMPONENT = pdfName('BitsPerComponent').bytes;
const FUNCTION_TYPE = pdfName('FunctionType').bytes;
const TRANSFER = pdfName('TR').bytes;
const TRANSFER_2 = pdfName('TR2').bytes;
const ROOT = pdfName('Root').bytes;
const ACRO_FORM = pdfName('AcroForm').bytes;
const NEED_APPEARANCES = pdfName('NeedAppearances').bytes;
/** The default for `InterpretOptions.maxClipGlyphs`: 262,144 glyphs. */
export const MAX_CLIP_GLYPHS = 262_144;

/** The processed bytes a glyph kept in a clip is charged: the six 8-byte numbers of the matrix it keeps, as a recorded point is charged its two coordinates. */
export const CLIP_GLYPH_BYTES = 48;

/**
 * The bytes a glyph added to a clip is counted against `InterpretOptions.maxClipPathBytes`, from the show operator that adds it until the clip node that keeps it is dropped: the glyph's entry, its matrix and its slot in the node's array.
 * Measured under V8 in Node 26 as heap and ArrayBuffer bytes after a forced collection, at a paint after ET, with 10,000 to 60,000 glyphs of one string kept in a text clip against the same string in render mode 0: 159 to 164 bytes a glyph.
 */
export const CLIP_GLYPH_HEAP_BYTES = 164;

/**
 * The bytes a shown string is counted through `InterpretOptions.held` for each byte of it, before its font splits it, until the string and its glyph procedures are done: a slot of 8 bytes in the array of codes the split reads and one in the array of glyphs it gives, a string giving at most one glyph a byte (ISO 32000-1:2008, 9.4.3).
 */
const SHOWN_SLOT_HELD_BYTES = 16;

/** The bytes a shown string whose glyphs are kept for a paint, a glyph procedure or a text handler is counted through `InterpretOptions.held` for each glyph, before the arrays are made: six 8-byte numbers of its text matrix and a byte for whether its position is known. */
const SHOWN_GLYPH_HELD_BYTES = 49;

/** The bytes such a string's two typed arrays are counted beside their elements. */
const SHOWN_ARRAYS_HELD_BYTES = 256;

/** The points `InterpretOptions.kept.clipCopies` counts each glyph of a text clip as: four, for the six numbers of the glyph's matrix and the fields that name the glyph, since `walkGeometry`, which counts a point at 88 bytes, measured its copy of a glyph at 274 bytes, above the 264 of three points. */
export const CLIP_COPY_GLYPH_POINTS = 4;

/** What a held-bytes ledger with a bound of its own counts `InterpretOptions.kept.clips` at: 1.1 times what it takes, above the 4.9 MiB the paths and text clip glyphs of the clipping paths kept were measured to hold at 4,718,592 bytes counted (docs/rendering.md, Memory). */
export const CLIP_PATHS_HELD: HeldMultiplier = { numerator: 11, denominator: 10 };

/** The default for `InterpretOptions.maxClipPaths`: 65,536 clipping paths, about 37 MB of heap at CLIP_PATH_BYTES and one point each. */
export const MAX_CLIP_PATHS = 65_536;

/**
 * The bytes the paths, text clip glyphs and the fonts of those glyphs may count at once, `maxClipPathBytes` of the interpretation `renderPage` gives at its default keptStateScaleBytes, which scales it, and `walkGeometry` gives: 4.5 MiB, past which ResourceLimitError `clip-paths` ends the page.
 * It exceeds the largest clipping path the renderer draws, 4,325,393 bytes: MAX_PATH_SEGMENTS curves, each in a subpath of its own, two verb bytes and four points of 16 bytes each, and a last move of 17 bytes, so that no clipping path that can be drawn ends a page alone; text clips count 164 bytes a glyph and each font of their glyphs at least 768 bytes once for each text object (DrawFont `counted`), so that more than 28,771 glyphs kept in clips at once end the page, and fewer beside their fonts: 28,765 glyphs in one Helvetica written directly in the page's resources, which counts 1,181 bytes.
 */
export const DRAWN_CLIP_PATH_BYTES = 4_718_592;

/** The clipping paths a page keeps at once, `maxClipPaths` of the interpretation `renderPage` gives at its default keptStateScaleBytes, which scales it, and `walkGeometry` gives: 8,192: measured on Node 26, the clipping paths kept hold up to about 10.2 MiB of records between the interpreter's nodes and the renderer's records, as 8,191 triangle clips do, and 8,191 clipping rectangles about 7.5 MiB with their paths, about 960 bytes each, beside a mask for a node that is not a rectangle, which maxRenderBytes reserves; past it ResourceLimitError `clip-paths` ends the page. */
export const DRAWN_CLIP_PATHS = 8192;

/**
 * The processed bytes a clipping path kept for a draw handler is charged as a node of the clip, beside the PATH_POINT_BYTES of each point of its path: the heap the node, its path and the path's two typed arrays hold.
 * Measured under V8 in Node 26 as heap and ArrayBuffer bytes after a forced collection, with 200,000 nodes kept against the same content keeping none: 560, 576 and 608 bytes a node for paths of one, two and four points, which is 544 beside the 16 charged for each point. A text clip holds about 240 bytes beside CLIP_GLYPH_HEAP_BYTES for each glyph, against this and CLIP_GLYPH_BYTES for each glyph.
 */
export const CLIP_PATH_BYTES = 544;

// The processed bytes each tint of the initial colour of a DeviceN space is charged: the 8-byte number cs or CS makes for it (8.6.8, Table 74).
const TINT_BYTES = 8;

const ISOLATED = pdfName('I').bytes;
const KNOCKOUT = pdfName('K').bytes;
const LINE_WIDTH = pdfName('LW').bytes;
const LINE_CAP = pdfName('LC').bytes;
const LINE_JOIN = pdfName('LJ').bytes;
const MITER_LIMIT = pdfName('ML').bytes;
const DASH = pdfName('D').bytes;

/** The default for `InterpretOptions.maxContentBytes`: 256 MiB. */
export const MAX_CONTENT_BYTES = 268_435_456;

/** The decoded content kept for later draws by inspection and by rendering at its default keptStateScaleBytes: 4 MiB. */
export const DEFAULT_KEPT_CONTENT_BYTES = 4_194_304;

/** The bytes a copy of an ExtGState's dash array holds beside its values: the array, its backing store's header and slack, and its entry in the map that keeps one for each indirect ExtGState. */
export const DASH_COPY_BYTES = 384;

/** The bytes each value of a copied dash array holds: its slot, and the number V8 keeps apart for a value that is not a small integer once the array is frozen. */
export const DASH_COPY_VALUE_BYTES = 32;

/** The bytes the content interpreter counts for one copy of an ExtGState's dash array of `length` values, from before the copy is made until the interpretation ends: DASH_COPY_BYTES and DASH_COPY_VALUE_BYTES a value, at least what the copy holds in V8. */
export const dashCopyHeldBytes = (length: number): number => DASH_COPY_BYTES + length * DASH_COPY_VALUE_BYTES;

/** The default for `InterpretOptions.maxKeptGraphicsStates`, and its figure in rendering at the default keptStateScaleBytes: 4,096. */
export const KEPT_GRAPHICS_STATES = 4096;

/** Page inspections bound kept content and tracked streams independently. */
export const INSPECTION_KEPT_CONTENT_LIMITS: Required<Pick<InterpretOptions, 'maxKeptContentBytes' | 'maxKeptContentRecords'>> = {
  maxKeptContentBytes: DEFAULT_KEPT_CONTENT_BYTES,
  maxKeptContentRecords: 65_536,
};

// Content execution uses JavaScript call frames for nested forms, patterns, glyphs and masks.
const MAX_CONTENT_DEPTH = 64;

// Saved graphics states and marked-content snapshots otherwise grow without an operator or byte limit.
const MAX_STATE_DEPTH = 64;

// The resource dictionaries of the streams being drawn, outermost first, as a scope gives them to its events.
type ResourceChain = ReadonlyArray<PdfDictionaryEntries | undefined>;

/** The number of resource chains a page interpretation can build before it empties the memo in `bounded` mode or starts charging new chains in `all` mode. */
const MAX_KEPT_RESOURCE_CHAINS = 4096;

/**
 * The processed bytes charged before a resource chain is built past MAX_KEPT_RESOURCE_CHAINS in `all` mode, beside RESOURCE_CHAIN_ENTRY_BYTES for each dictionary, to account for the chain and the records a paint walk can keep for it.
 * Measured under V8 in Node 26 as heap and ArrayBuffer bytes after a forced collection, on pages whose forms each draw two forms with Resources of their own, against the same page one level shallower: 476 to 484 bytes a chain of 18 or 19 dictionaries, 916 of 55 and 1,037 of 65, about 256 beside 12 for each dictionary; with a fill in each form and forms walked once for each state, 715, 1,175 and 1,294, about 470 beside 13 for each dictionary, which this and RESOURCE_CHAIN_ENTRY_BYTES charge 816, 1,392 and 1,552.
 */
const RESOURCE_CHAIN_BYTES = 512;

/** The processed bytes charged per dictionary when a resource chain is built past MAX_KEPT_RESOURCE_CHAINS in `all` mode, beside RESOURCE_CHAIN_BYTES. */
const RESOURCE_CHAIN_ENTRY_BYTES = 16;

/**
 * The processed bytes charged for each annotation of a page's Annots array that an edit set, written in a page dictionary an edit set or as an object an edit set or added, before the annotation is read, in every call that reads annotations (CWE-770, CWE-400).
 * No parse charges such an array or the annotations written in it, and no `maxObjectValues` bounds its length, while the optional content reader keeps a membership for the OC entry of each annotation it reads. Measured under V8 in Node 26 as heap and ArrayBuffer bytes after a forced collection, rendering 50,000 such annotations held about 499 bytes each when each OC entry named a missing object and 816 when each was a membership dictionary written directly with warnings of its own, at most 0.80 bytes for each byte this charges.
 */
const EDITED_ANNOTATION_BYTES = 1024;

// The key of a chain extended by a stream that has no resources, which a weak map cannot take as `undefined`.
const NO_RESOURCES: Readonly<Record<string, never>> = Object.freeze({});

/**
 * A content stream being interpreted: the page's content, a form XObject, a tiling pattern's cell, a Type 3 glyph procedure, an annotation's appearance stream, or the transparency group of a soft mask.
 * Streams are identified by reference, which a well-formed file always has because ISO 32000-1:2008, 7.3.8.1 says "All streams shall be indirect objects".
 */
export type ContentSource =
  | { readonly kind: 'page' }
  | { readonly kind: 'form'; readonly reference: PdfReference | undefined }
  | { readonly kind: 'tiling-pattern'; readonly reference: PdfReference | undefined; readonly coloured: boolean }
  | {
      readonly kind: 'type3-glyph';
      readonly reference: PdfReference | undefined;
      readonly font: string;
      readonly glyphName: string;
      readonly described: 'd0' | 'd1' | undefined;
    }
  | { readonly kind: 'annotation'; readonly index: number; readonly printable: boolean }
  | { readonly kind: 'soft-mask'; readonly group: PdfReference | undefined };

/** Whether colour operators take effect: 8.6.8 restricts them "In any glyph description that uses the d1 operator" and "In the content stream of an uncoloured tiling pattern", where they are ignored. */
export type ColourUse = 'used' | 'd1-glyph' | 'uncoloured-pattern';

/** Where a paint or text-show event happened. */
export interface PaintContext {
  /** The content streams being interpreted, outermost first: the page or an annotation appearance, then any forms, patterns, glyph procedures and soft-mask groups inside it. */
  readonly sources: ReadonlyArray<ContentSource>;
  readonly colour: ColourUse;
}

/** A pattern that scn or SCN selected in a Pattern colour space. */
export interface PatternUse {
  readonly name: Uint8Array;
  readonly reference: PdfReference | undefined;
  readonly value: PdfObject | undefined;
  /** The graphics state at the beginning of the content stream whose scn or SCN chose the pattern, the pattern's parent content stream, which ISO 32000-1:2008, 8.7.3.1 installs before a tiling pattern's cell is painted. */
  readonly parentState: GraphicsState;
  /** Whether colour operators take effect in that stream, and so in a coloured cell it paints. */
  readonly parentColour: ColourUse;
}

/** A colour space as a content stream selected it, and the colour set in it. */
export interface ColorSpaceUse {
  /** A family name, or the value a ColorSpace resource names, resolved; undefined when the operand named no resource. */
  readonly space: PdfObject | undefined;
  /** The ColorSpace resource name the operand used; undefined for a family name. */
  readonly resourceName: Uint8Array | undefined;
  /** The colour's components as last set, or the initial colour CS or cs set with the space (ISO 32000-1:2008, 8.6.8, Table 74); empty in a Pattern space until a pattern is set, and in a space that cannot be read. */
  readonly components: ReadonlyArray<number>;
  /** In a Pattern space, the pattern scn or SCN selected. */
  readonly pattern: PatternUse | undefined;
  /** The indirect object the ColorSpace resource refers to, when it is one, which stays the same however often the space is parsed again. */
  readonly reference?: PdfReference;
  /** The document's object revision when `space` was read from `reference`; after an edit, `space` may no longer be what `reference` resolves to. */
  readonly revision?: number;
}

/** A soft mask set by a graphics state parameter dictionary's SMask entry (ISO 32000-1:2008, 11.6.5.2, Table 144). */
export interface SoftMask {
  readonly dictionary: PdfDictionaryEntries;
  /** S, compared by its bytes and never decoded: `Alpha` or `Luminosity`, or undefined when S is absent, not a name, or any other name (ISO 32000-1:2008, 11.6.5.2, Table 144). */
  readonly subtype: 'Alpha' | 'Luminosity' | undefined;
  /** G: the transparency group XObject whose rendering defines the mask. */
  readonly group: PdfReference | undefined;
  /** 11.6.5.2: the group's Matrix concatenated with "the current transformation matrix at the moment the soft mask is established in the graphics state with the gs operator" defines the mask's coordinate system. */
  readonly ctm: Matrix;
}

/** A font a graphics state selected by Tf or gs: its selection, and for a font written directly where it was found, so that it can be found again once the reserve releases the selection's model. */
export interface FontUse {
  readonly selection: FontSelection;
  readonly found: FoundFont | undefined;
}

/** Where Tf or gs found a font written directly: the Resources dictionary of the stream that selected it, the owner of those resources, and the Font resource name or the ExtGState resource name whose Font array holds the font. */
export interface FoundFont {
  readonly resources: PdfDictionaryEntries | undefined;
  readonly owner: string;
  readonly category: 'font' | 'graphics-state';
  readonly name: Uint8Array;
}

/** The graphics state parameters the interpreter keeps (ISO 32000-1:2008, 8.4.1), including the text state (9.3.1), which q and Q save and restore with the rest. */
export interface GraphicsState {
  readonly ctm: Matrix;
  /** The current clipping path in page space (8.5.4), with its curves flattened, evaluated only for a cover handler: for any other it stays the clip the content starts with, whatever W, W* or a form's BBox does. The glyphs that text render modes 4 to 7 add make it unknown, since glyph outlines are not read. */
  readonly clip: Clip;
  readonly fill: ColorSpaceUse;
  readonly stroke: ColorSpaceUse;
  readonly font: FontUse | undefined;
  /** Tfs. */
  readonly fontSize: number;
  /** Tc. */
  readonly characterSpacing: number;
  /** Tw. */
  readonly wordSpacing: number;
  /** Th: Tz divided by 100 (9.3.4). */
  readonly horizontalScaling: number;
  /** TL. */
  readonly leading: number;
  /** Tr, 0 to 7 (9.3.6, Table 106). */
  readonly renderMode: number;
  /** Trise. */
  readonly rise: number;
  /** ca, the nonstroking alpha constant (8.4.5, Table 58). */
  readonly fillAlpha: number;
  /** CA, the stroking alpha constant. */
  readonly strokeAlpha: number;
  /** The current blend mode, a name from 11.3.5, Tables 136 and 137; Compatible reads as Normal. */
  readonly blendMode: string;
  readonly softMask: SoftMask | undefined;
  /** OP, whether stroking overprints (ISO 32000-1:2008, 8.4.5, Table 58; 8.6.7). Like op and OPM, it is read only under `overprint: 'read'` or for a cover handler and keeps its initial value otherwise. */
  readonly strokeOverprint: boolean;
  /** op, whether painting other than stroking overprints; an OP entry with no op entry beside it sets it as well (Table 58). */
  readonly fillOverprint: boolean;
  /** OPM, the overprint mode (8.6.7). An entry that is not a boolean for OP or op, or not the integer 0 or 1 for OPM, is ignored. */
  readonly overprintMode: 0 | 1;
  /**
   * The transfer function TR2, or else TR, last set (ISO 32000-1:2008, 8.4.5, Table 58; 10.4), as written: a function, an array of four, or a name other than Identity and Default; undefined for the identity and for the function in effect at the start of the page, which is none.
   * In a tiling cell it starts as that of the cell's parent stream (8.7.3.1), and `group.transfer` holds the paint's; for a paint in a shading pattern whose ExtGState sets one, it is that one (8.7.4.1, Table 76).
   */
  readonly transfer: PdfDirectObject | undefined;
  /** The line parameters a stroke uses (ISO 32000-1:2008, 8.4.3); kept only for a draw handler, and their initial values otherwise. */
  readonly line: LineStyle;
  /** The clipping paths in force, as a draw handler needs them, innermost first; kept only for a draw handler, and undefined otherwise. */
  readonly drawClip: DrawClip | undefined;
  /** How the transparency groups enclosing the content are composited, a tiling pattern's cell counting as one composited with the transparency of the paint that draws it (ISO 32000-1:2008, 11.6.7): the product of their alpha constants, the first blend mode other than Normal, and whether any of them is soft-masked. Content is seen at `fillAlpha` × `group.alpha`. */
  readonly group: GroupCompositing;
}

/** The line parameters of the graphics state (ISO 32000-1:2008, 8.4.1, Table 52; 8.4.3), as w, J, j, M and d or a graphics state parameter dictionary's LW, LC, LJ, ML and D last set them; a value outside what Table 52 and 8.4.3.6 allow is ignored. */
export interface LineStyle {
  readonly width: number;
  /** 0 butt, 1 round, 2 projecting square (Table 54). */
  readonly cap: number;
  /** 0 miter, 1 round, 2 bevel (Table 55). */
  readonly join: number;
  readonly miterLimit: number;
  /** The dash array, empty for a solid line, and the dash phase (8.4.3.6). */
  readonly dash: ReadonlyArray<number>;
  readonly dashPhase: number;
}

type DashStyle = Pick<LineStyle, 'dash' | 'dashPhase'>;
const EMPTY_DASH: ReadonlyArray<number> = Object.freeze([]);

// The line parameters a graphics state parameter dictionary sets (8.4.5, Table 58), each undefined where it sets none.
interface LineReading {
  readonly width: number | undefined;
  readonly cap: number | undefined;
  readonly join: number | undefined;
  readonly miterLimit: number | undefined;
  readonly dash: DashStyle | undefined;
}

// The overprint parameters a graphics state parameter dictionary sets (8.4.5, Table 58), each undefined where it sets none.
interface OverprintReading {
  readonly stroke: boolean | undefined;
  readonly fill: boolean | undefined;
  readonly mode: 0 | 1 | undefined;
}

const NO_OVERPRINT: OverprintReading = Object.freeze({ stroke: undefined, fill: undefined, mode: undefined });

// The transparency parameters a graphics state parameter dictionary sets (8.4.5, Table 58), the blend mode as recognised, and whether its SMask is a dictionary.
interface TransparencyReading {
  readonly fillAlpha: number | undefined;
  readonly strokeAlpha: number | undefined;
  readonly blendMode: string | undefined;
  readonly unnamedBlend: boolean;
  readonly removesMask: boolean;
  readonly maskDictionary: boolean;
}

// What gs read of an indirect graphics state parameter dictionary with no warning (8.4.5, Table 58), which a later gs selecting the same resource applies without reading it: numbers, booleans, names and references only, no parsed dictionary, and a dash array the interpreter keeps for the dictionary's reference anyway. A dictionary whose SMask is a dictionary, whose transfer function is written directly or whose Font array holds a font written directly is not kept.
interface KeptGraphicsState {
  readonly value: PdfReference;
  readonly transfer: PdfReference | 'absent' | undefined;
  readonly line: LineReading | undefined;
  readonly overprint: OverprintReading;
  readonly fillAlpha: number | undefined;
  readonly strokeAlpha: number | undefined;
  readonly blendMode: string | undefined;
  // Whether BM names no blend mode and is not an array, which renderers read differently when a blend mode other than Normal is current.
  readonly unnamedBlend: boolean;
  // Whether SMask is a name, which removes the soft mask.
  readonly removesMask: boolean;
  readonly font: { readonly value: PdfReference; readonly size: number } | undefined;
}

/**
 * A glyph a text paint draws or a text clip adds: what the renderer reads of its font (DrawFont), which holds no font model, the glyph as the font model reads the code, and the matrix that maps its glyph space, scaled by the font matrix to text space units, to page space: the text rendering matrix Trm = [Tfs × Th, 0, 0, Tfs, 0, Trise] × Tm × CTM (ISO 32000-1:2008, 9.4.4).
 * In vertical writing the text position is the glyph's origin 1, and the matrix first moves origin 0 there by the position vector's negative (9.2.4), when the font gives one.
 */
export interface DrawGlyph {
  readonly font: DrawFont;
  readonly glyph: FontGlyph;
  readonly matrix: Matrix;
  /** False after a glyph whose displacement is unknown or a string that could not be split, until a text-positioning operator sets the position again; the matrix then places the glyph where the position was last known. */
  readonly positionKnown: boolean;
}

/** The glyphs of one text paint: the glyphs the string showed, and the font and the text state that `drawGlyphAt` places each with. */
export interface DrawGlyphs {
  readonly font: DrawFont;
  readonly shown: ShownGlyphs;
  /** [Tfs×Th 0 0 Tfs 0 Trise] of ISO 32000-1:2008, 9.4.4. */
  readonly textScale: Matrix;
  readonly ctm: Matrix;
  readonly writingMode: 0 | 1;
}

/** Glyph `index` of a text paint with its text rendering matrix, Trm = [Tfs×Th 0 0 Tfs 0 Trise] × Tm × CTM (ISO 32000-1:2008, 9.4.4), from its origin 0, which vertical writing puts at −v from the text position (9.2.4); undefined past the last glyph. */
export const drawGlyphAt = ({ font, shown, textScale, ctm, writingMode }: DrawGlyphs, index: number): DrawGlyph | undefined => {
  const glyph = shown.glyphs[index];
  if (glyph === undefined) {
    return undefined;
  }
  const matrix = multiply(textScale, multiplyAt(shown.textMatrices, 6 * index, ctm));
  const vertical = writingMode === 1 ? glyph.vertical : undefined;
  return {
    font,
    glyph,
    matrix: vertical === undefined ? matrix : multiply([1, 0, 0, 1, -vertical.vx, -vertical.vy], matrix),
    positionKnown: shown.positionKnown[index] === 1,
  };
};

/**
 * One clipping path the current clip is the intersection of, linked to the clip it intersects (ISO 32000-1:2008, 8.5.4): a path W or W* made, a form's BBox under the form's matrix (8.10.1), or the glyphs a text object showed in render modes 4 to 7, whose outlines are combined into one path at ET (9.3.6).
 * A path node's `origin` is `content` for a path W or W* made and `bbox` for the BBox of a form, transparency group, soft mask group or annotation appearance (8.10.1, Table 95; 11.6.5.2; 12.5.5) or of a tiling cell (8.7.3.1, Table 75); a renderer clips by both alike.
 * A glyphs node's `lost` says that the text object also showed a string in a clipping mode that could not be read, so that its clip can be larger than that of `glyphs`, which holds those that were read.
 * Nodes are shared, so a consumer can key what it computes for a clip by the node.
 */
export type DrawClip =
  | { readonly kind: 'path'; readonly path: RawPath; readonly rule: FillRule; readonly origin: 'content' | 'bbox'; readonly parent: DrawClip | undefined }
  | { readonly kind: 'glyphs'; readonly glyphs: ReadonlyArray<DrawGlyph>; readonly lost: boolean; readonly parent: DrawClip | undefined };

/** The compositing of enclosing transparency group XObjects (ISO 32000-1:2008, 11.6.6), which Table 52 says reset the blend mode, soft mask and alpha constants inside them. */
export interface GroupCompositing {
  readonly alpha: number;
  readonly blendMode: string;
  readonly softMasked: boolean;
  /**
   * The transfer function of the paint that draws the tiling cell the content is in, which 11.7.5.2 applies, "in effect at the time of painting the last (topmost) elementary graphics object", where the cell's own state comes from the start of its parent stream (8.7.3.1); the innermost paint's that has one, undefined outside a cell and where none has.
   * Ghostscript 10.05.1 applies the cell's own and Poppler 25.03 the paint's.
   */
  readonly transfer: PdfDirectObject | undefined;
}

/** A marked-content sequence open where an event happened (ISO 32000-1:2008, 14.6). */
export interface MarkedContent {
  /** Tells sequences apart: unique within one interpretation. */
  readonly id: number;
  readonly tag: Uint8Array;
  /** The property list of BDC, inline or from the Properties resources (14.6.2); undefined for BMC or a name the resources do not define. */
  readonly properties: PdfDictionaryEntries | undefined;
  /** For BDC with the tag OC and a named property list, the visibility its optional content group or membership dictionary gives the sequence (ISO 32000-1:2008, 8.11.3.2); undefined for other sequences, for a list that has no effect, and when optional content is ignored. */
  readonly optionalContent: 'visible' | 'hidden' | undefined;
  /** Under `optionalContentRecording: 'record'`, for BDC with the tag OC and a named property list, the entry of the Properties resource the name selects, as written, a reference to the group or membership dictionary where it is indirect, whatever optional content the interpretation reads (ISO 32000-1:2008, 8.11.3.2); absent for other sequences, for an inline property list, which 8.11.3.2 does not make optional content, and when nothing is recorded. */
  readonly optionalContentValue?: PdfDirectObject;
  /** Present with `optionalContentValue`: how many of the `optionalContentValues` of a paint inside the sequence enclose it, those of the stream the sequence began in, so that a consumer can order the two lists by nesting; a stream drawn inside the sequence continues it and adds its own entries after them. */
  readonly optionalContentDepth?: number;
  /** The position, among the open sequences, of the innermost one that optional content hides, this one included; undefined when none is hidden. */
  readonly hiddenFrom: number | undefined;
  /** The same for a sequence that optional content hides in a reading renderers agree on (see `PaintEvent.contested`). */
  readonly agreedFrom: number | undefined;
  /** The text object open when the sequence began, numbered in order of BT; undefined outside one. 14.6 forbids a sequence to cross BT and ET. */
  readonly textObject: number | undefined;
}

export type PaintKind = 'fill' | 'stroke' | 'fill-stroke' | 'clip' | 'text' | 'image' | 'image-mask' | 'inline-image' | 'inline-image-mask' | 'shading';

/**
 * A painting operation. `colorSpaces` are the spaces it paints in: the fill space, the stroke space or both for paths and text, an image's own space or the fill space for an image mask, a shading's space.
 * A Pattern space is followed by the space the pattern paints in when it has one: a shading pattern's shading space, or an uncoloured tiling pattern's base space with the components set by scn; a coloured tiling pattern's cell reports its own events.
 * A `clip` event is a path ended by n after W or W*, which paints nothing; its spaces are the fill and stroke spaces current when it was built.
 * Text in a Type 3 font gives one `text` event before each glyph it draws: in the fill space for a `d1` glyph, whose shape is painted in the colour of the text, and for a glyph whose procedure is missing or cannot be decoded; in no space for any other glyph, whose procedure's own events report what it paints (ISO 32000-1:2008, 9.6.5, Table 113).
 */
export interface PaintEvent {
  readonly kind: PaintKind;
  readonly colorSpaces: ReadonlyArray<ColorSpaceUse>;
  /** Resources active in the content stream, including Default* device-colour replacements. */
  readonly resources: PdfDictionaryEntries | undefined;
  /** The resources of the page and of each stream drawing the content, outermost first, ending with `resources`; renderers differ in which of them a Default colour space comes from (8.6.5.6). */
  readonly resourceChain: ReadonlyArray<PdfDictionaryEntries | undefined>;
  /** For each of `colorSpaces`, the index of the operation's own space it belongs to: its own index for the fill, stroke, image or shading space, the index of the Pattern space for a space a pattern paints in. */
  readonly spaceOf: ReadonlyArray<number>;
  /** The graphics state the paint happened in. */
  readonly state: GraphicsState;
  readonly context: PaintContext;
  /** The open marked-content sequences, outermost first. */
  readonly markedContent: ReadonlyArray<MarkedContent>;
  /** The event's position among every event of the interpretation. */
  readonly sequence: number;
  /** Whether optional content hides the paint (ISO 32000-1:2008, 8.11.3.1): it "shall not be drawn", though the state it changes is changed; always false when optional content is ignored. */
  readonly hidden: boolean;
  /** Whether only optional content that renderers read differently hides the paint, so that some of them draw it: a membership dictionary they read otherwise (see `Membership.contested`), or an annotation's OC entry, which Ghostscript 10.05.1 ignores when printing. */
  readonly contested: boolean;
  /** Under `optionalContentRecording: 'record'`, the OC entries, as written, of the annotation, the forms and the image drawing the paint, outermost first, each of which 8.11.3.3 applies to everything it draws; the OC values of the open marked-content sequences are on `markedContent`. Absent when nothing is recorded. */
  readonly optionalContentValues?: ReadonlyArray<PdfDirectObject>;
  /** Under `overprint: 'read'`, for each of the operation's own spaces that a shading pattern paints in, the overprint flag and mode its ExtGState puts into effect while the pattern is painted (ISO 32000-1:2008, 8.7.4.1, Table 76), where it sets OP, op or OPM; absent when no such pattern sets one. `paintOverprint` and `paintOverprintMode` read it. */
  readonly shadingOverprint?: ReadonlyArray<{ readonly overprint: boolean; readonly mode: 0 | 1 } | undefined>;
}

/** A colour space selected as the current fill or stroke space: CS, cs, or one of the operators that also set a device space (8.6.8, Table 74). Where the context's `colour` is not `used` the selection is ignored and the state keeps its colour, and a pattern that SCN or scn chooses there is reported as a selection of its own. */
export interface ColorSelectEvent {
  readonly target: 'fill' | 'stroke';
  readonly use: ColorSpaceUse;
  readonly context: PaintContext;
  readonly sequence: number;
  /** Whether the selection is in content a reader may skip whole: a form, image or annotation that its own OC entry hides, which 8.11.3.1 says "may be skipped entirely", or a tiling cell or Type 3 glyph procedure that a hidden paint or text would draw. A selection merely inside hidden marked content is not skippable, since 8.11.3.1 has it "still be applied". */
  readonly skippable: boolean;
}

/**
 * The glyphs one string shows, with the text matrix in force when each is painted, packed so that a string of n glyphs holds the font's array of its glyphs, 6 × n numbers and n bytes, rather than an object and a matrix for each glyph.
 * Glyph i's text matrix is `textMatrices[6i]` to `textMatrices[6i + 5]`, [a b c d e f] as ISO 32000-1:2008, 8.3.4 writes it.
 */
export interface ShownGlyphs {
  readonly glyphs: ReadonlyArray<FontGlyph>;
  readonly textMatrices: Float64Array;
  /** For each glyph, 0 after a glyph whose displacement is unknown or a string that could not be split, until a text-positioning operator sets the position again, and 1 otherwise. */
  readonly positionKnown: Uint8Array;
}

const NO_SHOWN_GLYPHS: ShownGlyphs = { glyphs: [], textMatrices: new Float64Array(0), positionKnown: new Uint8Array(0) };

/** One string shown by Tj, ', " or one string of a TJ array, with the glyphs it split into and the state they were shown in. Text shown inside a Type 3 glyph procedure is painting of the glyph, reported by paint events only. */
export interface TextShowEvent {
  readonly font: FontModel;
  readonly string: Uint8Array;
  /** The sum of the TJ numbers between the previous string and this one, in thousandths of text space; undefined when there are none. */
  readonly adjustment: number | undefined;
  /** The text matrix where the string begins, after the TJ numbers before it, and whether that position is known; the first glyph has the same, and a string that could not be split has no glyphs to carry it. */
  readonly textMatrix: Matrix;
  readonly positionKnown: boolean;
  readonly shown: ShownGlyphs;
  /** Why the string could not be split into glyphs, when it could not. */
  readonly unsplit: Exclude<FontString, { readonly kind: 'glyphs' }> | undefined;
  readonly state: GraphicsState;
  readonly context: PaintContext;
  /** The open marked-content sequences, outermost first. */
  readonly markedContent: ReadonlyArray<MarkedContent>;
  readonly sequence: number;
  /** Whether optional content hides the text (ISO 32000-1:2008, 8.11.3.1); the text position moves either way. */
  readonly hidden: boolean;
  /** Whether the text is in the cell of a tiling pattern that a paint under a current transformation matrix that is not finite replicates (ISO 32000-1:2008, 8.7.3.1), so that the text's own finite matrices give it no position on the page. */
  readonly unplaced: boolean;
}

/**
 * An opaque fill of a rectangle with sides parallel to the page axes, alone or among up to MAX_RECTANGLES that do not overlap in one path, not wholly clipped away: alpha 1, blend mode Normal, no soft mask, a colour space that is not a Pattern or a None separation.
 * Whatever the page showed there before, where the clip lets the fill paint, is hidden, except what `leavesSpots` says a fill leaves. Fills of other shapes, images and shadings that hide content are not reported, nor is an overprinting fill that can leave process colorants as they were (8.6.7; 11.7.4.5, Table 149): one in a Separation or DeviceN space, which leaves every colorant it does not name, and one in overprint mode 1 in a space of four components, unless every component is known to be above 0, since that mode leaves the colorant of a component of 0.
 */
export interface CoverEvent {
  /** [left bottom right top] in page space. */
  readonly rectangle: readonly [number, number, number, number];
  /** The clip the fill was painted under: only the part of the rectangle inside it covers anything. */
  readonly clip: Clip;
  /** Whether the fill overprints, so that it hides what is painted in process colorants and leaves what spot colorants paint below it. */
  readonly leavesSpots: boolean;
  readonly context: PaintContext;
  readonly sequence: number;
}

/** A glyph of page text in a Type 3 font whose procedure ran, with how many paint events the procedure made, how many of them optional content does not hide, and how many of those are seen at their alpha constant. */
export interface GlyphDrawnEvent {
  /** The `sequence` of the TextShowEvent that showed the glyph. */
  readonly text: number;
  /** The glyph's index in that event's `shown.glyphs`. */
  readonly glyph: number;
  readonly described: 'd0' | 'd1' | undefined;
  readonly paints: number;
  readonly visiblePaints: number;
  readonly seenPaints: number;
}

/**
 * The paints of a tiling pattern's cell or a Type 3 glyph procedure, after it runs: the `sequence` of the paint event that drew it, the index of that event's own space whose shape or colour the cell or procedure gives, and how many paint events it made and how many of them optional content does not hide.
 * A paint whose cell or procedure made paints, all hidden, leaves no mark: 8.7.3.3 paints an uncoloured cell's shape in the base colour and Table 113 a d1 glyph's shape in the colour of the text.
 */
export interface DrawnEvent {
  readonly paint: number;
  readonly space: number;
  readonly paints: number;
  readonly visiblePaints: number;
}

/**
 * An annotation the annotations mode chooses whose normal appearance is not drawn as it stands: it has no normal appearance stream that its AS entry selects, one that cannot be decoded, or no Rect to place one (ISO 32000-1:2008, 12.5.5), or it is a widget in a document whose interactive form sets NeedAppearances, "specifying whether to construct appearance streams and appearance dictionaries for all widget annotations in the document" (12.7.2, Table 218); the appearance a widget has is still drawn. A widget whose appearance stream cannot be decoded is reported as `no-normal-appearance` whether or not NeedAppearances is set.
 */
export interface MissingAppearanceEvent {
  /** The annotation's index in the page's Annots array. */
  readonly index: number;
  readonly printable: boolean;
  /** Whether the annotation's own OC entry hides it (8.11.3.3); always false when optional content is ignored. */
  readonly hidden: boolean;
  /** Whether renderers differ on hiding it, as they do for every annotation an OC entry hides; see `PaintEvent.contested`. */
  readonly contested: boolean;
  readonly reason: 'no-normal-appearance' | 'need-appearances';
  readonly sequence: number;
  /** Under `optionalContentRecording: 'record'`, the annotation's OC entry, as written, which 8.11.3.3 applies to it; absent when it has none and when nothing is recorded. */
  readonly optionalContentValue?: PdfDirectObject;
}

/** What a paint draws: a path filled or stroked by the fill rule, the glyphs of text in a font other than Type 3, whose glyph procedures report their own paints, an image XObject or image mask with its dictionary, an inline image with its parameters under their full key names (Table 93), or a shading. */
export type DrawShape =
  | { readonly kind: 'path'; readonly path: RawPath; readonly rule: FillRule }
  | { readonly kind: 'glyphs'; readonly glyphs: DrawGlyphs }
  | { readonly kind: 'image'; readonly image: PdfStream; readonly reference: PdfReference | undefined }
  | { readonly kind: 'inline-image'; readonly image: InlineImage<MemoryStreamBytes>; readonly parameters: PdfDictionaryEntries }
  | { readonly kind: 'shading'; readonly shading: PdfObject; readonly reference: PdfReference | undefined };

/**
 * What a renderer needs of content, in content order, each event numbered by `sequence` among draw events only.
 * A `paint` is a paint event with what it draws: the state gives the CTM that places an image or a shading, the colours, line parameters, own alpha constants, blend mode, soft mask and clip, and `event.hidden` whether optional content hides it. A tiling pattern's cell is drawn after the paint whose colour it is, between `begin-tiling` and `end-tiling`.
 * A `clip` reports each clipping path added to the state's `drawClip`; the state restores it with Q and at the end of a form, glyph procedure or cell, as it does the rest.
 * `begin-group` and `end-group` enclose a transparency group XObject drawn by Do or as an annotation's appearance, composited with its own alpha, blend mode and soft mask (ISO 32000-1:2008, 11.6.6); inside it the paints' own alpha constants start at 1, and `paintAlpha` folds the group's alpha into them, which a renderer that composites the group as a unit must not apply again. `begin-soft-mask` and `end-soft-mask` enclose the drawing of a soft mask's group where gs sets it (11.6.5.2).
 * `drop-soft-mask` follows each `begin-soft-mask`, `begin` being its sequence, as soon as neither the current graphics state nor any saved one can hold the mask again: at the gs that replaces it, before that gs's own `begin-soft-mask`; at the Q that restores a state without it; and at the end of the content stream that set it, before that stream's own end event where it has one. The masks still set when a stream ends are dropped innermost first: the current state's, then those of the states q saved, the last saved first. An interpretation that a limit or a handler's stop ends gives no drop for the masks still held.
 */
export type DrawEvent =
  | { readonly kind: 'paint'; readonly event: PaintEvent; readonly shape: DrawShape; readonly sequence: number }
  | {
      readonly kind: 'clip';
      readonly clip: DrawClip;
      readonly context: PaintContext;
      /** The open marked-content sequences, outermost first, as a paint event there would carry them. */
      readonly markedContent: ReadonlyArray<MarkedContent>;
      /** The current transformation matrix where the clip is made, inside a form, cell or group for the clip of its BBox. */
      readonly ctm: Matrix;
      /** Whether optional content hides the content the clip is made in, as a paint event there would say; the clip applies either way (ISO 32000-1:2008, 8.11.3.1), and a renderer reads neither this nor `markedContent`. */
      readonly hidden: boolean;
      /** Under `optionalContentRecording: 'record'`, the OC entries a paint event there would carry (`PaintEvent.optionalContentValues`); absent when nothing is recorded. */
      readonly optionalContentValues?: ReadonlyArray<PdfDirectObject>;
      readonly sequence: number;
    }
  | {
      readonly kind: 'begin-group';
      readonly form: PdfStream;
      readonly reference: PdfReference | undefined;
      /** The group's I and K (Table 147). */
      readonly isolated: boolean;
      readonly knockout: boolean;
      /** The nonstroking alpha constant, blend mode and soft mask the group is composited with (11.6.4.4), not folded into any enclosing group's. */
      readonly alpha: number;
      readonly blendMode: string;
      readonly softMask: SoftMask | undefined;
      /** The state the group's content starts in, with the form's matrix and BBox clip. */
      readonly state: GraphicsState;
      /** The clip in force where the group is drawn, which its BBox clip intersects. */
      readonly clip: DrawClip | undefined;
      readonly hidden: boolean;
      readonly sequence: number;
    }
  | {
      readonly kind: 'begin-soft-mask';
      readonly mask: SoftMask;
      readonly form: PdfStream;
      /** The state the mask group's content starts in, with the group's matrix and its BBox clip (8.10.2, Table 95, BBox: the boundaries "shall be used to clip the form XObject", which a transparency group is, 11.6.6), which has no parent: the group is drawn in a context of its own (11.6.5.2). */
      readonly state: GraphicsState;
      /** The clip in force where gs set the mask, which bounds every paint and group the mask can apply to. */
      readonly clip: DrawClip | undefined;
      readonly sequence: number;
    }
  | {
      readonly kind: 'begin-tiling';
      readonly pattern: PdfStream;
      readonly reference: PdfReference | undefined;
      /** The `sequence` of the draw event of the paint the cell is drawn for; undefined when that paint has no draw event, as for a Type 3 glyph's paint or a path paint with no path. */
      readonly paint: number | undefined;
      /** The index of the paint's own colour space whose pattern the cell is, 0 for a fill and the index of the stroke space for a stroke. */
      readonly space: number;
      /** The alpha constant of the paint's fill or stroke, not folded into any enclosing group's, which the cell's result is composited with (11.6.7). */
      readonly alpha: number;
      readonly coloured: boolean;
      /** The state the cell's content starts in, with the pattern matrix. */
      readonly state: GraphicsState;
      readonly hidden: boolean;
      readonly sequence: number;
    }
  | { readonly kind: 'end-group' | 'end-soft-mask' | 'end-tiling'; readonly begin: number; readonly sequence: number }
  | { readonly kind: 'drop-soft-mask'; readonly begin: number; readonly sequence: number };

/** What an event handler returns: `stop` ends the interpretation at the event, which `InterpretResult.stopped` then says; anything else goes on. */
export type InterpretControl = 'stop' | undefined;

export interface InterpretHandlers {
  /**
   * Called with each paint, and for a text paint with the font it shows, as the interpreter read it for the paint, which the state's selection no longer gives once the reserve released its model; undefined for a paint of any other kind.
   * The font is passed beside the event rather than in it, so that a handler that keeps an event, such as one waiting for a Type 3 glyph's procedure to run, keeps no model while the procedure runs.
   * With a draw handler, `shape` is the shape of the `paint` draw event made right after this call with the same event, the same object, so that a handler can read a paint and its shape together; undefined for a paint that has no draw event, and without a draw handler.
   */
  readonly paint?: (event: PaintEvent, font: FontModel | undefined, shape: DrawShape | undefined) => InterpretControl;
  /** Called after the procedure of each glyph of page text in a Type 3 font runs. */
  readonly glyph?: (event: GlyphDrawnEvent) => InterpretControl;
  /** Called after each tiling pattern cell and Type 3 glyph procedure runs. */
  readonly drawn?: (event: DrawnEvent) => InterpretControl;
  readonly cover?: (event: CoverEvent) => InterpretControl;
  readonly text?: (event: TextShowEvent) => InterpretControl;
  readonly select?: (event: ColorSelectEvent) => InterpretControl;
  /** Called for each annotation whose normal appearance is missing or constructed by a reader, before any appearance it has is drawn. */
  readonly missingAppearance?: (event: MissingAppearanceEvent) => InterpretControl;
  /**
   * Called for content the specification does not define that this reads one way and renderers draw another, as Ghostscript 10.05.1, MuPDF 1.25.1 and Poppler 25.03 do: operands past those an operator takes (7.8.2), a number operand of 2^31 or more in magnitude, past the 32-bit integers of Annex C, Table C.1, a render mode that is not an integer from 0 to 7 (Table 105: it "shall be an integer"; Table 106), an annotation flag word that is not an integer (12.5.3), an EMC that ends a sequence the stream drawing it opened while optional content hides one (14.6), an XObject that is neither a form nor an image (8.8; a PostScript XObject among them), an image mask whose BitsPerComponent is not 1 (8.9.5, Table 89), a Q with no saved state outside a form or an annotation appearance (8.4.4), a BM entry naming no blend mode while another than Normal is current (11.3.5), and a ColorSpace resource, of the content or a stream drawing it, named like a colour space family that cs or CS selects (Table 74), a graphics state parameter dictionary with an entry of a type or value Table 58 does not allow, which Ghostscript drops whole, a dictionary that repeats a key (7.3.7), operands to SC, sc, SCN or scn that Table 74 does not allow in the current space, a colour operator in a d1 glyph procedure (8.6.8), a comment ending one of a page's content streams (7.8.2), an inline image that writes a key twice (Table 93), an image mask with a ColorSpace or an indirect ImageMask (Table 89), a tiling pattern whose PaintType is not an integer (Table 75), a stream where a dictionary is required, which MuPDF reads and Ghostscript or Poppler ignore, and a resource that a form or Type 3 font without Resources names, where 7.8.3 reads the page's and renderers those of the stream drawing it, or a tiling pattern without them names, which renderers do not find.
   */
  readonly ambiguous?: (detail: string) => InterpretControl;
  /** Asked, when forms run once for each state, before a draw of a form whose first run made paint events is skipped, with the number of sources of the shallowest of them: true when a paint event with that many sources would end something the handler waits for, and the draw is then run, so that what the handler does at that event happens where running the form makes it happen. It must not call out of the interpretation. */
  readonly endsWait?: (shallowest: number) => boolean;
  /** Given to the reader of every content stream as `LexContext.irregularToken`, with offsets in the token's stream. */
  readonly irregularToken?: (offset: number, kind: IrregularToken) => void;
  /** Called with the font cache key of each font that a Tf operator or a graphics state parameter dictionary's Font entry selects, before the font is read. */
  readonly fontKey?: (key: string) => InterpretControl;
  /** Called with what a renderer draws; without it nothing it alone needs is read, kept or charged. */
  readonly draw?: (event: DrawEvent) => InterpretControl;
  /** Receives every warning in report order with its full detail, so the interpretation keeps no warning list and determines `complete` the same way. */
  readonly warning?: (warning: InspectWarning) => void;
  /** Called under `optionalContentRecording: 'record'` with each optional content value the content reaches where it reaches it, whether or not anything is painted under it: the value of each BDC with the tag OC and a named property list, and the OC entry of each form and image drawn and of each annotation whose appearance is drawn (ISO 32000-1:2008, 8.11.3.2 and 8.11.3.3). */
  readonly optionalContentNamed?: (event: OptionalContentNamedEvent) => void;
}

/** An optional content value the content reaches; see InterpretHandlers `optionalContentNamed`. */
export interface OptionalContentNamedEvent {
  /** The entry as written, a reference to the group or membership dictionary where it is indirect. */
  readonly value: PdfDirectObject;
}

export interface InterpretOptions extends InterpretHandlers {
  /** The document's font cache, shared between pages so that each font is read once; a new one is made when absent. */
  readonly fonts?: FontCache;
  /** Inherited page attributes shared between pages. */
  readonly inheritance?: InheritedCache;
  /** Which annotations' normal appearances are drawn after the page content: those that print (Table 165), none (the default), all, or, only with a draw handler, those displayed on a screen: neither Hidden nor NoView (ISO 32000-1:2008, 12.5.3). */
  readonly annotations?: 'printable' | 'none' | 'all' | 'view';
  /** The points one path keeps for a draw handler, MAX_PATH_POINTS by default; past it ResourceLimitError `path-points` is thrown. */
  readonly maxPathPoints?: number;
  /** The glyphs text in render modes 4 to 7 adds to clips for a draw handler over a page, counting text in Type 3 glyph procedures, forms and patterns each time it is drawn, MAX_CLIP_GLYPHS by default; past it ResourceLimitError `clip-glyphs` is thrown. */
  readonly maxClipGlyphs?: number;
  /** Whether a draw handler is given a clip node with no glyphs for a text object whose every string in render modes 4 to 7 could not be read, kept, counted and charged as any clipping path; `omit`, the default, leaves the clip as it is there, as for a text object that shows no glyph (ISO 32000-1:2008, 9.3.6). */
  readonly lostTextClips?: 'keep' | 'omit';
  /** The clipping paths a draw handler is given that the page keeps at once, every path and text clip and every form's and tiling cell's BBox, counting those of every stream drawing the current one, MAX_CLIP_PATHS by default; past it ResourceLimitError `clip-paths` is thrown. A clipping path is kept until Q or the end of its stream. */
  readonly maxClipPaths?: number;
  /**
   * The bytes the paths of the clipping paths counted by `maxClipPaths` hold at once: each path's verbs, one byte a verb, a move included, and points, 16 bytes each, as its RawPath keeps them from the node's clip event until Q or the end of its stream drops the node, and CLIP_GLYPH_HEAP_BYTES for each glyph of a text clip, and the DrawFont `counted` bytes of each font of its glyphs, which count everything the DrawFont keeps of the font, once for each text object, from the show operator that adds them, in the text object of the current stream or of a stream drawing it, until its node is dropped or its text object or stream ends without making one; none for a node's own record. Past it ResourceLimitError `clip-paths` is thrown, before the node or the glyphs are kept or charged. Absent, the paths' bytes are not bounded apart from the nodes' count and `maxPathPoints`, and the glyphs apart from `maxClipGlyphs`.
   */
  readonly maxClipPathBytes?: number;
  /** The most lines, curves and closing lines a draw handler can draw of one clipping path: a clipping path of more is given to it with every verb and no points, which holds and is counted against `maxClipPathBytes` as its verbs only. Absent, every clipping path keeps its points. */
  readonly maxDrawnClipSegments?: number;
  /** The most lines, curves and closing lines a draw handler can draw of one painted path: a path of more is given to it in its paint event with every verb and no points, so that only its verbs are copied from the path as content built it. Absent, every painted path keeps its points. */
  readonly maxDrawnPathSegments?: number;
  /** The operations a page may execute, counting a form's operations each time it is drawn; past it ResourceLimitError is thrown. */
  readonly maxOperations?: number;
  /**
   * The decoded content bytes a page may lex: its content streams once, and each form, tiling pattern cell, Type 3 glyph procedure, soft-mask group and annotation appearance each time it is executed; past it ResourceLimitError is thrown.
   * The operation count does not see bytes that produce no operations, such as comments, so a large form drawn many times would otherwise cost unbounded time.
   */
  readonly maxContentBytes?: number;
  /**
   * The decoded bytes of form, soft-mask group and annotation appearance content the page keeps at once for later draws of the same stream, from its second decode until the call ends or an edit of the document's objects drops it. Content that would take the kept bytes past the bound is decoded and charged again at each draw, including parsing the objects its Filter and DecodeParms name when the document's cache has dropped them. Absent, kept content is bounded by `maxContentBytes` alone.
   */
  readonly maxKeptContentBytes?: number;
  /** The number of streams tracked for keeping from their first decode until the page ends or an edit drops the records. A stream first decoded past the count is decoded and charged again at each draw. Defaults to `maxKeptContentBytes / 512`, rounded down, or the draws the operations allow when no byte bound is set. */
  readonly maxKeptContentRecords?: number;
  /**
   * The graphics state parameter dictionaries the page keeps as gs read them, for later gs operators that select the same resource, from that read until the call ends or an edit of the document's objects drops them, the one selected least recently dropped past the count and read again at its next selection. Default KEPT_GRAPHICS_STATES; 0 keeps none.
   */
  readonly maxKeptGraphicsStates?: number;
  /** The glyphs the page may show, counting the text of a form, tiling pattern cell, Type 3 glyph procedure, soft-mask group or annotation appearance each time it runs, although text-show events do not deliver the text of a glyph procedure; past it ResourceLimitError `max-glyphs` is thrown. Default 1,000,000. */
  readonly maxGlyphs?: number;
  /** The reader that decides which optional content is hidden, shared between the pages of one inspection; `ignore`, the default, hides nothing, as a reader without optional content support draws everything (ISO 32000-1:2008, 8.11.3.1, NOTE 5). */
  readonly optionalContent?: OptionalContent | 'ignore';
  /**
   * `record` keeps which optional content each paint is under, whatever `optionalContent` says: the value the named property list of each BDC with the tag OC selects, on its `MarkedContent` with its `optionalContentDepth`, the OC entries of the annotation, forms and image drawing each paint, on the paint event's `optionalContentValues`, and the OC entry of an annotation whose appearance is missing, on its MissingAppearanceEvent, which OptionalContent `groupsOf` turns into groups; and it calls `optionalContentNamed` with each of those values where the content reaches it. It reads nothing more than the entries it keeps, and charges nothing. `off`, the default, keeps none of them and calls no `optionalContentNamed`. A draw `once-per-state` skips makes no events, so nothing is recorded for it, and `optionalContentNamed` is refused with `once-per-state`.
   */
  readonly optionalContentRecording?: 'off' | 'record';
  /** `read` reads the overprint parameters OP, op and OPM of each graphics state parameter dictionary gs selects into the graphics state (ISO 32000-1:2008, 8.4.5, Table 58), and those of a shading pattern's ExtGState into the paint event's `shadingOverprint` (8.7.4.1, Table 76). `ignore`, the default, reads none of them and leaves the state's overprint parameters at their initial values, unless a cover handler is given, which needs them. */
  readonly overprint?: 'ignore' | 'read';
  /**
   * `every-draw`, the default, runs a form XObject each time Do draws it. `once-per-state` runs it once for each distinct state that can change what it paints, as `FormMemo` keys a draw, and skips a later draw in an equal state: the skipped draw makes no events and counts nothing past its own Do operation: no decode, no content bytes, operations or glyphs of the form. A draw whose first run made a paint event that `endsWait` says would end a wait is run instead.
   * A form without a reference, one an edit set or added, one whose run read another stream an edit set or added, one whose run made a Type 3 glyph's text paint in a colour, which a consumer pairs with the events after it, one drawn under a current transformation matrix that is not finite or in a tiling cell that a paint under one draws, and one whose run made a paint event under such a matrix are run each time, and a run in which the paint handler or a font load fails with an error read as unreadable content is not kept. Refused together with a `select`, `text`, `cover`, `fontKey`, `glyph` or `optionalContentNamed` handler, whose events depend on more than the key holds.
   */
  readonly forms?: 'every-draw' | 'once-per-state';
  /**
   * `bounded`, the default, shares resource chains until MAX_KEPT_RESOURCE_CHAINS have been built, then empties the memo before building the next chain.
   * `all` preserves chain identity while the parent chain and Resources remain reachable, so `forms: 'once-per-state'` can use it to skip a draw.
   * In `all` mode, every chain built past the first MAX_KEPT_RESOURCE_CHAINS is charged before it is built, whether earlier chains remain reachable or have been collected.
   */
  readonly resourceChains?: 'bounded' | 'all';
  /**
   * Takes the bytes of what the interpretation holds of its operands, its copies of ExtGState dash arrays and the glyphs fonts make for one string alone, before it holds them, and gives them back when it drops them: operandHeldBytes for each operand from the time it is read until its operator has run, so that the operands before a Do stay counted while its form runs; SHOWN_SLOT_HELD_BYTES for each byte of a shown string before its font splits it, and SHOWN_GLYPH_HELD_BYTES for each glyph and SHOWN_ARRAYS_HELD_BYTES more before the arrays that keep its glyphs' text matrices are made, until the string and its glyph procedures are done; dashCopyHeldBytes for each array of the `D` entry of a graphics state parameter dictionary that gs copies (ISO 32000-1:2008, 8.4.5, Table 58), until the interpretation ends; and what FontModel `glyphs` takes for the glyphs a shown string makes outside its font's store (9.4.3), until the string and the glyph procedures of a Type 3 font (9.6.5) are done, or, when the string adds them to a text clip (9.3.6), until the interpretation ends. Absent, nothing is counted.
   * The font cache made when `fonts` is absent takes through it too, as FontCache `releaseHeld` describes, and gives back when the interpretation ends; a cache passed as `fonts` takes through the HeldCount it was made with.
   */
  readonly held?: HeldCount | undefined;
  /**
   * The counts of what the interpretation keeps across operators, each taking what its holder counts and giving back what the holder drops once dropped and the rest when the interpretation ends. Absent, nothing is counted.
   * `clips` takes what `maxClipPathBytes` counts of the clipping paths kept, their paths, text clip glyphs and the fonts of those glyphs, before a node or a glyph is kept, and gives back what a Q or the end of a stream drops, while the records of the clipping paths kept, which only `maxClipPaths` bounds, are not taken; `content` takes the decoded content kept for later draws, and KEPT_CONTENT_RECORD_BYTES for each stream tracked for keeping, before the content is kept or the stream tracked; `fonts` takes what the selections' reserve of dropped fonts counts (MAX_HELD_FONT_BYTES), once a model enters it and the oldest past the bound are let go; `forms`, with `forms: 'once-per-state'`, takes what the memo of form draws keeps, as FormMemo counts it with a HeldCount.
   * `clipCopies`, for a draw handler that keeps a copy of each clipping path from its clip event until the interpreter drops the node, makes `clips` also take `node` bytes for each node and `point` bytes for each of its points, counting each glyph of a text clip as CLIP_COPY_GLYPH_POINTS points and a path given with no points as none, with the node and back when a Q or the end of a stream drops it; `maxClipPathBytes` does not count them. Absent, both are 0.
   */
  readonly kept?:
    | {
        readonly clips: HeldCount;
        readonly content: HeldCount;
        readonly fonts: HeldCount;
        readonly forms?: HeldCount;
        readonly clipCopies?: { readonly node: number; readonly point: number };
      }
    | undefined;
}

// 'view' is left out: inspection entries pass their own mode through, and it is accepted only with a draw handler.
const ANNOTATION_MODES: ReadonlyArray<NonNullable<InterpretOptions['annotations']>> = ['printable', 'none', 'all'];

const FORM_MODES: ReadonlyArray<NonNullable<InterpretOptions['forms']>> = ['every-draw', 'once-per-state'];

/** The limits of the content interpreter, each a non-negative safe integer. */
export type InterpreterLimits = Required<Pick<InterpretOptions, 'maxContentBytes' | 'maxOperations'>>;

const refusedLimit = (caller: string, name: string, value: unknown): InvalidArgumentError =>
  new InvalidArgumentError(`${caller}: ${name} ${shownValue(value)} is not a non-negative safe integer`);

// A limit of interpretPage that bounds nothing when absent.
const optionalLimit = (name: string, value: unknown): number | undefined => {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw refusedLimit('interpretPage', name, value);
  }
  return value;
};

/**
 * The limits of the content interpreter, with defaults applied: `maxOperations` and `maxContentBytes` from `options`, or MAX_OPERATIONS and MAX_CONTENT_BYTES.
 * A limit that is not a non-negative safe integer, as a caller without type checking can pass, throws InvalidArgumentError naming `caller`, rather than being compared: no count is ever past NaN.
 */
export const interpreterLimits = (caller: string, options: Pick<InterpretOptions, 'maxContentBytes' | 'maxOperations'>): InterpreterLimits => {
  const maxOperations: unknown = options.maxOperations ?? MAX_OPERATIONS;
  const maxContentBytes: unknown = options.maxContentBytes ?? MAX_CONTENT_BYTES;
  if (typeof maxOperations !== 'number' || !Number.isSafeInteger(maxOperations) || maxOperations < 0) {
    throw refusedLimit(caller, 'maxOperations', maxOperations);
  }
  if (typeof maxContentBytes !== 'number' || !Number.isSafeInteger(maxContentBytes) || maxContentBytes < 0) {
    throw refusedLimit(caller, 'maxContentBytes', maxContentBytes);
  }
  return { maxOperations, maxContentBytes };
};

export interface InterpretResult {
  /** False when some content could not be read or interpreted: undecodable streams, bad operands, missing resources. */
  readonly complete: boolean;
  readonly warnings: ReadonlyArray<InspectWarning>;
  /** The count of warnings omitted from this list, when any. */
  readonly droppedWarnings?: number;
  /** The operations executed, counting the one whose event a handler stopped at. */
  readonly operations: number;
  /** Whether a handler stopped the interpretation: the rest of the content and the annotations were not interpreted, and nothing was reported of what the stop left open. */
  readonly stopped: boolean;
  /** Present only when forms run once for each state: the draws skipped, and the draws run in a state the memo could not store because it had reached its bound of entries or of characters. */
  readonly formReuse?: { readonly skipped: number; readonly pastBounds: number };
}

// Thrown when a handler stops the interpretation, through every stream being interpreted, to interpretPage; private, so no caller can throw or catch it.
class Stopped extends Error {
  constructor() {
    super('interpretation stopped');
    this.name = 'Stopped';
  }
}

const STOPPED = new Stopped();

const stopAt = (control: InterpretControl): void => {
  if (control === 'stop') {
    throw STOPPED;
  }
};

const INITIAL_COLOR: ColorSpaceUse = { space: pdfName('DeviceGray'), resourceName: undefined, components: [0], pattern: undefined };

// ISO 32000-1:2008, 8.4.1, Table 52 and 9.3.1, Table 104: the initial values of the parameters kept.
const INITIAL_STATE: GraphicsState = {
  ctm: IDENTITY,
  clip: Clip.NONE,
  fill: INITIAL_COLOR,
  stroke: INITIAL_COLOR,
  font: undefined,
  fontSize: 0,
  characterSpacing: 0,
  wordSpacing: 0,
  horizontalScaling: 1,
  leading: 0,
  renderMode: 0,
  rise: 0,
  fillAlpha: 1,
  strokeAlpha: 1,
  blendMode: 'Normal',
  softMask: undefined,
  // Table 52: overprint off, overprint mode 0.
  strokeOverprint: false,
  fillOverprint: false,
  overprintMode: 0,
  transfer: undefined,
  // Table 52: line width 1.0, cap and join 0, miter limit 10.0, a solid line.
  line: { width: 1, cap: 0, join: 0, miterLimit: 10, dash: [], dashPhase: 0 },
  drawClip: undefined,
  group: { alpha: 1, blendMode: 'Normal', softMasked: false, transfer: undefined },
};

// 11.3.5, Tables 136 and 137: the standard blend modes.
const BLEND_MODES = new Set([
  'Normal',
  'Compatible',
  'Multiply',
  'Screen',
  'Overlay',
  'Darken',
  'Lighten',
  'ColorDodge',
  'ColorBurn',
  'HardLight',
  'SoftLight',
  'Difference',
  'Exclusion',
  'Hue',
  'Saturation',
  'Color',
  'Luminosity',
]);

// 8.6.5.1 and 8.6.6.1: these family names select a colour space directly; any other name is a ColorSpace resource.
const FAMILIES = new Set(['DeviceGray', 'DeviceRGB', 'DeviceCMYK', 'Pattern']);

// 8.6.8, Table 74: the initial colour CS and cs set in the families whose initial colour depends on nothing but the family. "In a Pattern colour space, the initial colour shall be a pattern object that causes nothing to be painted", which has no components.
const INITIAL_COMPONENTS: ReadonlyMap<string, ReadonlyArray<number>> = new Map([
  ['DeviceGray', [0]],
  ['CalGray', [0]],
  ['DeviceRGB', [0, 0, 0]],
  ['CalRGB', [0, 0, 0]],
  ['DeviceCMYK', [0, 0, 0, 1]],
  ['Indexed', [0]],
  ['Separation', [1]],
]);

// 8.6.5.4, Table 65: a Lab space's Range defaults to [-100 100 -100 100]; 8.6.5.5, Table 66: an ICCBased space's to [0.0 1.0] for each of its N components.
const LAB_RANGE = [-100, 100, -100, 100];
const ICC_COMPONENTS = new Set([1, 3, 4]);

const clampedZero = (minimum: number, maximum: number): number => Math.min(Math.max(0, minimum), maximum);

// 8.9.7, Table 94: the abbreviations of inline image colour spaces, which "always identify the corresponding colour spaces directly".
const INLINE_FAMILIES = new Map([
  ['G', 'DeviceGray'],
  ['RGB', 'DeviceRGB'],
  ['CMYK', 'DeviceCMYK'],
  ['I', 'Indexed'],
  ['DeviceGray', 'DeviceGray'],
  ['DeviceRGB', 'DeviceRGB'],
  ['DeviceCMYK', 'DeviceCMYK'],
  ['Indexed', 'Indexed'],
]);

/** ISO 32000-1:2008, 9.3.6, Table 106: render modes 0, 2, 4 and 6 fill glyphs. */
export const FILLING_MODES: ReadonlySet<number> = new Set([0, 2, 4, 6]);
// Table 106: render modes 4 to 7 add the glyphs to the path for clipping.
const CLIPPING_MODES: ReadonlySet<number> = new Set([4, 5, 6, 7]);

/** Table 106: render modes 1, 2, 5 and 6 stroke glyphs; 3 and 7 paint nothing. */
export const STROKING_MODES: ReadonlySet<number> = new Set([1, 2, 5, 6]);

/**
 * The alpha a paint event's space at an index is painted at: the stroke alpha for a stroke, the second space of a fill-stroke and the stroke space of text, the fill alpha otherwise, times the alpha of the enclosing transparency groups (ISO 32000-1:2008, 11.6.4.4).
 * Text fills before it strokes, and text in a Type 3 font is painted in its fill space only.
 */
export const paintAlpha = ({ kind, state }: Pick<PaintEvent, 'kind' | 'state'>, index: number): number => alphaOf(kind, state, index);

/** The alpha constant of a paint event's space at an index, chosen as `paintAlpha` chooses it, before the alpha of the enclosing transparency groups is applied: what a renderer compositing each group as a unit paints the space at inside the group (ISO 32000-1:2008, 11.6.4.4). */
export const ownPaintAlpha = ({ kind, state }: Pick<PaintEvent, 'kind' | 'state'>, index: number): number => ownAlpha(kind, state, index);

/** Whether a paint event's space at an index overprints (ISO 32000-1:2008, 8.6.7): OP for the space `paintAlpha` paints at the stroke alpha, op for any other, or the flag a shading pattern painting the space sets (8.7.4.1, Table 76). */
export const paintOverprint = ({ kind, state, shadingOverprint }: Pick<PaintEvent, 'kind' | 'state' | 'shadingOverprint'>, index: number): boolean =>
  shadingOverprint?.[index]?.overprint ?? (strokes(kind, state, index) ? state.strokeOverprint : state.fillOverprint);

/** The overprint mode in force for a paint event's space at an index (ISO 32000-1:2008, 8.6.7): OPM, or the one a shading pattern painting the space sets (8.7.4.1, Table 76). */
export const paintOverprintMode = ({ state, shadingOverprint }: Pick<PaintEvent, 'state' | 'shadingOverprint'>, index: number): 0 | 1 =>
  shadingOverprint?.[index]?.mode ?? state.overprintMode;

// Whether the space at an index is painted with the stroking parameters.
const strokes = (kind: PaintKind, state: GraphicsState, index: number): boolean => {
  if (kind === 'fill-stroke') {
    return index === 1;
  }
  if (kind === 'text') {
    return state.font?.selection.isType3 !== true && (index > 0 || !FILLING_MODES.has(state.renderMode));
  }
  return kind === 'stroke';
};

// The alpha constant of the space at an index, before the enclosing groups' alpha is applied.
const ownAlpha = (kind: PaintKind, state: GraphicsState, index: number): number => (strokes(kind, state, index) ? state.strokeAlpha : state.fillAlpha);

const alphaOf = (kind: PaintKind, state: GraphicsState, index: number): number => ownAlpha(kind, state, index) * state.group.alpha;

// Whether every entry of a matrix is finite: products of finite `cm` operands can overflow (ISO 32000-1:2008, 8.3.4).
const finiteMatrix = (matrix: ReadonlyArray<number>): boolean => matrix.every(value => Number.isFinite(value));

const CONSTRUCTION = new Set(['m', 'l', 'c', 'v', 'y', 'h', 're']);

// Table 60: s, b and b* close the path before painting it, and f*, B* and b* fill by the even-odd rule.
const CLOSING_PAINTS: ReadonlySet<string> = new Set(['s', 'b', 'b*']);
const EVEN_ODD_PAINTS: ReadonlySet<string> = new Set(['f*', 'B*', 'b*']);

// The line parameters the operators of 8.4.3 and a graphics state parameter dictionary (Table 58) both set, each undefined where the value is not one the parameter takes, which leaves the parameter as it is.
// Table 54 and Table 55: a line cap or join style, 0 to 2.
const lineStyle = (value: PdfObject | undefined): number | undefined =>
  value?.kind === 'integer' && value.value >= 0 && value.value <= 2 ? value.value : undefined;

// 8.4.3.2: a line width, not negative.
const lineWidth = (value: PdfObject | undefined): number | undefined => {
  const width = numberOf(value);
  return width !== undefined && width >= 0 ? width : undefined;
};

// 8.4.3.5: a miter limit, positive.
const miterLimit = (value: PdfObject | undefined): number | undefined => {
  const limit = numberOf(value);
  return limit !== undefined && limit > 0 ? limit : undefined;
};

// 8.4.3.6: whether the items of a dash array, read by `read`, are numbers not negative and not all 0; an empty array gives a solid line. Every item is read, even past one that is not allowed, so that each that cannot be read is reported.
const allowedDash = (items: ReadonlyArray<PdfDirectObject>, read: (value: PdfDirectObject) => PdfObject | undefined): boolean => {
  let valid = true;
  let nonzero = items.length === 0;
  for (const item of items) {
    const length = numberOf(read(item));
    valid &&= length !== undefined && length >= 0;
    nonzero ||= length !== 0;
  }
  return valid && nonzero;
};

// 11.3.5: the blend mode a name gives, undefined for anything else.
const blendModeOf = (value: PdfObject | undefined): string | undefined => {
  const name = value?.kind === 'name' ? latin1(value.bytes) : undefined;
  return name !== undefined && BLEND_MODES.has(name) ? name : undefined;
};

// 8.4.3: the operators that set the line parameters.
const LINE_OPERATORS: ReadonlySet<string> = new Set(['w', 'J', 'j', 'M', 'd']);

type Unsequenced<T> = T extends unknown ? Omit<T, 'sequence'> : never;
type BeginEvent = Unsequenced<Extract<DrawEvent, { readonly kind: 'begin-group' | 'begin-soft-mask' | 'begin-tiling' }>>;

const PATH_PAINTS = new Map<string, 'fill' | 'stroke' | 'fill-stroke'>([
  ['S', 'stroke'],
  ['s', 'stroke'],
  ['f', 'fill'],
  ['F', 'fill'],
  ['f*', 'fill'],
  ['B', 'fill-stroke'],
  ['B*', 'fill-stroke'],
  ['b', 'fill-stroke'],
  ['b*', 'fill-stroke'],
]);

// Table 52: blend mode, soft mask and alpha constants reset "at the beginning of execution of a transparency group XObject"; the group is composited with the blend mode and soft mask in force where it is drawn, and 11.6.4.4 says "The nonstroking alpha constant shall also be applied when painting a transparency group’s results onto its backdrop".
const enterGroup = (state: GraphicsState): GraphicsState => ({
  ...state,
  group: {
    alpha: state.group.alpha * state.fillAlpha,
    blendMode: state.group.blendMode === 'Normal' ? state.blendMode : state.group.blendMode,
    softMasked: state.group.softMasked || state.softMask !== undefined,
    // 11.7.5.2: "the rendering parameters associated with a group object are ignored".
    transfer: state.group.transfer,
  },
  fillAlpha: 1,
  strokeAlpha: 1,
  blendMode: 'Normal',
  softMask: undefined,
});

// Whether every colorant of a DeviceN space is None, by its array of names, which every fill in the space asks.
const paintsNone = operationMemo<boolean>(() => 0);

const referenceKey = (reference: PdfReference): string => `${String(reference.objectNumber)}.${String(reference.generation)}`;

const number = (values: ReadonlyArray<PdfDirectObject>, index: number): number => numberOf(values[index]) ?? 0;

const nameBytes = (value: PdfDirectObject | undefined): Uint8Array => (value?.kind === 'name' ? value.bytes : new Uint8Array());

/**
 * The displacement a glyph moves the text position by, in unscaled text space, before the next glyph (ISO 32000-1:2008, 9.4.4):
 * tx = ((w0 − Tj/1000) × Tfs + Tc + Tw) × Th in horizontal writing and ty = (w1 − Tj/1000) × Tfs + Tc + Tw in vertical writing, where 9.3.4 says horizontal scaling applies to Tc and Tw only "If the writing mode is horizontal".
 * TJ numbers are applied apart from the glyph (see `adjustmentDisplacement`). Undefined when the font gives no width or vertical metrics for the glyph.
 */
export const glyphDisplacement = (glyph: FontGlyph, writingMode: 0 | 1, state: GraphicsState): readonly [number, number] | undefined => {
  // 9.3.3: word spacing applies to "the single-byte character code 32", which the font model flags.
  const wordSpacing = glyph.wordSpace ? state.wordSpacing : 0;
  if (writingMode === 1) {
    if (glyph.vertical === undefined) {
      return undefined;
    }
    return [0, glyph.vertical.w1 * state.fontSize + state.characterSpacing + wordSpacing];
  }
  if (glyph.width === undefined) {
    return undefined;
  }
  return [(glyph.width * state.fontSize + state.characterSpacing + wordSpacing) * state.horizontalScaling, 0];
};

/** The displacement of a TJ number: Table 109, "This amount shall be subtracted from the current horizontal or vertical coordinate, depending on the writing mode", in thousandths of text space, scaled by Th only horizontally (9.3.4). */
export const adjustmentDisplacement = (adjustment: number, writingMode: 0 | 1, state: GraphicsState): readonly [number, number] =>
  writingMode === 1 ? [0, (-adjustment / 1000) * state.fontSize] : [(-adjustment / 1000) * state.fontSize * state.horizontalScaling, 0];

// Table 58: the type and values of each graphics state parameter. Ghostscript 10.05.1 drops a whole dictionary with an entry it refuses, where MuPDF 1.25.1 and Poppler 25.03 ignore the entry alone; it accepts the others below with any value.
const isNumber = (value: PdfObject | undefined): boolean => (value?.kind === 'integer' || value?.kind === 'real') && !outside32Bits(numberOf(value));
const isFunction = (value: PdfObject | undefined): boolean => {
  const type = numberOf(dictionaryOf(value)?.get(FUNCTION_TYPE));
  return type === 0 || type === 2 || type === 3 || type === 4;
};
const isNamed = (value: PdfObject | undefined, names: ReadonlyArray<string>): boolean => value?.kind === 'name' && names.includes(latin1(value.bytes));

// ISO 32000-1:2008, 8.4.3.6, Tables 52 and 58: whether a D entry is a dash array and a phase that d would take. Every value is read before the entry is judged, as allowedDash reads its items.
const validDash = (value: PdfObject | undefined, read: (value: PdfDirectObject | undefined) => PdfObject | undefined): boolean => {
  if (value?.kind !== 'array') {
    return false;
  }
  // An entry is read at each gs that selects a dictionary not kept, however long the entry or its dash array is.
  chargeItems(value.items.length);
  const [lengths, phase] = value.items.map(read);
  if (lengths?.kind === 'array') {
    chargeItems(lengths.items.length);
  }
  const allowed = lengths?.kind === 'array' && allowedDash(lengths.items, read);
  return allowed && value.items.length === 2 && numberOf(phase) !== undefined;
};

const PARAMETER_CHECKS: ReadonlyMap<string, (value: PdfObject | undefined, read: (value: PdfDirectObject | undefined) => PdfObject | undefined) => boolean> =
  new Map<string, (value: PdfObject | undefined, read: (value: PdfDirectObject | undefined) => PdfObject | undefined) => boolean>([
    ['LW', isNumber],
    ['FL', isNumber],
    ['SM', isNumber],
    ['CA', isNumber],
    ['ca', isNumber],
    ['ML', value => isNumber(value) && miterLimit(value) !== undefined],
    ['LC', value => value?.kind === 'integer'],
    ['LJ', value => lineStyle(value) !== undefined],
    ['OPM', value => value?.kind === 'integer' && (value.value === 0 || value.value === 1)],
    ['OP', value => value?.kind === 'boolean'],
    ['op', value => value?.kind === 'boolean'],
    ['SA', value => value?.kind === 'boolean'],
    ['RI', value => value?.kind === 'name'],
    ['D', (value, read) => validDash(value, read) && value?.kind === 'array' && isNumber(read(value.items[1]))],
    [
      'Font',
      (value, read) => {
        if (value?.kind !== 'array' || value.items.length > 2) {
          return false;
        }
        const [font, size] = value.items;
        return dictionaryOf(read(font)) !== undefined && isNumber(read(size));
      },
    ],
    ['BG', value => value !== undefined && value.kind !== 'null'],
    ['UCR', value => value !== undefined && value.kind !== 'null'],
    ['BG2', value => isFunction(value) || isNamed(value, ['Default'])],
    ['UCR2', value => isFunction(value) || isNamed(value, ['Default'])],
    [
      'TR',
      (value, read) =>
        value?.kind === 'name' ||
        isFunction(value) ||
        (value?.kind === 'array' && value.items.length === 4 && value.items.every(item => isFunction(read(item)) || read(item)?.kind === 'name')),
    ],
    [
      'TR2',
      (value, read) =>
        value?.kind === 'name' ||
        isFunction(value) ||
        (value?.kind === 'array' && value.items.length === 4 && value.items.every(item => isFunction(read(item)) || read(item)?.kind === 'name')),
    ],
    ['HT', value => value !== undefined && value.kind !== 'null' && (value.kind !== 'name' || isNamed(value, ['Default']))],
    ['SMask', value => value?.kind !== 'name' || isNamed(value, ['None'])],
    ['BM', value => value?.kind === 'array' || blendModeOf(value) !== undefined],
  ]);

// Ghostscript 10.05.1 and MuPDF 1.25.1 read a real of 2^31 or more in magnitude otherwise than its value, -2147483648.0 among them.
const outside32Bits = (value: number | undefined): boolean => value !== undefined && Math.abs(value) >= 2_147_483_648;

// 8.9.7, Table 93: the abbreviations of inline image keys.
const INLINE_KEYS: ReadonlyMap<string, string> = new Map([
  ['BPC', 'BitsPerComponent'],
  ['CS', 'ColorSpace'],
  ['D', 'Decode'],
  ['DP', 'DecodeParms'],
  ['F', 'Filter'],
  ['H', 'Height'],
  ['IM', 'ImageMask'],
  ['I', 'Interpolate'],
  ['W', 'Width'],
]);

// The bytes of the longest abbreviation, BPC.
const LONGEST_INLINE_KEY = 3;

// 7.8.3, Table 33: what each resource category holds.
const RESOURCE_KINDS: ReadonlyMap<string, ReadonlyArray<PdfObject['kind']>> = new Map<string, ReadonlyArray<PdfObject['kind']>>([
  ['ExtGState', ['dictionary']],
  ['ColorSpace', ['name', 'array']],
  ['Pattern', ['dictionary', 'stream']],
  ['Shading', ['dictionary', 'stream']],
  ['XObject', ['stream']],
  ['Font', ['dictionary']],
  ['Properties', ['dictionary']],
]);

const unit = (value: PdfDirectObject): boolean => {
  const number = numberOf(value);
  return number !== undefined && number >= 0 && number <= 1;
};
const integerIn =
  (low: number, high: number) =>
  ([value]: ReadonlyArray<PdfDirectObject>): boolean =>
    value?.kind === 'integer' && value.value >= low && value.value <= high;

// The values each operator's clause allows, beyond the types of its signature: colour components of the device operators within 0 to 1 (8.6.8, Table 74), a render mode one of Table 106, line cap and join styles of Table 54, a line width not negative and a miter limit and flatness positive (Table 52), and a dash array of lengths not negative and not all 0 (8.4.3.6).
const VALUE_RULES: ReadonlyMap<string, (values: ReadonlyArray<PdfDirectObject>) => boolean> = new Map<
  string,
  (values: ReadonlyArray<PdfDirectObject>) => boolean
>([
  ['g', values => values.every(value => unit(value))],
  ['G', values => values.every(value => unit(value))],
  ['rg', values => values.every(value => unit(value))],
  ['RG', values => values.every(value => unit(value))],
  ['k', values => values.every(value => unit(value))],
  ['K', values => values.every(value => unit(value))],
  ['Tr', integerIn(0, 7)],
  ['J', ([value]) => lineStyle(value) !== undefined],
  ['j', ([value]) => lineStyle(value) !== undefined],
  ['w', ([value]) => lineWidth(value) !== undefined],
  ['M', ([value]) => miterLimit(value) !== undefined],
  [
    'i',
    ([value]) => {
      const number = numberOf(value);
      return number !== undefined && number >= 0 && number <= 100;
    },
  ],
  ['d', ([array]) => array?.kind === 'array' && allowedDash(array.items, item => item)],
]);

const COLOUR_OPERATORS: ReadonlySet<string> = new Set(['CS', 'cs', 'SC', 'SCN', 'sc', 'scn', 'G', 'g', 'RG', 'rg', 'K', 'k']);

const isPatternSpace = ({ space }: ColorSpaceUse): boolean => {
  const family = space?.kind === 'array' ? space.items[0] : space;
  return family?.kind === 'name' && family.bytes.length === PATTERN.length && latin1(family.bytes) === 'Pattern';
};

/** Whether optional content hides content: `true` in a reading every renderer shares, `contested` only in readings renderers differ on, `false` not at all. */
type Hiding = boolean | 'contested';

const hiding = (left: Hiding, right: Hiding): Hiding => {
  if (left === true || right === true) {
    return true;
  }
  return left === 'contested' || right === 'contested' ? 'contested' : false;
};

/** The resources a content stream uses and how its events are attributed. */
interface Scope {
  readonly resources: PdfDictionaryEntries | undefined;
  /** The resources of the page and of each stream drawing this one, outermost first, ending with `resources`. */
  readonly resourceChain: ReadonlyArray<PdfDictionaryEntries | undefined>;
  /** The resources renderers give the stream: its own, or for a stream without them those of the nearest stream drawing it that has them, where 7.8.3 gives the page's, and none for a tiling pattern, whose Resources Table 75 requires. */
  readonly inherited: PdfDictionaryEntries | undefined;
  /** The key of the nearest indirect object holding the resource dictionary, which names direct fonts (see `fontKey`). */
  readonly owner: string;
  readonly context: PaintContext;
  /** Names a stream of this content in warnings. */
  readonly label: (stream: number) => string;
  /** The graphics state the stream began in, which a tiling pattern it chooses starts from (8.7.3.1). */
  readonly initial: GraphicsState;
  /** Whether text shown here is text of the page: not inside a Type 3 glyph procedure. */
  readonly pageText: boolean;
  /** Whether optional content hides the whole stream where it is drawn; marked content inside it can hide more. */
  readonly hidden: Hiding;
  /** Whether a reader may skip the stream whole; see ColorSelectEvent. */
  readonly skippable: boolean;
  /** Under `optionalContentRecording: 'record'`, the OC entries of the annotation and forms drawing the stream, outermost first; empty otherwise. */
  readonly optionalContentValues: ReadonlyArray<PdfDirectObject>;
}

/** The fill and stroke spaces selected where colour operators are ignored. */
interface IgnoredSelections {
  readonly fill?: ColorSpaceUse;
  readonly stroke?: ColorSpaceUse;
}

// How many bytes of the renderer's content bound allow one tracked stream, including its reference, kept entry, and the view and buffer of decoded data. Empty forms decoded into buffers of their own held about 312 bytes each in Node 26.
const KEPT_CONTENT_RECORD_BYTES = 512;

// A form's decoded content, and what decoding its data charged, which each later draw charges again.
interface KeptContent {
  readonly data: StreamBytes;
  readonly charged: number;
}

/** A content stream to interpret inside the current one. */
interface Nested {
  readonly value: PdfDirectObject | undefined;
  readonly data: StreamBytes;
  readonly scope: Scope;
  /** An annotation appearance starts with no marked-content sequence open; other streams continue those of the stream that draws them. */
  readonly markedContent: 'inherit' | 'fresh';
  /** The clip of a form's or a tiling cell's BBox, kept as a node of the clip while the stream runs and reported to a draw handler as the stream's first event, so that content the handler cannot read there ends the stream and not the one drawing it. */
  readonly boxClip?: DrawClip | undefined;
}

/** How a form-like stream is drawn: under which source, in which starting state, with which enclosing sources. */
interface FormDrawing {
  readonly source: ContentSource;
  readonly base: GraphicsState;
  readonly parent: ReadonlyArray<ContentSource>;
  readonly colour: ColourUse;
  readonly markedContent: 'inherit' | 'fresh';
  readonly hidden: Hiding;
  readonly skippable: boolean;
  /** The OC entry of the form or annotation drawn, recorded under `optionalContentRecording: 'record'`. */
  readonly optionalContentValue?: PdfDirectObject | undefined;
  /** For a soft mask's group: the mask, and the clip in force where gs set it. */
  readonly mask?: { readonly mask: SoftMask; readonly clip: DrawClip | undefined };
}

/** The paint events a tiling cell or glyph procedure made, those optional content does not hide, and those of them seen at their alpha constant. */
interface PaintCount {
  paints: number;
  visible: number;
  seen: number;
}

/** The operation being executed in one stream, with its location formatted when needed. */
class Step {
  readonly scope: Scope;
  // The page's read number for the first stream in this run.
  readonly firstRead: number;
  operation: SpannedContentOperation<MemoryStreamBytes> = { operator: '', operands: [], stream: 0, offset: 0, start: 0, endStream: 0, end: 0 };

  constructor(scope: Scope, firstRead: number) {
    this.scope = scope;
    this.firstRead = firstRead;
  }

  /** The page's read number for the stream containing the current operator. */
  get read(): number {
    return this.firstRead + this.operation.stream;
  }

  get where(): string {
    const { operator, offset, stream } = this.operation;
    return `${operator} at offset ${String(offset)} of ${this.scope.label(stream)}`;
  }
}

// What a Type 3 glyph procedure reads of its font (ISO 32000-1:2008, 9.6.5, Table 112).
interface ProcedureFont {
  readonly key: string;
  readonly reference: PdfReference | undefined;
  readonly glyphMatrix: Matrix;
  readonly charProcs: PdfDictionaryEntries | undefined;
  readonly resources: PdfDirectObject | undefined;
}

// A Type 3 glyph as `paintGlyph` painted it: what its procedure reads of the font, the CharProcs value its name gives, that value resolved, its decoded data, how it describes the glyph, and the sequence of the paint.
interface GlyphPaint {
  readonly font: ProcedureFont;
  readonly value: PdfDirectObject | undefined;
  readonly stream: PdfObject | undefined;
  readonly data: StreamBytes | undefined;
  readonly described: 'd0' | 'd1' | undefined;
  readonly paint: number;
}

// Reads an object without reporting what cannot be read.
interface QuietReader {
  quietly(value: PdfDirectObject | undefined): PdfObject | undefined;
}

// The key of the font a Font resource names (fontKey).
const fontResourceKey = (resources: PdfDictionaryEntries | undefined, owner: string, name: Uint8Array, value: PdfDirectObject): string => {
  const holder = fontResourceOwner(resources?.get(FONT), owner, name);
  return fontKey(value, holder.owner, holder.name);
};

// The key of the font an ExtGState resource's Font array holds (fontKey).
const graphicsStateFontKey = (
  resources: PdfDictionaryEntries | undefined,
  owner: string,
  name: Uint8Array,
  state: PdfDirectObject | undefined,
  value: PdfDirectObject,
): string => {
  const holder = graphicsStateFontOwner({ category: resources?.get(EXT_G_STATE), state }, owner, name);
  return fontKey(value, holder.owner, holder.name);
};

// The value a Font resource names and the key Tf gives the font, undefined where the resource is absent; a reference, however it resolves, gives no key a font written directly has.
const fontResource = (reader: QuietReader, resources: PdfDictionaryEntries | undefined, owner: string, name: Uint8Array): FoundValue | undefined => {
  const value = dictionaryOf(reader.quietly(resources?.get(FONT)))?.get(name);
  return value === undefined ? undefined : { value, key: fontResourceKey(resources, owner, name, value) };
};

// The font an ExtGState resource's Font array holds, as gs finds it, and its key; undefined where gs finds none.
const graphicsStateFont = (reader: QuietReader, resources: PdfDictionaryEntries | undefined, owner: string, name: Uint8Array): FoundValue | undefined => {
  const state = dictionaryOf(reader.quietly(resources?.get(EXT_G_STATE)))?.get(name);
  const font = reader.quietly(dictionaryOf(reader.quietly(state))?.get(FONT));
  const [value, size] = font?.kind === 'array' ? font.items : [];
  if (value === undefined || numberOf(reader.quietly(size)) === undefined) {
    return undefined;
  }
  return { value, key: graphicsStateFontKey(resources, owner, name, state, value) };
};

// A font value found and its key.
interface FoundValue {
  readonly value: PdfDirectObject;
  readonly key: string;
}

class Interpreter {
  private readonly document: DocumentInternals;
  private readonly handlers: InterpretHandlers;
  private readonly fonts: FontCache;
  private readonly warnings = new InspectWarnings();
  private readonly reportedFonts = new Set<string>();
  private readonly maxOperations: number;
  private readonly maxContentBytes: number;
  private readonly maxGlyphs: number;
  // The glyphs shown so far on the page, in every stream, Type 3 glyph procedures included, each time a stream runs; one budget for the whole page, so that nesting does not multiply it.
  private shownGlyphs = 0;
  // One count for every string the page shows, in every font and every nested stream, so that many short strings cannot each spend a budget of their own.
  private readonly codespace: CodespaceBudget = { checks: 0 };
  private contentBytes = 0;
  // The streams being interpreted, by reference, so that a stream that draws itself is not entered again.
  private readonly active = new Set<string>();
  private depth = 0;
  private page: Pick<Scope, 'resources' | 'owner'> = { resources: undefined, owner: '' };
  private readonly stateOperands = new GraphicsStateOperands();
  // The fonts graphics states select, counted by the state slots holding them as operand arrays are, and the dropped models they keep.
  private readonly selections: FontSelections;
  private stack: Array<GraphicsState> = [];
  private state: GraphicsState = INITIAL_STATE;
  private textMatrix: Matrix = IDENTITY;
  private lineMatrix: Matrix = IDENTITY;
  private readonly translation: [number, number, number, number, number, number] = [1, 0, 0, 1, 0, 0];
  private positionKnown = true;
  // Whether the text object shows text in a render mode that adds to the clip (4 to 7), which ET applies.
  private textClip = false;
  // Whether a string the text object showed in a clipping mode could not be read, so that the glyphs it adds to the clip are not all known.
  private textClipLost = false;
  private path: PathBuilder | undefined = undefined;
  private pendingClip: FillRule | undefined = undefined;
  // For a draw handler: the path as content builds it, what it recorded up to the paint, and the glyphs a text object adds to the clip.
  private readonly draw: ((event: DrawEvent) => InterpretControl) | undefined;
  private readonly maxPathPoints: number;
  private readonly maxClipGlyphs: number;
  // The glyphs added to clips so far on the page, in every stream, which nothing resets.
  private clipGlyphCount = 0;
  private readonly maxClipPaths: number;
  private readonly keepsLostTextClips: boolean;
  // The clip nodes kept on the page, in the current state, the states q saved and the states of the streams drawing the current one; and, for each state q saved, the count when it was saved, which Q restores.
  private clipNodes = 0;
  private clipMarks: Array<number> = [];
  // The bytes the paths of those nodes keep, and the bytes when each state was saved, beside clipMarks.
  private readonly maxClipPathBytes: number | undefined;
  private readonly maxDrawnClipSegments: number | undefined;
  private readonly maxDrawnPathSegments: number | undefined;
  private clipPathBytes = 0;
  private clipByteMarks: Array<number> = [];
  // The points of those nodes, glyphs counted as three each, and the points when each state was saved, beside clipMarks; and what kept.clips takes for a caller's copy of each node and of each point.
  private clipPoints = 0;
  private clipPointMarks: Array<number> = [];
  private readonly clipCopyNodeBytes: number;
  private readonly clipCopyPointBytes: number;
  // The glyphs text objects have added to clips and not yet made into a node, in the current stream and the streams drawing it, which maxClipPathBytes counts beside clipPathBytes.
  private pendingClipGlyphs = 0;
  // The DrawFont bytes counted for the fonts of the glyphs those text objects have added, which maxClipPathBytes counts beside them, and the fonts counted for the current text object with what they count, undefined while it has added no glyph to a clip.
  private pendingClipFontBytes = 0;
  private clipFonts: { readonly fonts: Set<DrawFont>; bytes: number } | undefined = undefined;
  // What the renderer reads of each model whose glyphs a draw handler is given, made at its first such glyph.
  private readonly drawFonts = new WeakMap<FontModel, DrawFont>();
  private drawSequence = 0;
  // For a draw handler: the sequence of the begin-soft-mask event of each mask not yet dropped, from that event until its drop-soft-mask. Each entry is a mask some graphics state of the streams being interpreted holds, at most one for each state, MAX_STATE_DEPTH + 1 a stream and streams nested no deeper than MAX_CONTENT_DEPTH, until an interpretation a throw ends leaves those of its states; the map lives as long as the page's interpretation.
  private readonly maskBegins = new Map<SoftMask, number>();
  // The state of the stream drawing the current one, where it drew it; undefined for the page's content. It holds every mask a state outside the current stream can hold.
  private enclosing: GraphicsState | undefined = undefined;
  private rawPath: PathRecorder | undefined = undefined;
  private recorded: RawPath | undefined = undefined;
  private clipGlyphs: Array<DrawGlyph> | undefined = undefined;
  private compatibility = 0;
  // Kept apart from the graphics state: 14.6 requires marked-content pairs to nest properly with BT and ET, not with q and Q.
  private markedContent: ReadonlyArray<MarkedContent> = [];
  private markedContentIds = 0;
  // The marked-content sequences of the streams drawing the current one, which its EMC cannot close.
  private markedFloor = 0;
  // Selections made where colour operators are ignored, in the stream being interpreted.
  private ignored: IgnoredSelections = {};
  private complete = true;
  private operations = 0;
  private sequence = 0;
  // The paints of the running glyph procedure of page text, counted for its GlyphDrawnEvent.
  // The paints of each running tiling cell and glyph procedure, innermost last, each counting the paints of those inside it too.
  private counters: Array<PaintCount> = [];
  // The transfer function the ExtGState of a shading pattern the paint being made uses sets, the first when several do; patterns are read before the paint's event and run no content until after it.
  private shadingTransfer: PdfDirectObject | undefined = undefined;
  private readonly optionalContent: OptionalContent | undefined;
  private readonly recording: boolean;
  private readonly readsOverprint: boolean;
  // A membership's warnings are reported once a page, and a warning several memberships share, such as one about the configuration, once.
  private readonly reportedWarnings = new WeakSet<InspectWarning>();
  private readonly refusedParameters = new WeakMap<PdfDictionaryEntries, boolean>();
  private readonly dashes = new WeakMap<PdfDictionaryEntries, { readonly style: DashStyle; readonly direct: boolean }>();
  private readonly referencedDashes = new Map<string, ReadonlyArray<number>>();
  private readonly held: HeldCount | undefined;
  // The bytes taken through `held` for the dash arrays dashParameters copied, and for the glyphs fonts made for strings alone that a text clip keeps, kept until the interpretation ends.
  private heldDashCopies = 0;
  private heldClipGlyphs = 0;
  private readonly repeatedReported = new WeakSet<PdfDictionaryEntries>();
  // An extension can be reused while its parent chain and its Resources dictionary are both reachable. NO_RESOURCES is the key when there is no Resources dictionary.
  private chains = new WeakMap<ResourceChain, WeakMap<PdfDictionaryEntries | typeof NO_RESOURCES, ResourceChain>>();
  // Counts builds since the memo was last emptied, including entries whose keys have since been collected.
  private builtChains = 0;
  private readonly resourceChains: 'bounded' | 'all';
  // The open text object, numbered in order of BT, and the count of those begun.
  private textObject: number | undefined = undefined;
  private textObjects = 0;
  // The forms decoded once, by reference, and the decoded content of those decoded again with what decoding its data charged, which later draws read and charge instead of decoding it again. Both hold what references resolve to at `keptRevision`, and an edit of the document's objects drops them.
  private decodedOnce = new Set<string>();
  private keptContent = new Map<string, KeptContent>();
  private keptBytes = 0;
  // What is taken through `kept` for the content kept and the streams tracked, and for the clipping paths kept, moved to what each counts.
  private readonly heldKept: HeldMirror;
  private readonly heldClips: HeldMirror;
  private readonly maxKeptContentBytes: number | undefined;
  private readonly maxKeptContentRecords: number;
  private keptRevision: number;
  // The draws of forms already run, when forms are run once for each state; the number of the streams being drawn; the Type 3 glyph text paints made in a colour, which tell a run that made one; the paint events made under a current transformation matrix that is not finite, which tell a run that made one, and the tiling cells running for a paint under one; the reads of streams an edit set or added, which tell a run that read one; the unreadable errors swallowed from a paint handler, which cut a stream's run short, and from a font load, which can call the caller's CMap provider, either of which may succeed at the next draw; and the fewest sources of a paint event made since the innermost run began.
  private readonly memo: FormMemo | undefined;
  private activeStreams = 0;
  private colouredGlyphPaints = 0;
  private unplacedPaints = 0;
  private unplacedCells = 0;
  private editedReads = 0;
  private failedCallouts = 0;
  private shallowest: number | undefined = undefined;
  // The draws skipped, and those run whose state the memo could not store because it was full.
  private skippedDraws = 0;
  private drawsPastBounds = 0;
  // The reads of content streams begun, which number each read for the memo.
  private reads = 0;
  // The graphics states gs read, by the ExtGState resource dictionary that names them and the name, least recently selected first, as they resolve at `keptStatesRevision`; an edit of the document's objects drops them. A direct ExtGState dictionary is told apart by a number given to its parsed entries.
  private keptStates = new Map<string, KeptGraphicsState>();
  private keptStatesRevision: number;
  private readonly maxKeptStates: number;
  private readonly stateDictionaries = new WeakMap<PdfDictionaryEntries, number>();
  private numberedDictionaries = 0;
  // The references followed while gs reads a graphics state, undefined outside such a read.
  private following: Array<PdfReference> | undefined = undefined;
  // The warnings and ambiguities reported and the reads that failed, which tell a read of a graphics state that met one, so that it is not kept.
  private noted = 0;

  constructor(document: DocumentInternals, options: InterpretOptions, fonts: FontCache) {
    this.document = document;
    this.handlers = options;
    this.fonts = fonts;
    this.held = options.held;
    this.selections = new FontSelections(options.kept?.fonts);
    this.heldKept = new HeldMirror(options.kept?.content);
    this.heldClips = new HeldMirror(options.kept?.clips);
    this.clipCopyNodeBytes = options.kept?.clipCopies?.node ?? 0;
    this.clipCopyPointBytes = options.kept?.clipCopies?.point ?? 0;
    this.keptRevision = document.objects.objectRevision;
    this.keptStatesRevision = this.keptRevision;
    this.maxKeptStates = optionalLimit('maxKeptGraphicsStates', options.maxKeptGraphicsStates) ?? KEPT_GRAPHICS_STATES;
    this.optionalContent = options.optionalContent === 'ignore' ? undefined : options.optionalContent;
    this.recording = options.optionalContentRecording === 'record';
    this.readsOverprint = options.overprint === 'read' || options.cover !== undefined;
    this.memo = options.forms === 'once-per-state' ? new FormMemo(FORM_MEMO_LIMITS, options.kept?.forms) : undefined;
    this.resourceChains = options.resourceChains ?? 'bounded';
    const limits = interpreterLimits('interpretPage', options);
    this.maxOperations = limits.maxOperations;
    this.maxContentBytes = limits.maxContentBytes;
    this.maxGlyphs = options.maxGlyphs ?? 1_000_000;
    this.draw = options.draw;
    const maxPathPoints: unknown = options.maxPathPoints ?? MAX_PATH_POINTS;
    if (typeof maxPathPoints !== 'number' || !Number.isSafeInteger(maxPathPoints) || maxPathPoints < 0) {
      throw refusedLimit('interpretPage', 'maxPathPoints', maxPathPoints);
    }
    this.maxPathPoints = maxPathPoints;
    const maxClipGlyphs: unknown = options.maxClipGlyphs ?? MAX_CLIP_GLYPHS;
    if (typeof maxClipGlyphs !== 'number' || !Number.isSafeInteger(maxClipGlyphs) || maxClipGlyphs < 0) {
      throw refusedLimit('interpretPage', 'maxClipGlyphs', maxClipGlyphs);
    }
    this.maxClipGlyphs = maxClipGlyphs;
    const maxClipPaths: unknown = options.maxClipPaths ?? MAX_CLIP_PATHS;
    if (typeof maxClipPaths !== 'number' || !Number.isSafeInteger(maxClipPaths) || maxClipPaths < 0) {
      throw refusedLimit('interpretPage', 'maxClipPaths', maxClipPaths);
    }
    this.maxClipPaths = maxClipPaths;
    this.keepsLostTextClips = options.lostTextClips === 'keep';
    this.maxClipPathBytes = optionalLimit('maxClipPathBytes', options.maxClipPathBytes);
    this.maxDrawnClipSegments = optionalLimit('maxDrawnClipSegments', options.maxDrawnClipSegments);
    this.maxDrawnPathSegments = optionalLimit('maxDrawnPathSegments', options.maxDrawnPathSegments);
    this.maxKeptContentBytes = optionalLimit('maxKeptContentBytes', options.maxKeptContentBytes);
    this.maxKeptContentRecords =
      options.maxKeptContentRecords ??
      (this.maxKeptContentBytes === undefined ? Number.POSITIVE_INFINITY : Math.floor(this.maxKeptContentBytes / KEPT_CONTENT_RECORD_BYTES));
  }

  // Counts a clip node against maxClipPaths and the bytes its path or glyphs keep against maxClipPathBytes, and charges it, before it is kept; a text clip's glyphs leave pendingClipGlyphs, and the counted bytes of their fonts pendingClipFontBytes, as its node counts them.
  private keepClipNode(clip: DrawClip, fontBytes = 0): void {
    if (this.clipNodes >= this.maxClipPaths) {
      throw new ResourceLimitError('clip-paths', `a page keeps more than ${String(this.maxClipPaths)} clipping paths`);
    }
    const bytes = clip.kind === 'path' ? clip.path.verbs.byteLength + clip.path.points.byteLength : clip.glyphs.length * CLIP_GLYPH_HEAP_BYTES + fontBytes;
    if (
      this.maxClipPathBytes !== undefined &&
      this.clipPathBytes + this.pendingClipGlyphs * CLIP_GLYPH_HEAP_BYTES + this.pendingClipFontBytes + bytes > this.maxClipPathBytes
    ) {
      throw new ResourceLimitError('clip-paths', `the clipping paths a page keeps hold more than ${String(this.maxClipPathBytes)} bytes of path`);
    }
    const points = clip.kind === 'path' ? clip.path.points.length / 2 : clip.glyphs.length * CLIP_COPY_GLYPH_POINTS;
    this.holdClips(bytes + this.clipCopyNodeBytes + points * this.clipCopyPointBytes);
    currentMeter().charge(CLIP_PATH_BYTES);
    this.clipNodes++;
    this.clipPathBytes += bytes;
    this.clipPoints += points;
  }

  // Moves what is taken through `kept.clips` to what maxClipPathBytes counts of the clipping paths kept and to the caller's copies of their nodes, with `more` bytes about to be kept.
  private holdClips(more = 0): void {
    this.heldClips.to(
      this.clipPathBytes +
        this.pendingClipGlyphs * CLIP_GLYPH_HEAP_BYTES +
        this.pendingClipFontBytes +
        this.clipNodes * this.clipCopyNodeBytes +
        this.clipPoints * this.clipCopyPointBytes +
        more,
    );
  }

  // Moves what is taken through `kept.content` to what the content kept and the streams tracked count, with `more` bytes about to be kept.
  private holdKept(more = 0): void {
    this.heldKept.to(this.keptBytes + this.decodedOnce.size * KEPT_CONTENT_RECORD_BYTES + more);
  }

  // The clip of a form's or a tiling cell's BBox under the matrix that maps it to page space (8.10.1; 8.7.3.1, Table 75).
  private boxClip([left, bottom, right, top]: readonly [number, number, number, number], ctm: Matrix, parent: DrawClip | undefined): DrawClip {
    const recorder = new PathRecorder(ctm, this.maxPathPoints);
    recorder.rectangle([left, bottom, right - left, top - bottom]);
    return { kind: 'path', path: recorder.path(), rule: 'nonzero', origin: 'bbox', parent };
  }

  // Runs `run` between a begin event a draw handler is given and its end event; without a handler, `begin` is not called.
  private drawnBetween(begin: () => BeginEvent, end: 'end-group' | 'end-soft-mask' | 'end-tiling', run: () => void, began?: (sequence: number) => void): void {
    const { draw } = this;
    if (draw === undefined) {
      run();
      return;
    }
    const sequence = this.drawSequence++;
    began?.(sequence);
    stopAt(draw({ ...begin(), sequence }));
    run();
    stopAt(draw({ kind: end, begin: sequence, sequence: this.drawSequence++ }));
  }

  // Gives the drop of a mask whose begin was given and not yet dropped.
  private dropMask(mask: SoftMask | undefined): void {
    const begin = mask === undefined ? undefined : this.maskBegins.get(mask);
    if (mask === undefined || begin === undefined) {
      return;
    }
    this.maskBegins.delete(mask);
    stopAt(this.draw?.({ kind: 'drop-soft-mask', begin, sequence: this.drawSequence++ }));
  }

  // At the end of a content stream, drops each mask its state and the states it saved hold, innermost first, other than the one the stream drawing it holds: a mask enters a stream only by being inherited from that state, and only that state and those it saved can hold one outside the stream.
  dropStreamMasks(): void {
    if (this.draw === undefined) {
      return;
    }
    const kept = this.enclosing?.softMask;
    if (this.state.softMask !== kept) {
      this.dropMask(this.state.softMask);
    }
    for (let index = this.stack.length - 1; index >= 0; index--) {
      const mask = this.stack[index]?.softMask;
      if (mask !== kept) {
        this.dropMask(mask);
      }
    }
  }

  // Counts a state slot as one more holder of the state's dash and colour arrays and of its font selection.
  private addStateHolds({ line, fill, stroke, font }: GraphicsState): void {
    this.stateOperands.retain(line.dash);
    this.stateOperands.retain(fill.components);
    this.stateOperands.retain(stroke.components);
    this.selections.addHolder(font?.selection);
  }

  // Counts a state slot as no longer holding the state's dash and colour arrays and its font selection.
  private removeStateHolds({ line, fill, stroke, font }: GraphicsState): void {
    this.stateOperands.release(line.dash);
    this.stateOperands.release(fill.components);
    this.stateOperands.release(stroke.components);
    this.selections.removeHolder(font?.selection);
  }

  // Stops the current state holding its font before Tf or gs selects another, so that a font the new load drops is not kept for a state that no longer selects it; the state holds no font until the selection is made, so that a throw in between cannot remove its hold twice.
  private leaveFont(): void {
    const { font } = this.state;
    if (font !== undefined) {
      this.state = { ...this.state, font: undefined };
      this.selections.removeHolder(font.selection);
    }
  }

  // The selection of a model the font cache gave, held by the current state that takes it, made by a Tf or gs that charged `charged` finding and reading the font when the model has none yet.
  private selected(model: FontModel | undefined, found: FoundFont | undefined, charged: number): FontUse | undefined {
    if (model === undefined) {
      return undefined;
    }
    const selection = this.selections.of(model, charged);
    this.selections.addHolder(selection);
    return { selection, found };
  }

  /** Keeps the models the font cache drops while graphics states select them, until the function returned is called. */
  keepSelectedFonts(): () => void {
    return this.fonts.onDrop((model, bytes) => {
      this.selections.dropped(model, bytes);
    });
  }

  // The model of a font a state selected: the selection's own, or once the reserve released it, the font read again as the selection found it, through the cache. The first read again repeats the reads of the Tf or gs that made the selection, which the reserve's bound on memory makes in place of keeping the model: it is charged only past what they charged, and without the count the cache charges a dropped font at Tf. Each later read again is charged as a Tf would be. A read that fails warns and gives undefined.
  private fontModel({ selection, found }: FontUse): FontModel | undefined {
    if (selection.model !== undefined) {
      return selection.model;
    }
    if (selection.readAgain) {
      return this.readAgain(selection, found, 'selection');
    }
    selection.readAgain = true;
    return withCredit(selection.charged, (use: FontSelection, where: FoundFont | undefined) => this.readAgain(use, where, 'released'), selection, found);
  }

  // The font of a released selection read again as the selection found it.
  private readAgain(selection: FontSelection, found: FoundFont | undefined, read: FontRead): FontModel | undefined {
    const { key, reference } = selection;
    // As at Tf, a font that resolves to null or cannot be parsed is no font.
    const resolved = reference === undefined ? undefined : this.quietly(reference);
    const value = reference === undefined ? this.foundAgain(found, key) : resolved === undefined || resolved.kind === 'null' ? undefined : reference;
    if (value === undefined) {
      const missing =
        found === undefined
          ? 'the font is not defined'
          : `the ${found.category === 'graphics-state' ? 'ExtGState' : 'Font'} resource ${latin1(found.name)} no longer names the font`;
      this.warn('font-unreadable', `font ${key}: ${missing}`, true);
      return undefined;
    }
    const model = this.font(key, () => this.fonts.font(value, key, read));
    if (model !== undefined) {
      // A font read again after an edit can be of another kind, which paints of the states that selected it then report.
      selection.isType3 = model.type3 !== undefined;
      selection.writingMode = model.writingMode;
      this.selections.rebind(selection, model);
    }
    return model;
  }

  // A font written directly, found again quietly where Tf or gs found it, when the name still gives the key it gave.
  private foundAgain(found: FoundFont | undefined, key: string): PdfDirectObject | undefined {
    if (found === undefined) {
      return undefined;
    }
    const { resources, owner, category, name } = found;
    const font = category === 'font' ? fontResource(this, resources, owner, name) : graphicsStateFont(this, resources, owner, name);
    return font?.key === key ? font.value : undefined;
  }

  // Removes the holds of a stream's current and saved states, and of the colour selections it kept where colour operators are ignored.
  private removeStreamHolds(): void {
    this.removeStateHolds(this.state);
    for (const saved of this.stack) {
      this.removeStateHolds(saved);
    }
    this.stateOperands.release(this.ignored.fill?.components);
    this.stateOperands.release(this.ignored.stroke?.components);
  }

  // Adds a clipping path to the state's drawClip and reports it.
  private addDrawClip(clip: DrawClip, scope: Scope, fontBytes = 0): void {
    this.keepClipNode(clip, fontBytes);
    this.state = { ...this.state, drawClip: clip };
    this.reportClip(clip, scope);
  }

  // Gives a draw handler the clip event of a node, with the matrix, marked content, hiding and optional content a paint event there would have.
  private reportClip(clip: DrawClip, scope: Scope): void {
    stopAt(
      this.draw?.({
        kind: 'clip',
        clip,
        context: scope.context,
        markedContent: this.markedContent,
        ctm: this.state.ctm,
        hidden: this.hiddenIn(scope) !== false,
        ...(this.recording ? { optionalContentValues: scope.optionalContentValues } : null),
        sequence: this.drawSequence++,
      }),
    );
  }

  setPage(page: Pick<Scope, 'resources' | 'owner'>): void {
    this.page = page;
  }

  finish(): void {
    if (this.markedContent.length > 0) {
      this.warn('marked-content-unbalanced', `${String(this.markedContent.length)} marked-content sequences are not closed by EMC`, false);
    }
    this.removeStreamHolds();
    // Annotation appearances start from the initial state and read only the soft mask of the state the page content ended in, so the holds of the page's states on their arrays and font selections are removed.
    this.state = { ...INITIAL_STATE, softMask: this.state.softMask };
    this.stack = [];
    this.ignored = {};
  }

  result(stopped: boolean): InterpretResult {
    let result: InterpretResult = {
      complete: this.complete,
      warnings: this.warnings.kept,
      operations: this.operations,
      stopped,
    };
    if (this.warnings.dropped > 0) {
      result = { ...result, droppedWarnings: this.warnings.dropped };
    }
    return this.memo === undefined ? result : { ...result, formReuse: { skipped: this.skippedDraws, pastBounds: this.drawsPastBounds } };
  }

  // Sends every warning to the handler or keeps the first reports and counts the rest.
  private report(code: InspectWarningCode, detail: string, reason: InspectWarningReason | undefined): void {
    this.noted++;
    const { warning: handler } = this.handlers;
    if (handler !== undefined) {
      handler(inspectWarning(code, detail, reason));
    } else {
      this.warnings.add(code, detail, reason);
    }
  }

  // `reason` is the reason of the error the warning is built from, where it carries one.
  warn(code: InspectWarningCode, detail: string, incomplete: boolean, reason?: InspectWarningReason): void {
    this.report(code, detail, reason);
    if (incomplete) {
      this.complete = false;
    }
  }

  // The visibility an optional content group or membership dictionary gives content, `none` when optional content is ignored; what reading it raised is reported once a page.
  private visibility(value: PdfDirectObject | undefined): 'visible' | 'hidden' | 'contested' | 'none' {
    if (this.optionalContent === undefined || value === undefined) {
      return 'none';
    }
    const membership = this.optionalContent.membership(value);
    for (const warning of membership.warnings) {
      if (!this.reportedWarnings.has(warning)) {
        this.reportedWarnings.add(warning);
        this.report(warning.code, warning.detail, warning.reason);
      }
    }
    this.complete &&= membership.complete;
    return membership.visibility === 'hidden' && membership.contested ? 'contested' : membership.visibility;
  }

  // Records an optional content value the content reaches, and returns it, under recording; returns undefined otherwise.
  private reached(value: PdfDirectObject | undefined): PdfDirectObject | undefined {
    if (!this.recording || value === undefined) {
      return undefined;
    }
    this.handlers.optionalContentNamed?.({ value });
    return value;
  }

  // Whether optional content hides what is painted now: the whole stream, or a sequence opened in it. A sequence open where the stream was drawn is not counted again, so a soft mask's group, which starts visible, is hidden only by its own sequences.
  private hiddenIn(scope: Scope): Hiding {
    if (this.optionalContent === undefined) {
      return false;
    }
    const top = this.markedContent.at(-1);
    let marked: Hiding = false;
    if (top?.hiddenFrom !== undefined && top.hiddenFrom >= this.markedFloor) {
      marked = top.agreedFrom !== undefined && top.agreedFrom >= this.markedFloor ? true : 'contested';
    }
    return hiding(scope.hidden, marked);
  }

  private deref(value: PdfDirectObject | undefined): PdfObject | undefined {
    this.follow(value);
    try {
      const object = this.document.objects.deref(value);
      this.repeatedKeys(object);
      return object;
    } catch (error: unknown) {
      if (!unreadable(error)) {
        throw error;
      }
      this.warn('content-unreadable', `an object cannot be read: ${error.message}`, true, error.reason);
      return undefined;
    }
  }

  // A named resource of a category (7.8.3); a name the resource dictionary does not define is reported.
  private resource({ scope, where }: Step, category: Uint8Array, name: Uint8Array): PdfDirectObject | undefined {
    const categoryObject = this.deref(scope.resources?.get(category));
    this.dictionaryExpected(categoryObject, where, `the ${latin1(category)} resources`);
    const entries = dictionaryOf(categoryObject);
    const value = entries?.get(name);
    const resolved = this.deref(value);
    if (this.handlers.ambiguous !== undefined) {
      // 7.8.3, Table 33: the type of the value each category holds; renderers read a value of another type differently.
      const kinds = RESOURCE_KINDS.get(latin1(category));
      if (kinds !== undefined && resolved !== undefined && resolved.kind !== 'null' && !kinds.includes(resolved.kind)) {
        this.ambiguity(`${where}: the ${latin1(category)} resource ${latin1(name)} is a ${resolved.kind}, which Table 33 does not allow`);
      }
      // 7.8.3 reads a form or Type 3 font without Resources in the page's; renderers read it in the stream that draws it.
      if (scope.inherited !== scope.resources && this.quietly(dictionaryOf(this.quietly(scope.inherited?.get(category)))?.get(name)) !== resolved) {
        this.ambiguity(`${where}: the ${latin1(category)} resource ${latin1(name)} differs in the stream drawing this one, whose resources renderers use`);
      }
    }
    // A value that cannot be parsed has been reported by deref; one that is absent or null is not defined.
    if (value !== undefined && resolved === undefined) {
      return undefined;
    }
    if (resolved === undefined || resolved.kind === 'null') {
      this.warn('resource-missing', `${where}: the ${latin1(category)} resource ${latin1(name)} is not defined`, true);
      return undefined;
    }
    return value;
  }

  // Font loading reads objects as it needs them, and a font object that cannot be parsed makes the font unusable rather than the content unreadable. A failed load is not kept, and can call the caller's CMap provider, which may answer at the next load, so it keeps the run around it from being stored.
  private font<T>(font: string, read: () => T): T | undefined {
    try {
      return read();
    } catch (error: unknown) {
      if (!unreadable(error)) {
        throw error;
      }
      this.failedCallouts++;
      this.warn('font-unreadable', `font ${font}: ${error.message}`, true, error.reason);
      return undefined;
    }
  }

  run(streams: ReadonlyArray<StreamBytes>, scope: Scope, boxClip?: DrawClip): void {
    // Bytes that produce no operations, such as comments, are invisible to maxOperations, so the bytes lexed are bounded apart.
    this.contentBytes += streams.reduce((sum, stream) => sum + stream.byteLength, 0);
    if (this.contentBytes > this.maxContentBytes) {
      throw new ResourceLimitError('max-content-bytes', `the page interprets more than maxContentBytes (${String(this.maxContentBytes)} bytes) of content`);
    }
    const firstRead = this.reads;
    this.reads += streams.length;
    const { memo } = this;
    const endStream =
      memo === undefined || streams.length < 2
        ? undefined
        : (stream: number, carriedName: Uint8Array | undefined): void => {
            const read = firstRead + stream;
            if (carriedName !== undefined) {
              memo.noteName(carriedName, read);
            }
            memo.endReads(read, 1);
          };
    try {
      if (boxClip !== undefined) {
        this.reportClip(boxClip, scope);
      }
      const step = new Step(scope, firstRead);
      const storage: OperandStorage = { kind: 'known', values: [], surplus: 0 };
      for (const operation of readTransientContent(streams, this.document.maxNesting, this.handlers.irregularToken, endStream, this.held)) {
        if (++this.operations > this.maxOperations) {
          throw new ResourceLimitError('max-operations', `the page executes more than maxOperations (${String(this.maxOperations)}) content operations`);
        }
        // Content that charges little an operation, such as operators naming resources already read, still asks a caller's shouldStop as it runs.
        if (this.operations % STOP_POLL_OPERATIONS === 0) {
          pollStop();
        }
        step.operation = operation;
        this.execute(step, storage);
      }
    } catch (error: unknown) {
      if (!unreadable(error)) {
        throw error;
      }
      this.warn('content-unreadable', `the content cannot be read further: ${error.message}`, true, error.reason);
    } finally {
      // Also release the current read on an early exit and for a run of a single stream.
      memo?.endReads(firstRead, streams.length);
    }
  }

  private execute(step: Step, storage: OperandStorage): void {
    const { scope, operation } = step;
    const { operator } = operation;
    const checked = checkOperands(operator, operation.operands, storage);
    if (this.handlers.ambiguous !== undefined) {
      const reason = this.irregularity(operator, checked, scope);
      if (reason !== undefined) {
        this.ambiguity(`${step.where}: ${reason}`);
      }
    }
    // 7.8.2: inside BX and EX "unrecognized operators shall be ignored without error"; elsewhere they are ignored with a warning, as readers do.
    if (checked.kind === 'unknown') {
      if (this.compatibility === 0) {
        this.warn('unknown-operator', step.where, false);
      }
      return;
    }
    if (checked.kind === 'bad') {
      this.warn('bad-operands', step.where, true);
      return;
    }
    const { values } = checked;
    if (this.graphics(operator, values, step)) {
      return;
    }
    if (this.textState(operator, values, step)) {
      return;
    }
    if (this.textShow(operator, values, step)) {
      return;
    }
    if (this.color(operator, values, step)) {
      return;
    }
    if (this.marked(operator, values, step)) {
      return;
    }
    if (this.construction(operator, values)) {
      return;
    }
    this.painting(operation, values, step);
  }

  /**
   * Why an operation is outside the regular class of content, which the walk reads colours from, or undefined for one inside it. Regular is what this accepts, and nothing else: an operator ISO 32000-1:2008, Annex A, Table A.1 defines, inside or outside BX and EX, with exactly the operands of the types its signature takes; every number below 2^31 in magnitude (Annex C, Table C.1); and each value within what the operator's clause allows (`VALUE_RULES`): colour components within their space's ranges, an Indexed index an integer within 0 to hival, names only as the pattern of SCN and scn in a Pattern space (Table 74), and no colour operator in a d1 glyph procedure (8.6.8). Ghostscript 10.05.1, MuPDF 1.25.1 and Poppler 25.03 read content outside it differently: they split glued operators, clamp or wrap values, and apply what 8.6.8 ignores.
   */
  private irregularity(operator: string, checked: ReturnType<typeof checkOperands>, scope: Scope): string | undefined {
    if (checked.kind === 'unknown') {
      return 'an operator Annex A does not define';
    }
    if (checked.kind === 'bad') {
      return undefined;
    }
    const { values, surplus } = checked;
    if (surplus > 0) {
      return `${String(surplus)} operands past those the operator takes`;
    }
    for (const value of values) {
      if ((value.kind === 'integer' || value.kind === 'real') && outside32Bits(numberOf(value))) {
        return 'a number of 2^31 or more in magnitude';
      }
    }
    if (COLOUR_OPERATORS.has(operator) && scope.context.colour === 'd1-glyph') {
      return 'a colour operator in a d1 glyph procedure';
    }
    const rule = VALUE_RULES.get(operator);
    if (rule !== undefined && !rule(values)) {
      return 'an operand outside the values its operator allows';
    }
    if (operator === 'sc' || operator === 'scn' || operator === 'SC' || operator === 'SCN') {
      return this.colourComponents(operator, values);
    }
    return undefined;
  }

  // The operands of SC, sc, SCN and scn against the current space (Table 74): numbers within the space's ranges, as many as it has components, an Indexed index an integer, and in a Pattern space only scn and SCN with a pattern name, after the components of an uncoloured pattern's underlying space.
  private colourComponents(operator: string, values: ReadonlyArray<PdfDirectObject>): string | undefined {
    const current = operator === 'sc' || operator === 'scn' ? this.state.fill : this.state.stroke;
    const named = values.at(-1)?.kind === 'name';
    const numbers = named ? values.slice(0, -1) : values;
    const read = (value: PdfObject | undefined): PdfObject | undefined => (value?.kind === 'stream' ? value : this.quietly(value));
    let space = current.space;
    if (isPatternSpace(current)) {
      if (!named || operator === 'sc' || operator === 'SC') {
        return 'a Pattern space set by SC or sc, or without a pattern name';
      }
      if (numbers.length === 0) {
        return undefined;
      }
      space = current.space?.kind === 'array' ? read(current.space.items[1]) : undefined;
    } else if (named || numbers.some(value => value.kind === 'name')) {
      return 'a name operand outside a Pattern space';
    }
    // The ranges are made only for as many operands as the space has components, so that they cost no more than the operands.
    const ranges = componentCount(read, space) === numbers.length ? componentRanges(read, space) : undefined;
    const indexed = colorSpaceFamily(read, space) === 'Indexed';
    const accepted =
      ranges !== undefined &&
      numbers.every((value, index) => {
        const number = numberOf(value);
        return number !== undefined && number >= (ranges[index * 2] ?? 0) && number <= (ranges[index * 2 + 1] ?? 0) && (!indexed || value.kind === 'integer');
      });
    return accepted ? undefined : 'colour components outside their space';
  }

  // Content renderers draw differently, reported to a handler that asks for it.
  private ambiguity(detail: string): void {
    this.noted++;
    stopAt(this.handlers.ambiguous?.(detail));
  }

  private chained(parent: ResourceChain, resources: PdfDictionaryEntries | undefined): ResourceChain {
    const key = resources ?? NO_RESOURCES;
    const kept = this.chains.get(parent)?.get(key);
    if (kept !== undefined) {
      return kept;
    }
    if (this.builtChains >= MAX_KEPT_RESOURCE_CHAINS) {
      if (this.resourceChains === 'bounded') {
        this.chains = new WeakMap();
        this.builtChains = 0;
      } else {
        currentMeter().charge(RESOURCE_CHAIN_BYTES + (parent.length + 1) * RESOURCE_CHAIN_ENTRY_BYTES);
      }
    }
    let extended = this.chains.get(parent);
    if (extended === undefined) {
      extended = new WeakMap();
      this.chains.set(parent, extended);
    }
    const chain = [...parent, resources];
    extended.set(key, chain);
    this.builtChains++;
    return chain;
  }

  // 7.3.7: no two entries of a dictionary "should have the same key"; Ghostscript 10.05.1 reads the first of them, MuPDF 1.25.1, Poppler 25.03 and this the last. Reported once a dictionary, for a handler that asks.
  repeatedKeys(object: PdfObject | undefined): void {
    if (this.handlers.ambiguous === undefined) {
      return;
    }
    const entries = object?.kind === 'dictionary' ? object.entries : object?.kind === 'stream' ? object.dictionary : undefined;
    if (entries !== undefined && repeatsKeys(entries) && !this.repeatedReported.has(entries)) {
      this.repeatedReported.add(entries);
      this.ambiguity('a dictionary repeats a key, which renderers read differently');
    }
  }

  // 7.7.3.3, Table 30: the Type of a page object "shall be Page"; Ghostscript 10.05.1 finds no page in a leaf of the page tree without it. Reported for a handler that asks.
  pageType(page: PdfObject | undefined): void {
    const type = dictionaryOf(page)?.get(TYPE);
    if (this.handlers.ambiguous !== undefined && !(type?.kind === 'name' && latin1(type.bytes) === 'Page')) {
      this.ambiguity('the page object has no Type of Page');
    }
  }

  // 7.7.3.4 inherits Resources from the nodes the page tree reaches the page through, and a null entry is an absent one (7.3.7); MuPDF 1.25.1 inherits along the Parent entries instead, and Ghostscript 10.05.1 and MuPDF read a Resources entry that is null or names no object as resources of their own. Reported for a handler that asks, for a page or a node above it whose Parent is not the node that holds it or whose Resources entry is null or not a dictionary.
  inheritance(nodes: ReadonlyArray<PdfReference>, read: ReadonlyArray<PdfObject | undefined>): void {
    if (this.handlers.ambiguous === undefined) {
      return;
    }
    for (const index of nodes.keys()) {
      const node = dictionaryOf(read[index]);
      const resources = node?.get(RESOURCES);
      const parent = node?.get(PARENT);
      const above = nodes[index + 1];
      const held = above === undefined ? parent === undefined : parent?.kind === 'reference' && parent.objectNumber === above.objectNumber;
      const nullResources = node !== undefined && storesNull(node, RESOURCES);
      if (!held || nullResources || (resources !== undefined && this.quietly(resources)?.kind !== 'dictionary')) {
        this.ambiguity(
          'the page or a page tree node above it has a Parent that is not the node holding it, or a Resources entry that is null or not a dictionary',
        );
        return;
      }
    }
  }

  // 7.8.2 joins a page's content streams; MuPDF 1.25.1 and Poppler 25.03 carry a comment the end of one stream leaves open into the next, where Ghostscript 10.05.1 and this end it.
  commentsAcrossStreams(streams: ReadonlyArray<StreamBytes>): void {
    for (const [index, stream] of streams.entries()) {
      if (index === streams.length - 1) {
        break;
      }
      // The last line is read backwards from the end, so that data in a source read in pages is read from its last page back only to the page where that line starts.
      const bytes = byteView(stream);
      for (let position = bytes.length - 1; position >= 0; position--) {
        const byte = byteAt(bytes, position);
        if (byte === 0x0a || byte === 0x0d) {
          break;
        }
        if (byte === 0x25) {
          this.ambiguity(`content stream ${String(index)} ends in a comment that renderers carry into the next`);
          break;
        }
      }
    }
  }

  // An object read only to compare readings for a handler that asks: one that cannot be read is undefined here and reported where content uses it.
  quietly(value: PdfDirectObject | undefined): PdfObject | undefined {
    this.follow(value);
    try {
      return this.document.objects.deref(value);
    } catch (error: unknown) {
      if (!unreadable(error)) {
        throw error;
      }
      this.noted++;
      return undefined;
    }
  }

  // A stream where a dictionary is required: this reads its dictionary, as MuPDF 1.25.1 does, where Ghostscript 10.05.1 or Poppler 25.03 ignore it.
  dictionaryExpected(value: PdfObject | undefined, where: string, what: string): void {
    if (value?.kind === 'stream') {
      this.ambiguity(`${where}: ${what} is a stream where a dictionary is required`);
    }
  }

  // A graphics state parameter dictionary with an entry Ghostscript refuses, which it drops whole, where another entry or a refused alpha constant is applied here; read once a dictionary, only for a handler that asks, and without reporting what cannot be read, which the entries' own readers report.
  private checkParameters(parameters: PdfDictionaryEntries, where: string): void {
    if (this.handlers.ambiguous === undefined) {
      return;
    }
    let refused = this.refusedParameters.get(parameters);
    if (refused === undefined) {
      const read = (value: PdfDirectObject | undefined): PdfObject | undefined => this.quietly(value);
      // 7.3.7 reads a null value as an absent entry; Ghostscript refuses it, as it refuses a reference to an object that does not exist.
      let bad = nullEntriesOf(parameters) > 0;
      let applied = false;
      for (const [key, value] of parameters.entries()) {
        const name = latin1(key);
        const check = PARAMETER_CHECKS.get(name);
        if (check === undefined) {
          continue;
        }
        if (check(read(value), read)) {
          applied = true;
        } else {
          bad = true;
          applied ||= name === 'ca' || name === 'CA';
        }
      }
      refused = bad && applied;
      this.refusedParameters.set(parameters, refused);
    }
    if (refused) {
      this.ambiguity(`${where}: a graphics state parameter dictionary has an entry Ghostscript refuses, which drops the whole dictionary there`);
    }
  }

  // Table 89: an image mask's BitsPerComponent "is optional, but if specified, its value shall be 1"; Ghostscript paints the samples of another as an image.
  private maskBits(where: string, bits: PdfObject | undefined): void {
    if (bits !== undefined && numberOf(bits) !== 1) {
      this.ambiguity(`${where}: an image mask has BitsPerComponent other than 1`);
    }
  }

  private emitPaint(kind: PaintKind, colorSpaces: ReadonlyArray<ColorSpaceUse>, scope: Scope, hidden: Hiding = this.hiddenIn(scope), shape?: DrawShape): void {
    this.emitSpaces(
      kind,
      colorSpaces,
      colorSpaces.map((_, index) => index),
      scope,
      hidden,
      this.state,
      undefined,
      shape,
    );
  }

  // `marking` lists the operation's own spaces that mark the page directly; a space that paints a tiling pattern's cell marks it only through the cell's paints, which count for themselves.
  private emitSpaces(
    kind: PaintKind,
    colorSpaces: ReadonlyArray<ColorSpaceUse>,
    spaceOf: ReadonlyArray<number>,
    scope: Scope,
    hidden: Hiding,
    state: GraphicsState = this.state,
    marking: ReadonlyArray<number> = spaceOf,
    shape?: DrawShape,
    font?: FontModel,
    shadingOverprint?: PaintEvent['shadingOverprint'],
  ): void {
    if (this.counters.length > 0 && kind !== 'clip' && colorSpaces.length > 0 && marking.length > 0) {
      const seen = hidden === false && marking.some(owner => alphaOf(kind, state, owner) > 0);
      for (const counter of this.counters) {
        counter.paints++;
        if (hidden === false) {
          counter.visible++;
        }
        if (seen) {
          counter.seen++;
        }
      }
    }
    if (this.memo !== undefined) {
      this.shallowest = Math.min(this.shallowest ?? Infinity, scope.context.sources.length);
      if (!finiteMatrix(state.ctm)) {
        this.unplacedPaints++;
      }
      // Table 113: the paints of a d1 glyph procedure are in the colour of the text, so a consumer reads the fill and stroke colours of the state rather than the operation's own spaces.
      this.countEditedColourEntries(scope.context.colour === 'd1-glyph' ? [...colorSpaces, state.fill, state.stroke] : colorSpaces);
    }
    const event: PaintEvent = {
      kind,
      colorSpaces,
      resources: scope.resources,
      resourceChain: scope.resourceChain,
      spaceOf,
      state,
      context: scope.context,
      markedContent: this.markedContent,
      sequence: this.sequence++,
      hidden: hidden !== false,
      contested: hidden === 'contested',
      ...(this.recording ? { optionalContentValues: scope.optionalContentValues } : null),
      ...(shadingOverprint === undefined ? null : { shadingOverprint }),
    };
    let control: InterpretControl;
    try {
      control = this.handlers.paint?.(event, font, shape);
    } catch (error: unknown) {
      if (unreadable(error)) {
        this.failedCallouts++;
      }
      throw error;
    }
    stopAt(control);
    if (shape !== undefined) {
      stopAt(this.draw?.({ kind: 'paint', event, shape, sequence: this.drawSequence++ }));
    }
  }

  private paintWith(
    kind: PaintKind,
    first: ColorSpaceUse | undefined,
    second: ColorSpaceUse | undefined,
    step: Step,
    hidden: Hiding = this.hiddenIn(step.scope),
    shape?: DrawShape,
    font?: FontModel,
  ): void {
    if (first !== undefined && (isPatternSpace(first) || (second !== undefined && isPatternSpace(second)))) {
      this.paintWithPatterns(kind, second === undefined ? [first] : [first, second], step, hidden, shape, font);
      return;
    }
    const transfer = this.takeShadingTransfer();
    const unseen = this.handlers.paint === undefined && this.counters.length === 0;
    if (unseen && (this.draw === undefined || shape === undefined)) {
      return;
    }
    const sequence = this.sequence;
    const state = transfer === undefined ? this.state : { ...this.state, transfer };
    if (first === undefined) {
      this.emitSpaces(kind, [], [], step.scope, hidden, state, undefined, shape, font);
    } else if (second === undefined) {
      this.emitSpaces(kind, [first], [0], step.scope, hidden, state, undefined, shape, font);
    } else {
      this.emitSpaces(kind, [first, second], [0, 1], step.scope, hidden, state, undefined, shape, font);
    }
    // A paint only the draw handler sees takes no number in the sequence the other handlers share.
    if (unseen) {
      this.sequence = sequence;
    }
  }

  // A paint in colours that may be patterns: the event lists the spaces patterns paint in, and each tiling pattern's cell is drawn after it, hidden with the paint.
  private paintWithPatterns(
    kind: PaintKind,
    uses: ReadonlyArray<ColorSpaceUse>,
    step: Step,
    hidden: Hiding,
    shape: DrawShape | undefined,
    font: FontModel | undefined,
  ): void {
    const spaces: Array<ColorSpaceUse> = [...uses];
    const spaceOf = uses.map((_, index) => index);
    const cells: Array<(paint: number, drawn: number | undefined) => void> = [];
    const marking: Array<number> = [];
    const overprints: Array<OverprintReading | undefined> = [];
    for (const [index, use] of uses.entries()) {
      const queued = cells.length;
      const painted = isPatternSpace(use)
        ? this.pattern(step, { use, cells, overprints, group: this.cellGroup(kind, index), hidden, space: index, alpha: ownAlpha(kind, this.state, index) })
        : undefined;
      if (painted !== undefined) {
        spaces.push(painted);
        spaceOf.push(index);
      }
      // 8.7.3.1: a tiling pattern paints by replicating its cell, so what the cell paints is what the operation marks.
      if (cells.length === queued) {
        marking.push(index);
      }
    }
    const paint = this.sequence;
    const drawn = shape === undefined || this.draw === undefined ? undefined : this.drawSequence;
    const transfer = this.takeShadingTransfer();
    const state = transfer === undefined ? this.state : { ...this.state, transfer };
    this.emitSpaces(kind, spaces, spaceOf, step.scope, hidden, state, marking, shape, font, this.shadingOverprint(kind, overprints));
    // 8.7.3.1: a cell runs at the pattern matrix, so a cell replicated over an area under a matrix that is not finite is told apart from any other only here.
    const unplaced = finiteMatrix(this.state.ctm) ? 0 : 1;
    for (const cell of cells) {
      this.unplacedCells += unplaced;
      try {
        cell(paint, drawn);
      } finally {
        this.unplacedCells -= unplaced;
      }
    }
  }

  // 8.7.4.1, Table 76: the overprint parameters a shading pattern's ExtGState sets are in effect while the pattern paints the space it is the colour of, the stroking flag OP where that space is stroked and op elsewhere (8.4.5, Table 58), and the paint's own where it sets none.
  private shadingOverprint(kind: PaintKind, overprints: ReadonlyArray<OverprintReading | undefined>): PaintEvent['shadingOverprint'] {
    if (overprints.length === 0) {
      return undefined;
    }
    const { state } = this;
    return Array.from(overprints, (reading, index) => {
      if (reading === undefined) {
        return undefined;
      }
      const stroked = strokes(kind, state, index);
      const flag = stroked ? reading.stroke : reading.fill;
      return { overprint: flag ?? (stroked ? state.strokeOverprint : state.fillOverprint), mode: reading.mode ?? state.overprintMode };
    });
  }

  private takeShadingTransfer(): PdfDirectObject | undefined {
    const transfer = this.shadingTransfer;
    this.shadingTransfer = undefined;
    return transfer;
  }

  // 11.6.7: a tiling pattern's cell is "implicitly enclosed in a non-isolated transparency group", whose result the paint composites "subject to the values of the graphics state parameters in effect at the time": the alpha constant of the paint's fill or stroke, its blend mode and its soft mask.
  private cellGroup(kind: PaintKind, index: number): GroupCompositing {
    const { blendMode, softMask, group, transfer } = this.state;
    return {
      alpha: alphaOf(kind, this.state, index),
      blendMode: group.blendMode === 'Normal' ? blendMode : group.blendMode,
      softMasked: group.softMasked || softMask !== undefined,
      transfer: transfer ?? group.transfer,
    };
  }

  // The space a pattern paints in, when it has one of its own; a tiling pattern's cell is queued to be drawn after the paint, composited as `group`, and a transfer function a shading pattern sets is kept for the paint in `shadingTransfer`, and the overprint parameters it sets for the space in `overprints`.
  private pattern(
    step: Step,
    {
      use,
      cells,
      overprints,
      group,
      hidden,
      space,
      alpha,
    }: {
      use: ColorSpaceUse;
      cells: Array<(paint: number, drawn: number | undefined) => void>;
      /** The overprint parameters a shading pattern's ExtGState sets, at the index of the space it is the colour of, under `overprint: 'read'`. */
      overprints: Array<OverprintReading | undefined>;
      group: GroupCompositing;
      hidden: Hiding;
      space: number;
      /** The alpha constant of the paint's fill or stroke, before the enclosing groups' is applied. */
      alpha: number;
    },
  ): ColorSpaceUse | undefined {
    const value = use.pattern?.value;
    const dictionary = dictionaryOf(value);
    const type = numberOf(this.deref(dictionary?.get(PATTERN_TYPE)));
    // 8.7.4.1: a shading pattern (type 2) paints its shading, in the shading's ColorSpace; Table 76: its ExtGState holds "graphics state parameters to be put into effect temporarily while the shading pattern is painted". A transfer function it resets keeps the paint's, which a reader that ignores the entry applies.
    if (type === 2) {
      const parameters = dictionaryOf(this.deref(dictionary?.get(EXT_G_STATE)));
      const transfer = parameters === undefined ? 'absent' : this.transferOf(parameters);
      if (transfer !== 'absent' && transfer !== undefined) {
        this.shadingTransfer ??= transfer;
      }
      // Table 76 puts the ExtGState's OP, op and OPM into effect too, for this space only.
      if (parameters !== undefined && this.readsOverprint) {
        const overprint = this.overprintParameters(parameters);
        if (overprint.stroke !== undefined || overprint.fill !== undefined || overprint.mode !== undefined) {
          overprints[space] = overprint;
        }
      }
      const shading = dictionaryOf(this.deref(dictionary?.get(SHADING)));
      return shading === undefined ? undefined : this.imageUse(shading.get(COLOR_SPACE));
    }
    if (type !== 1 || value?.kind !== 'stream') {
      return undefined;
    }
    // 8.7.3.3: an uncoloured pattern (PaintType 2) is painted in the Pattern space's underlying space, with the colour scn gave.
    const paintType = this.deref(value.dictionary.get(PAINT_TYPE));
    // Table 75: PaintType is an integer; Poppler 25.03 reads 2.0 as a coloured pattern.
    if (paintType !== undefined && paintType.kind !== 'integer') {
      this.ambiguity(`${step.where}: a tiling pattern's PaintType is not an integer`);
    }
    const uncoloured = numberOf(paintType) === 2;
    const underlying = use.space?.kind === 'array' ? use.space.items[1] : undefined;
    // An underlying space that is an indirect object keeps its reference, as a ColorSpace resource does, so that what is kept for the space is found again when it is parsed again.
    const base: ColorSpaceUse | undefined = !uncoloured
      ? undefined
      : underlying?.kind === 'reference'
        ? { ...this.imageUse(underlying), components: use.components, reference: underlying, revision: this.document.objects.objectRevision }
        : { ...this.imageUse(underlying), components: use.components };
    const parent = use.pattern;
    if (parent !== undefined) {
      cells.push((paint, drawn) => {
        this.counted({ paint, space }, () => {
          this.tilingCell(step, { value: parent.reference ?? value, stream: value, base, parent, group, hidden, drawn, space, alpha });
        });
      });
    }
    return base;
  }

  // 8.7.3.1: the cell is painted after the reader "Installs the graphics state that was in effect at the beginning of the pattern’s parent content stream, with the current transformation matrix altered by the pattern matrix"; 11.6.7: "those parameters related to transparency (blend mode, soft mask, and alpha constant) shall be initialized to their standard default values".
  // The cell keeps the parent stream's transfer function as 8.7.3.1 installs it, and `group` carries the paint's (11.7.5.2).
  private tilingCell(
    step: Step,
    {
      value,
      stream,
      base,
      parent,
      group,
      hidden,
      drawn,
      space,
      alpha,
    }: {
      value: PdfObject;
      stream: PdfStream;
      base: ColorSpaceUse | undefined;
      parent: PatternUse;
      group: GroupCompositing;
      hidden: Hiding;
      drawn: number | undefined;
      space: number;
      alpha: number;
    },
  ): void {
    const initial: GraphicsState = { ...parent.parentState, fillAlpha: 1, strokeAlpha: 1, blendMode: 'Normal', softMask: undefined, group };
    const ctm = multiply(this.matrixOf(stream.dictionary.get(MATRIX)) ?? IDENTITY, initial.ctm);
    // A renderer draws the cell once and repeats it, so the cell is clipped by its BBox, which Table 75 says "shall be used to clip the pattern cell", and by no clip of the parent stream, whose space is not the cell's; the paint's own clip bounds where the cell is repeated.
    const box = this.draw === undefined ? undefined : this.rectangleOf(stream.dictionary.get(BBOX));
    const boxClip = box === undefined ? undefined : this.boxClip(box, ctm, undefined);
    const drawClip = this.draw === undefined ? initial.drawClip : boxClip;
    const state: GraphicsState = base === undefined ? { ...initial, ctm, drawClip } : { ...initial, ctm, drawClip, fill: base, stroke: base };
    const reference = value.kind === 'reference' ? value : undefined;
    const source: ContentSource = { kind: 'tiling-pattern', reference, coloured: base === undefined };
    const colour = base === undefined ? parent.parentColour : 'uncoloured-pattern';
    // A cell that a hidden paint would draw is hidden whole, and a reader need not run it.
    const scope = this.childScope(step.scope, { stream, reference, source, colour, state, hidden, skippable: step.scope.skippable || hidden !== false });
    const data = this.decoded(stream, step.where, undefined, reference);
    if (data !== undefined) {
      this.drawnBetween(
        () => ({ kind: 'begin-tiling', pattern: stream, reference, paint: drawn, space, alpha, coloured: base === undefined, state, hidden: hidden !== false }),
        'end-tiling',
        () => {
          this.nested(step.where, { value: reference, data, scope, markedContent: 'inherit', boxClip });
        },
      );
    }
  }

  // The numbers of an array of `length` items, as many as the format gives it; an array of another length is refused with its items unread, so that a stream or space used again and again costs no more for a long one.
  private numbers(value: PdfDirectObject | undefined, length: number): Array<number> | undefined {
    try {
      const array = this.document.objects.deref(value);
      return array?.kind === 'array' && array.items.length === length ? numbersOf(this.document, array) : undefined;
    } catch (error: unknown) {
      if (!unreadable(error)) {
        throw error;
      }
      this.warn('content-unreadable', `an object cannot be read: ${error.message}`, true, error.reason);
      return undefined;
    }
  }

  // 11.6.6: a group XObject is a form whose Group dictionary has the subtype Transparency (Table 147, S).
  private isTransparencyGroup(stream: PdfStream, where: string): boolean {
    const value = this.deref(stream.dictionary.get(GROUP));
    this.dictionaryExpected(value, where, 'the Group of a form');
    const group = dictionaryOf(value);
    const subtype = this.deref(group?.get(MASK_SUBTYPE));
    return subtype?.kind === 'name' && latin1(subtype.bytes) === latin1(TRANSPARENCY);
  }

  private matrixOf(value: PdfDirectObject | undefined): Matrix | undefined {
    const [a, b, c, d, e, f] = this.numbers(value, 6) ?? [];
    if (a === undefined || b === undefined || c === undefined || d === undefined || e === undefined || f === undefined) {
      return undefined;
    }
    return [a, b, c, d, e, f];
  }

  private rectangleOf(value: PdfDirectObject | undefined): readonly [number, number, number, number] | undefined {
    const [x1, y1, x2, y2] = this.numbers(value, 4) ?? [];
    if (x1 === undefined || y1 === undefined || x2 === undefined || y2 === undefined) {
      return undefined;
    }
    // 7.9.5: a rectangle gives "a pair of diagonally opposite corners", which readers normalise.
    return [Math.min(x1, x2), Math.min(y1, y2), Math.max(x1, x2), Math.max(y1, y2)];
  }

  // `reference`, when given, is the indirect object `stream` was read from with no callback since, so that it still resolves to `stream`. A stream decoded a second time under a reference keeps its content for later draws, so a page that draws each form once holds and charges what it would without this. Kept content never exceeds maxContentBytes: each entry is run next, since only a stream already being drawn is refused, and `run` counts every run's bytes against that limit. A draw that reads kept content charges maxProcessedBytes what the decode that kept it charged for the stream's data and each filter's output, so that budget bounds the content interpreted across pages and calls as it does when every draw decodes; only the objects Filter and DecodeParms name are not read again, so where the document's cache is too small to keep them, neither they nor the objects it would drop to make room for them, such as the form's own dictionary, are parsed and charged again. Since those draws do not read them, the cache can also drop them sooner, and a later read of one then parses and charges it again.
  // `origin` is the indirect object `stream` was read from, whether or not its content may be kept, so that a read of a stream an edit set or added is counted.
  private decoded(stream: PdfStream, where: string, reference?: PdfReference, origin: PdfReference | undefined = reference): StreamBytes | undefined {
    if (origin !== undefined && this.document.objects.changes.has(origin.objectNumber)) {
      this.editedReads++;
    }
    if (this.document.objects.objectRevision !== this.keptRevision) {
      this.keptRevision = this.document.objects.objectRevision;
      this.decodedOnce = new Set();
      this.keptContent = new Map();
      this.keptBytes = 0;
      this.holdKept();
    }
    // An edited or added object's stream data can be an array its caller keeps and changes, which changes what the document reads (see `LoadedDocument.set`), so it is decoded on every draw. A stream read from the input is kept, since docs/editing.md says that a change to the input made during a call may not be seen until the next call.
    const key = reference === undefined || this.document.objects.changes.has(reference.objectNumber) ? undefined : referenceKey(reference);
    const kept = key === undefined ? undefined : this.keptContent.get(key);
    if (kept !== undefined) {
      currentMeter().charge(kept.charged);
      return kept.data;
    }
    // A stream being drawn already is decoded for a draw that `nested` refuses, so its content is not kept.
    const keeping = key !== undefined && !this.active.has(key) && this.decodedOnce.has(key);
    const meter = currentMeter();
    let charged = 0;
    const counted: WorkMeter = {
      get remaining(): number {
        return meter.remaining;
      },
      charge: (steps: number): void => {
        charged += steps;
        meter.charge(steps);
      },
      refuse: (): never => meter.refuse(),
      poll: (): void => {
        meter.poll();
      },
      pollWhenDue: (pending?: number): void => {
        meter.pollWhenDue(pending);
      },
    };
    const data = decodedBytesOrError(this.document, stream, keeping ? counted : meter);
    if (!unreadable(data)) {
      if (keeping) {
        if (this.maxKeptContentBytes === undefined || this.keptBytes + data.byteLength <= this.maxKeptContentBytes) {
          this.holdKept(data.byteLength);
          this.keptContent.set(key, { data, charged });
          this.keptBytes += data.byteLength;
        }
      } else if (key !== undefined && !this.active.has(key) && this.decodedOnce.size < this.maxKeptContentRecords) {
        this.holdKept(KEPT_CONTENT_RECORD_BYTES);
        this.decodedOnce.add(key);
      }
      return data;
    }
    this.warn('content-unreadable', `${where}: the stream cannot be read: ${data.message}`, true, data.reason);
    return undefined;
  }

  // 7.8.3: a stream's own Resources, or, for forms and Type 3 fonts written without one, "the resource dictionary of the page on which they are used".
  private childScope(
    parent: Scope,
    {
      stream,
      reference,
      source,
      colour,
      state,
      resources = stream.dictionary.get(RESOURCES),
      holder,
      hidden,
      skippable,
      optionalContentValue,
    }: {
      stream: PdfStream;
      reference: PdfReference | undefined;
      source: ContentSource;
      colour: ColourUse;
      state: GraphicsState;
      resources?: PdfDirectObject | undefined;
      /** The key of the object holding a direct resource dictionary, when it is not the stream itself. */
      holder?: string;
      hidden: Hiding;
      skippable: boolean;
      /** The OC entry of the form or annotation drawn, which the stream's paints are under besides those of its parent. */
      optionalContentValue?: PdfDirectObject | undefined;
    },
  ): Scope {
    const resolved = this.deref(resources);
    const own = resolved === undefined || resolved.kind === 'null' ? undefined : dictionaryOf(resolved);
    this.dictionaryExpected(resolved, `${source.kind} ${reference === undefined ? parent.owner : referenceKey(reference)}`, 'its Resources');
    const key = reference === undefined ? parent.owner : referenceKey(reference);
    let owner = holder ?? key;
    if (own === undefined) {
      ({ owner } = this.page);
    } else if (resources?.kind === 'reference') {
      owner = referenceKey(resources);
    }
    const current = own ?? this.page.resources;
    const sources = [...parent.context.sources, source];
    this.memo?.extend(parent.context.sources, sources);
    return {
      resources: current,
      resourceChain: this.chained(parent.resourceChain, current),
      inherited: own ?? (source.kind === 'tiling-pattern' ? undefined : parent.inherited),
      owner,
      context: { sources, colour },
      label: () => `${source.kind} ${key}`,
      initial: state,
      pageText: parent.pageText && source.kind !== 'type3-glyph',
      hidden,
      skippable,
      optionalContentValues: optionalContentValue === undefined ? parent.optionalContentValues : [...parent.optionalContentValues, optionalContentValue],
    };
  }

  // Interprets a stream inside the current one, with its own graphics state stack, and restores everything the stream could change.
  private nested(where: string, { value, data, scope, markedContent, boxClip }: Nested): void {
    const key = value?.kind === 'reference' ? referenceKey(value) : undefined;
    if (key !== undefined && this.active.has(key)) {
      this.warn('content-cycle', `${where}: ${scope.label(0)} is already being drawn`, true);
      return;
    }
    const limit = Math.min(this.document.maxNesting, MAX_CONTENT_DEPTH);
    if (this.depth >= limit) {
      const depthReason = this.document.maxNesting <= MAX_CONTENT_DEPTH ? 'max-nesting' : 'content-stream-depth';
      throw new ResourceLimitError(depthReason, `content streams nest deeper than ${String(limit)}`);
    }
    // The stream's BBox node, and every node the stream makes, are dropped when it ends.
    const { clipNodes, clipMarks, clipPathBytes, clipByteMarks, clipPoints, clipPointMarks, pendingClipGlyphs, pendingClipFontBytes } = this;
    if (boxClip !== undefined) {
      this.keepClipNode(boxClip);
    }
    const saved = {
      state: this.state,
      stack: this.stack,
      textMatrix: this.textMatrix,
      lineMatrix: this.lineMatrix,
      positionKnown: this.positionKnown,
      textClip: this.textClip,
      textClipLost: this.textClipLost,
      path: this.path,
      pendingClip: this.pendingClip,
      compatibility: this.compatibility,
      markedContent: this.markedContent,
      markedFloor: this.markedFloor,
      ignored: this.ignored,
      textObject: this.textObject,
      rawPath: this.rawPath,
      recorded: this.recorded,
      clipGlyphs: this.clipGlyphs,
      clipFonts: this.clipFonts,
      enclosing: this.enclosing,
    };
    this.enclosing = this.state;
    this.rawPath = undefined;
    this.recorded = undefined;
    this.textClipLost = false;
    this.clipGlyphs = undefined;
    this.clipFonts = undefined;
    this.ignored = {};
    this.textObject = undefined;
    // A stream's initial arrays and font come from its enclosing states or from the shared defaults.
    // Its current state holds its own references as it replaces them or saves them with q.
    this.state = scope.initial;
    this.addStateHolds(this.state);
    this.stack = [];
    this.clipMarks = [];
    this.clipByteMarks = [];
    this.clipPointMarks = [];
    this.path = undefined;
    this.pendingClip = undefined;
    this.compatibility = 0;
    if (markedContent === 'fresh') {
      this.markedContent = [];
    }
    this.markedFloor = this.markedContent.length;
    const activeStreams = this.activeStreams;
    if (key !== undefined) {
      this.active.add(key);
      if (this.memo !== undefined) {
        this.activeStreams = this.memo.active(activeStreams, key);
      }
    }
    this.depth++;
    try {
      this.run([data], scope, boxClip);
      this.dropStreamMasks();
      if (this.markedContent.length > this.markedFloor) {
        this.warn(
          'marked-content-unbalanced',
          `${scope.label(0)}: ${String(this.markedContent.length - this.markedFloor)} marked-content sequences are not closed by EMC`,
          false,
        );
      }
    } finally {
      this.removeStreamHolds();
      ({
        state: this.state,
        stack: this.stack,
        textMatrix: this.textMatrix,
        lineMatrix: this.lineMatrix,
        positionKnown: this.positionKnown,
        textClip: this.textClip,
        textClipLost: this.textClipLost,
      } = saved);
      ({
        path: this.path,
        pendingClip: this.pendingClip,
        compatibility: this.compatibility,
        markedContent: this.markedContent,
        markedFloor: this.markedFloor,
        ignored: this.ignored,
        textObject: this.textObject,
      } = saved);
      ({ rawPath: this.rawPath, recorded: this.recorded, clipGlyphs: this.clipGlyphs, clipFonts: this.clipFonts, enclosing: this.enclosing } = saved);
      this.clipNodes = clipNodes;
      this.clipMarks = clipMarks;
      this.clipPathBytes = clipPathBytes;
      this.clipByteMarks = clipByteMarks;
      this.clipPoints = clipPoints;
      this.clipPointMarks = clipPointMarks;
      this.pendingClipGlyphs = pendingClipGlyphs;
      this.pendingClipFontBytes = pendingClipFontBytes;
      this.holdClips();
      if (key !== undefined) {
        this.active.delete(key);
      }
      this.activeStreams = activeStreams;
      this.depth--;
    }
  }

  // 8.10.1: Do saves the graphics state, "Concatenates the matrix from the form dictionary’s Matrix entry with the current transformation matrix (CTM)", "Clips according to the form dictionary’s BBox entry", paints the content and restores the state.
  drawForm(
    where: string,
    {
      value,
      stream,
      parentScope,
      drawing,
      decoded,
    }: {
      value: PdfDirectObject | undefined;
      stream: PdfStream;
      parentScope: Scope;
      drawing: FormDrawing;
      /** The stream's data, when the caller has decoded it already. */
      decoded?: StreamBytes | undefined;
    },
  ): void {
    const { base, source } = drawing;
    const ctm = multiply(this.matrixOf(stream.dictionary.get(MATRIX)) ?? IDENTITY, base.ctm);
    const box = this.rectangleOf(stream.dictionary.get(BBOX));
    const clip = box === undefined || this.handlers.cover === undefined ? base.clip : base.clip.intersect(rectanglePath(box, ctm), 'nonzero');
    const group = this.isTransparencyGroup(stream, where);
    let state: GraphicsState = group ? enterGroup({ ...base, ctm, clip }) : { ...base, ctm, clip };
    let boxClip: DrawClip | undefined;
    if (this.draw !== undefined && box !== undefined) {
      boxClip = this.boxClip(box, ctm, base.drawClip);
      state = { ...state, drawClip: boxClip };
    }
    const reference = value?.kind === 'reference' ? value : undefined;
    const parent: Scope = { ...parentScope, context: { sources: drawing.parent, colour: drawing.colour } };
    const scope = this.childScope(parent, {
      stream,
      reference,
      source,
      colour: drawing.colour,
      state,
      hidden: drawing.hidden,
      skippable: drawing.skippable,
      optionalContentValue: drawing.optionalContentValue,
    });
    const data = decoded ?? this.decoded(stream, where, reference);
    const run = (): void => {
      if (data !== undefined) {
        this.nested(where, { value, data, scope, markedContent: drawing.markedContent, boxClip });
      }
    };
    // A soft mask's group is reported by the soft mask's events, which enclose nothing when its content cannot be decoded.
    if (drawing.mask !== undefined) {
      const { mask, clip: maskClip } = drawing.mask;
      this.drawnBetween(
        () => ({ kind: 'begin-soft-mask', mask, form: stream, state, clip: maskClip }),
        'end-soft-mask',
        run,
        sequence => {
          this.maskBegins.set(mask, sequence);
        },
      );
      return;
    }
    if (data === undefined) {
      return;
    }
    if (!group) {
      run();
      return;
    }
    this.drawnBetween(
      () => {
        const attributes = dictionaryOf(this.deref(stream.dictionary.get(GROUP)));
        const flag = (key: Uint8Array): boolean => {
          const entry = this.deref(attributes?.get(key));
          return entry?.kind === 'boolean' && entry.value;
        };
        return {
          kind: 'begin-group',
          form: stream,
          reference,
          isolated: flag(ISOLATED),
          knockout: flag(KNOCKOUT),
          alpha: base.fillAlpha,
          blendMode: base.blendMode,
          softMask: base.softMask,
          state,
          clip: base.drawClip,
          hidden: drawing.hidden !== false,
        };
      },
      'end-group',
      run,
    );
  }

  private graphics(operator: string, values: ReadonlyArray<PdfDirectObject>, step: Step): boolean {
    if (operator === 'q') {
      if (this.stack.length >= MAX_STATE_DEPTH) {
        throw new ResourceLimitError('graphics-state-depth', `graphics states nest deeper than ${String(MAX_STATE_DEPTH)}`);
      }
      this.addStateHolds(this.state);
      this.stack.push(this.state);
      if (this.draw !== undefined) {
        this.clipMarks.push(this.clipNodes);
        this.clipByteMarks.push(this.clipPathBytes);
        this.clipPointMarks.push(this.clipPoints);
      }
    }
    // 8.4.4, Table 57: Q restores "the most recently saved state"; an unbalanced Q has none to restore and is ignored, as renderers ignore it in a form or an annotation appearance, where MuPDF 1.25.1 resets the state elsewhere.
    else if (operator === 'Q') {
      const saved = this.stack.pop();
      if (saved === undefined && this.handlers.ambiguous !== undefined) {
        const kind = step.scope.context.sources.at(-1)?.kind;
        if (kind !== 'form' && kind !== 'annotation') {
          this.ambiguity(`${step.where}: Q has no saved state to restore`);
        }
      }
      // 8.4.2: Q restores "the entire graphics state to its former value", the soft mask among it (Table 52), so a mask that only the state Q discards holds is dropped: a mask enters a state only from the state before it or by gs, so a saved state deeper than the restored one cannot hold it.
      if (this.draw !== undefined && saved !== undefined && this.state.softMask !== saved.softMask) {
        try {
          this.dropMask(this.state.softMask);
        } catch (error: unknown) {
          this.removeStateHolds(saved);
          throw error;
        }
      }
      if (saved !== undefined) {
        this.removeStateHolds(this.state);
        this.state = saved;
      }
      // A mark is pushed with each state q saves for a draw handler, so an unbalanced Q finds none and drops no node.
      this.clipNodes = this.clipMarks.pop() ?? this.clipNodes;
      this.clipPathBytes = this.clipByteMarks.pop() ?? this.clipPathBytes;
      this.clipPoints = this.clipPointMarks.pop() ?? this.clipPoints;
      this.holdClips();
    } else if (operator === 'cm') {
      // 8.3.4: the operand matrix is premultiplied with the CTM.
      const matrix: Matrix = [number(values, 0), number(values, 1), number(values, 2), number(values, 3), number(values, 4), number(values, 5)];
      this.state = { ...this.state, ctm: multiply(matrix, this.state.ctm) };
    } else if (this.draw !== undefined && LINE_OPERATORS.has(operator)) {
      this.lineOperator(operator, values);
    } else if (operator === 'BX') {
      this.compatibility++;
    } else if (operator === 'EX') {
      this.compatibility = Math.max(0, this.compatibility - 1);
    } else {
      return false;
    }
    return true;
  }

  // 8.4.3, Table 57: w, J, j, M and d set the line parameters; a value VALUE_RULES refuses is ignored.
  private lineOperator(operator: string, values: ReadonlyArray<PdfDirectObject>): void {
    if (VALUE_RULES.get(operator)?.(values) !== true) {
      return;
    }
    const value = number(values, 0);
    const { line } = this.state;
    if (operator === 'w') {
      this.state = { ...this.state, line: { ...line, width: value } };
    } else if (operator === 'J') {
      this.state = { ...this.state, line: { ...line, cap: value } };
    } else if (operator === 'j') {
      this.state = { ...this.state, line: { ...line, join: value } };
    } else if (operator === 'M') {
      this.state = { ...this.state, line: { ...line, miterLimit: value } };
    } else {
      const [array] = values;
      if (array?.kind === 'array') {
        const dash = this.stateOperands.replace(line.dash, array.items.length, () => array.items.map(item => numberOf(item) ?? 0));
        this.state = { ...this.state, line: { ...line, dash, dashPhase: number(values, 1) } };
      }
    }
  }

  // Table 58: LW, LC, LJ, ML and D set the line parameters as w, J, j, M and d do; a value those operators would not take is ignored.
  private lineParameters(parameters: PdfDictionaryEntries, resource: PdfDirectObject | undefined): LineReading {
    const reading = {
      width: lineWidth(this.deref(parameters.get(LINE_WIDTH))),
      cap: lineStyle(this.deref(parameters.get(LINE_CAP))),
      join: lineStyle(this.deref(parameters.get(LINE_JOIN))),
      miterLimit: miterLimit(this.deref(parameters.get(MITER_LIMIT))),
      dash: this.dashParameters(parameters, resource),
    };
    this.applyLine(reading);
    return reading;
  }

  private applyLine({ width, cap, join, miterLimit: limit, dash }: LineReading): void {
    let { line } = this.state;
    if (width !== undefined || cap !== undefined || join !== undefined || limit !== undefined) {
      line = { ...line, width: width ?? line.width, cap: cap ?? line.cap, join: join ?? line.join, miterLimit: limit ?? line.miterLimit };
    }
    if (dash !== undefined) {
      this.stateOperands.release(line.dash);
      line = { ...line, ...dash };
    }
    if (line !== this.state.line) {
      this.state = { ...this.state, line };
    }
  }

  // A wholly direct pattern belongs to its parsed dictionary. Other patterns repeat their reads in order at each read of the dictionary so that edits, warnings and charges stay visible.
  private dashParameters(parameters: PdfDictionaryEntries, resource: PdfDirectObject | undefined): DashStyle | undefined {
    const known = this.dashes.get(parameters);
    if (known?.direct === true) {
      return known.style;
    }
    let direct = true;
    const read = (value: PdfDirectObject | undefined): PdfObject | undefined => {
      direct &&= value?.kind !== 'reference';
      return this.deref(value);
    };
    const entry = read(parameters.get(DASH));
    if (entry?.kind !== 'array' || !validDash(entry, read)) {
      return undefined;
    }
    const [lengths, phase] = entry.items.map(read);
    const items = lengths?.kind === 'array' ? lengths.items : [];
    const key = resource?.kind === 'reference' ? referenceKey(resource) : undefined;
    // A reparse or an edit can change the parsed identity. Share the saved array only as long as every number still agrees.
    const previous = (key === undefined ? known?.style.dash : this.referencedDashes.get(key)) ?? EMPTY_DASH;
    let converted: Array<number> | undefined;
    if (previous.length !== items.length) {
      this.countDashCopy(items.length);
      converted = [];
    }
    for (const [index, item] of items.entries()) {
      const length = numberOf(read(item)) ?? 0;
      if (converted === undefined && !Object.is(previous[index], length)) {
        this.countDashCopy(items.length);
        converted = previous.slice(0, index);
      }
      converted?.push(length);
    }
    const dash = converted === undefined ? previous : Object.freeze(converted);
    const style = { dash, dashPhase: numberOf(phase) ?? 0 };
    this.dashes.set(parameters, { style, direct });
    if (key !== undefined) {
      this.referencedDashes.set(key, dash);
    }
    return style;
  }

  // Takes the bytes of a copy of `length` dash values before it is made; a copy stays counted until the interpretation ends, since the call's map keeps one for each indirect ExtGState and a parsed inline one keeps its own for as long as the document holds the dictionary.
  private countDashCopy(length: number): void {
    if (this.held !== undefined) {
      const bytes = dashCopyHeldBytes(length);
      this.held.reserve(bytes);
      this.heldDashCopies += bytes;
    }
  }

  /** Gives back what the interpretation took through `held` and `kept`, when it ends. */
  releaseHeld(): void {
    this.held?.release(this.heldDashCopies + this.heldClipGlyphs);
    this.heldDashCopies = 0;
    this.heldClipGlyphs = 0;
    this.selections.releaseHeld();
    this.memo?.releaseHeld();
    this.heldKept.to(0);
    this.heldClips.to(0);
  }

  private textState(operator: string, values: ReadonlyArray<PdfDirectObject>, step: Step): boolean {
    const value = number(values, 0);
    if (operator === 'Tc') {
      this.state = { ...this.state, characterSpacing: value };
    } else if (operator === 'Tw') {
      this.state = { ...this.state, wordSpacing: value };
    } else if (operator === 'Tz') {
      this.state = { ...this.state, horizontalScaling: value / 100 };
    } else if (operator === 'TL') {
      this.state = { ...this.state, leading: value };
    } else if (operator === 'Tr') {
      if (isTextRenderingMode(value)) {
        this.state = { ...this.state, renderMode: value };
      } else {
        this.warn('bad-operands', `${step.where}: ${String(value)} is not a text rendering mode`, true);
      }
    } else if (operator === 'Ts') {
      this.state = { ...this.state, rise: value };
    } else if (operator === 'Tf') {
      this.leaveFont();
      const font = this.namedFont(step, nameBytes(values[0]));
      this.state = { ...this.state, font, fontSize: number(values, 1) };
    } else if (operator === 'gs') {
      this.graphicsStateParameters(step, nameBytes(values[0]));
    }
    // 9.4.1, Table 107: BT sets the text matrix and the text line matrix to the identity matrix.
    else if (operator === 'BT') {
      this.setLine(IDENTITY);
      this.textClip = false;
      this.textClipLost = false;
      this.pendingClipGlyphs -= this.clipGlyphs?.length ?? 0;
      this.pendingClipFontBytes -= this.clipFonts?.bytes ?? 0;
      this.holdClips();
      this.clipGlyphs = undefined;
      this.clipFonts = undefined;
      this.textObject = this.textObjects++;
    } else if (operator === 'ET') {
      this.endText(step.scope);
      this.textObject = undefined;
    } else if (operator === 'Td') {
      this.nextLine(value, number(values, 1));
    } else if (operator === 'TD') {
      // 9.4.2, Table 108: TD has the effect of −ty TL followed by tx ty Td.
      this.state = { ...this.state, leading: -number(values, 1) };
      this.nextLine(value, number(values, 1));
    } else if (operator === 'Tm') {
      this.setLine([value, number(values, 1), number(values, 2), number(values, 3), number(values, 4), number(values, 5)]);
    }
    // Table 108: T* "has the same effect as the code" 0 -Tl Td.
    else if (operator === 'T*') {
      this.nextLine(0, -this.state.leading);
    } else {
      return false;
    }
    return true;
  }

  // 9.3.6: "At the end of the text object, the accumulated glyph outlines, if any, shall be combined into a single path", and the clip becomes its intersection with the previous one; glyph outlines are not read, so the clip's shape becomes unknown.
  // For a draw handler the glyphs are kept, and become one clipping path; Type 3 glyphs are not among them, since "Only a value of 3 for text rendering mode shall have any effect on text displayed in a Type 3 font".
  // A string that could not be read adds no glyph that is known, though its outlines would clip, so the clip is marked `lost`.
  private endText(scope: Scope): void {
    this.positionKnown = true;
    if (this.textClip && this.handlers.cover !== undefined) {
      this.state = { ...this.state, clip: this.state.clip.intersectUnknown() };
    }
    const lost = this.textClipLost;
    this.textClip = false;
    this.textClipLost = false;
    if (this.clipGlyphs !== undefined || (lost && this.keepsLostTextClips)) {
      const glyphs = this.clipGlyphs ?? [];
      const fontBytes = this.clipFonts?.bytes ?? 0;
      this.pendingClipGlyphs -= glyphs.length;
      this.pendingClipFontBytes -= fontBytes;
      this.addDrawClip({ kind: 'glyphs', glyphs, lost, parent: this.state.drawClip }, scope, fontBytes);
      this.clipGlyphs = undefined;
      this.clipFonts = undefined;
    }
  }

  private setLine(matrix: Matrix): void {
    this.lineMatrix = matrix;
    this.textMatrix = matrix;
    this.positionKnown = true;
  }

  private translate(matrix: Matrix, x: number, y: number): Matrix {
    this.translation[4] = x;
    this.translation[5] = y;
    return multiply(this.translation, matrix);
  }

  // Table 108, Td: "Move to the start of the next line, offset from the start of the current line by" the operands.
  private nextLine(x: number, y: number): void {
    this.setLine(this.translate(this.lineMatrix, x, y));
  }

  private namedFont(step: Step, name: Uint8Array): FontUse | undefined {
    const meter = currentMeter();
    const start = meter.used;
    const value = this.resource(step, FONT, name);
    if (value === undefined) {
      return undefined;
    }
    const finding = meter.used - start;
    const { resources, owner } = step.scope;
    const key = fontResourceKey(resources, owner, name, value);
    stopAt(this.handlers.fontKey?.(key));
    const loading = meter.used;
    const model = this.font(key, () => this.fonts.font(value, key));
    return this.selected(model, value.kind === 'reference' ? undefined : { resources, owner, category: 'font', name }, finding + meter.used - loading);
  }

  // 8.4.5, Table 58: a graphics state parameter dictionary's Font entry is "An array of the form [ font size ]".
  // The ExtGState and Font array are read at each gs, as the document holds them then, unless a read kept for the resource gives them (keptStateKey).
  private graphicsStateParameters(step: Step, name: Uint8Array): void {
    const key = this.keptStateKey(step, name);
    const kept = key === undefined ? undefined : this.keptStates.get(key);
    if (key !== undefined && kept !== undefined) {
      this.keptStates.delete(key);
      this.keptStates.set(key, kept);
      this.applyKeptState(step, name, kept);
      return;
    }
    const outer = this.following;
    const following: Array<PdfReference> = [];
    const noted = this.noted;
    this.following = following;
    let read: KeptGraphicsState | undefined;
    try {
      read = this.readGraphicsState(step, name);
    } finally {
      this.following = outer;
    }
    if (key !== undefined && read !== undefined && this.noted === noted && this.settled(following)) {
      if (this.keptStates.size >= this.maxKeptStates) {
        const [oldest] = this.keptStates.keys();
        if (oldest !== undefined) {
          this.keptStates.delete(oldest);
        }
      }
      this.keptStates.set(key, read);
    }
  }

  // Reads and applies the graphics state parameter dictionary `name` selects, giving what a later gs can apply again without reading it, or undefined where it cannot.
  private readGraphicsState(step: Step, name: Uint8Array): KeptGraphicsState | undefined {
    const { where } = step;
    const meter = currentMeter();
    const start = meter.used;
    const value = this.resource(step, EXT_G_STATE, name);
    const finding = meter.used - start;
    const object = this.deref(value);
    const parameters = dictionaryOf(object);
    if (parameters !== undefined) {
      this.checkParameters(parameters, where);
    }
    if (value !== undefined && parameters === undefined) {
      this.warn('resource-missing', `${where}: the ExtGState resource ${latin1(name)} is not a dictionary`, true);
    }
    let transfer: PdfDirectObject | 'absent' | undefined = 'absent';
    let line: LineReading | undefined;
    let transparency: TransparencyReading | undefined;
    let overprint: OverprintReading | undefined;
    if (parameters !== undefined) {
      transfer = this.transferOf(parameters);
      this.applyTransfer(transfer);
      if (this.draw !== undefined) {
        line = this.lineParameters(parameters, value);
      }
      overprint = this.readsOverprint ? this.overprintParameters(parameters) : NO_OVERPRINT;
      this.applyOverprint(overprint);
      transparency = this.transparency(parameters, step);
    }
    const font = this.deref(parameters?.get(FONT));
    let selected: KeptGraphicsState['font'];
    let directFont = false;
    if (font?.kind === 'array') {
      const [fontValue, size] = font.items;
      const fontSize = numberOf(this.deref(size));
      if (fontValue === undefined || fontSize === undefined) {
        this.warn('bad-operands', `${where}: the Font entry is not [font size]`, true);
      } else {
        this.selectStateFont(step, name, value, fontValue, fontSize, finding);
        if (fontValue.kind === 'reference') {
          selected = { value: fontValue, size: fontSize };
        } else {
          directFont = true;
        }
      }
    }
    if (value?.kind !== 'reference' || transparency === undefined || overprint === undefined || transparency.maskDictionary || directFont) {
      return undefined;
    }
    if (transfer !== 'absent' && transfer !== undefined && transfer.kind !== 'reference') {
      return undefined;
    }
    return {
      value,
      transfer,
      line,
      overprint,
      fillAlpha: transparency.fillAlpha,
      strokeAlpha: transparency.strokeAlpha,
      blendMode: transparency.blendMode,
      unnamedBlend: transparency.unnamedBlend,
      removesMask: transparency.removesMask,
      font: selected,
    };
  }

  // Applies a graphics state gs read before, in the order a read applies it, with the ambiguity a blend mode the current state holds raises; nothing is read but the font, through the font cache, which finds it as a read would.
  private applyKeptState(step: Step, name: Uint8Array, kept: KeptGraphicsState): void {
    this.applyTransfer(kept.transfer);
    if (kept.line !== undefined) {
      this.applyLine(kept.line);
    }
    this.applyOverprint(kept.overprint);
    this.blendAmbiguity(step, kept.unnamedBlend);
    this.setTransparency(kept.fillAlpha, kept.strokeAlpha, kept.blendMode, kept.removesMask ? undefined : this.state.softMask);
    if (kept.font !== undefined) {
      this.selectStateFont(step, name, kept.value, kept.font.value, kept.font.size, 0);
    }
  }

  /**
   * The key under which a read of the graphics state parameter dictionary `name` selects is kept, or undefined where none is: the reference of the ExtGState dictionary in the current resources, or a number given to that dictionary's parsed entries where it is direct, and the name, of at most 127 bytes.
   * ISO 32000-1:2008, 7.8.3 and Table 33 name a resource by its dictionary and name, and 8.4.5, Table 58 gives its parameters, so with no edit a later gs of the same name in the same dictionary selects the same parameters. Kept reads are dropped when the document's object revision changes. A handler that asks for ambiguities, in a stream that reads resources other than those of the stream drawing it, compares the two at each gs, so nothing is kept there.
   */
  private keptStateKey({ scope }: Step, name: Uint8Array): string | undefined {
    const { resources } = scope;
    if (this.maxKeptStates === 0 || resources === undefined || name.length > 127 || (this.handlers.ambiguous !== undefined && scope.inherited !== resources)) {
      return undefined;
    }
    const category = resources.get(EXT_G_STATE);
    let owner: string;
    if (category?.kind === 'reference') {
      owner = referenceKey(category);
    } else if (category?.kind === 'dictionary') {
      let number = this.stateDictionaries.get(category.entries);
      if (number === undefined) {
        number = this.numberedDictionaries++;
        this.stateDictionaries.set(category.entries, number);
      }
      owner = `d${String(number)}`;
    } else {
      return undefined;
    }
    const revision = this.document.objects.objectRevision;
    if (revision !== this.keptStatesRevision) {
      this.keptStatesRevision = revision;
      this.keptStates = new Map();
    }
    return `${owner}/${latin1(name)}`;
  }

  // Whether every reference a read of a graphics state followed names an object in use with its generation that no edit set or added and that repeats no key of a dictionary in it, at the revision the kept reads hold, so that reading it again gives what it gave; a repeated key warns at each parse of its object (7.3.7), and a handler asking for ambiguities is told of it again for each parse.
  private settled(following: ReadonlyArray<PdfReference>): boolean {
    const { objects } = this.document;
    return (
      objects.objectRevision === this.keptStatesRevision &&
      following.every(
        ({ objectNumber, generation }) =>
          !objects.changes.has(objectNumber) && objects.generationOf(objectNumber) === generation && !objects.store.hasDuplicateKeys(objectNumber),
      )
    );
  }

  // Notes a reference followed while gs reads a graphics state.
  private follow(value: PdfDirectObject | undefined): void {
    if (value?.kind === 'reference') {
      this.following?.push(value);
    }
  }

  // 8.4.5, Table 58: an ExtGState's Font entry selects the font as Tf does.
  private selectStateFont(
    step: Step,
    name: Uint8Array,
    value: PdfDirectObject | undefined,
    fontValue: PdfDirectObject,
    fontSize: number,
    finding: number,
  ): void {
    const { resources, owner } = step.scope;
    const meter = currentMeter();
    const key = graphicsStateFontKey(resources, owner, name, value, fontValue);
    this.leaveFont();
    stopAt(this.handlers.fontKey?.(key));
    const loading = meter.used;
    const model = this.font(key, () => this.fonts.font(fontValue, key));
    const selected = this.selected(
      model,
      fontValue.kind === 'reference' ? undefined : { resources, owner, category: 'graphics-state', name },
      finding + meter.used - loading,
    );
    this.state = { ...this.state, font: selected, fontSize };
  }

  // 8.4.5, Table 58: TR2 is "Same as TR except that the value may also be the name Default, denoting the transfer function that was in effect at the start of the page. If both TR and TR2 are present in the same graphics state parameter dictionary, TR2 shall take precedence"; for TR, "The name Identity may be used to represent the identity function".
  // 7.3.10 treats a reference to an object that does not exist as null, which 7.3.7 reads as an absent entry. A value that cannot be read is kept as a transfer function and not reported, since only the check for the names Identity and Default reads it, which no other inspection result depends on.
  private transferOf(parameters: PdfDictionaryEntries): PdfDirectObject | 'absent' | undefined {
    for (const key of [TRANSFER_2, TRANSFER]) {
      const value = parameters.get(key);
      let resolved: PdfObject | undefined;
      this.follow(value);
      try {
        resolved = this.document.objects.deref(value);
      } catch (error: unknown) {
        if (!unreadable(error)) {
          throw error;
        }
        this.noted++;
      }
      if (value !== undefined && resolved?.kind !== 'null') {
        const name = resolved?.kind === 'name' ? latin1(resolved.bytes) : undefined;
        return name === 'Identity' || name === 'Default' ? undefined : value;
      }
    }
    return 'absent';
  }

  private applyTransfer(transfer: PdfDirectObject | 'absent' | undefined): void {
    if (transfer !== 'absent') {
      this.state = { ...this.state, transfer };
    }
  }

  // 8.4.5, Table 58: OP, op and OPM. "Specifying an OP entry shall set both parameters unless there is also an op entry in the same graphics state parameter dictionary"; for op, "If this entry is absent, the OP entry, if any, shall also set this parameter".
  private overprintParameters(parameters: PdfDictionaryEntries): OverprintReading {
    const flag = (key: Uint8Array): boolean | undefined => {
      const value = this.deref(parameters.get(key));
      return value?.kind === 'boolean' ? value.value : undefined;
    };
    const stroke = flag(STROKE_OVERPRINT);
    const fill = flag(FILL_OVERPRINT) ?? stroke;
    const mode = this.deref(parameters.get(OVERPRINT_MODE));
    return {
      stroke,
      fill,
      mode: mode?.kind !== 'integer' ? undefined : mode.value === 0 ? 0 : mode.value === 1 ? 1 : undefined,
    };
  }

  private applyOverprint({ stroke, fill, mode }: OverprintReading): void {
    if (stroke !== undefined || fill !== undefined || mode !== undefined) {
      this.state = {
        ...this.state,
        strokeOverprint: stroke ?? this.state.strokeOverprint,
        fillOverprint: fill ?? this.state.fillOverprint,
        overprintMode: mode ?? this.state.overprintMode,
      };
    }
  }

  // 8.4.5, Table 58: ca, CA, BM and SMask. 11.7.4.2: "The Compatible blend mode shall be treated as equivalent to Normal".
  private transparency(parameters: PdfDictionaryEntries, step: Step): TransparencyReading {
    const fillAlpha = numberOf(this.deref(parameters.get(FILL_ALPHA)));
    const strokeAlpha = numberOf(this.deref(parameters.get(STROKE_ALPHA)));
    const blend = this.deref(parameters.get(BLEND_MODE));
    let known = blendModeOf(blend);
    // 11.6.3: a reader uses "the first blend mode in the array that it recognizes".
    for (const item of blend?.kind === 'array' ? blend.items : []) {
      chargeItems(1);
      known = blendModeOf(this.deref(item));
      if (known !== undefined) {
        break;
      }
    }
    const unnamedBlend = blend !== undefined && known === undefined && blend.kind !== 'array';
    this.blendAmbiguity(step, unnamedBlend);
    const recognised = blend === undefined ? undefined : (known ?? 'Normal');
    const mask = this.deref(parameters.get(SOFT_MASK));
    const maskDictionary = dictionaryOf(mask);
    if (maskDictionary !== undefined) {
      // A state with an SMask dictionary is not kept, so the reads of its mask and of the group drawn for it, bounded only by maxOperations, are not noted.
      this.following = undefined;
    }
    const replaced = this.state.softMask;
    let softMask = replaced;
    // Table 58, SMask: "altering it with the gs operator completely replaces the old value with the new one"; the name None removes it.
    if (mask?.kind === 'name') {
      softMask = undefined;
    } else if (maskDictionary !== undefined) {
      const subtype = this.deref(maskDictionary.get(MASK_SUBTYPE));
      const group = maskDictionary.get(MASK_GROUP);
      softMask = {
        dictionary: maskDictionary,
        subtype:
          subtype?.kind !== 'name' ? undefined : nameIs(subtype.bytes, 'Alpha') ? 'Alpha' : nameIs(subtype.bytes, 'Luminosity') ? 'Luminosity' : undefined,
        group: group?.kind === 'reference' ? group : undefined,
        ctm: this.state.ctm,
      };
    }
    this.setTransparency(fillAlpha, strokeAlpha, recognised, softMask);
    if (maskDictionary !== undefined && softMask !== undefined) {
      this.softMaskGroup(step, softMask, maskDictionary.get(MASK_GROUP));
    }
    return { fillAlpha, strokeAlpha, blendMode: recognised, unnamedBlend, removesMask: mask?.kind === 'name', maskDictionary: maskDictionary !== undefined };
  }

  // 11.3.5 reads an array with no blend mode a reader recognises as Normal; for any other value it gives none, and Ghostscript 10.05.1 and Poppler 25.03 keep the current blend mode where MuPDF 1.25.1 sets Normal.
  private blendAmbiguity(step: Step, unnamedBlend: boolean): void {
    if (unnamedBlend && this.state.blendMode !== 'Normal') {
      this.ambiguity(`${step.where}: BM names no blend mode while ${this.state.blendMode} is current`);
    }
  }

  private setTransparency(fillAlpha: number | undefined, strokeAlpha: number | undefined, blendMode: string | undefined, softMask: SoftMask | undefined): void {
    const replaced = this.state.softMask;
    // Table 58, SMask: gs "completely replaces the old value with the new one", so the replaced mask is dropped, before its successor is drawn, unless the nearest saved state holds it: the states holding a mask are the current one and a run of those saved last, outside the stream as well, where `enclosing` stands for them.
    if (this.draw !== undefined && softMask !== replaced && (this.stack.at(-1) ?? this.enclosing)?.softMask !== replaced) {
      this.dropMask(replaced);
    }
    this.state = {
      ...this.state,
      fillAlpha: fillAlpha ?? this.state.fillAlpha,
      strokeAlpha: strokeAlpha ?? this.state.strokeAlpha,
      blendMode: blendMode === 'Compatible' ? 'Normal' : (blendMode ?? this.state.blendMode),
      softMask,
    };
  }

  // 11.6.5.2: the group is drawn with the CTM "at the moment the soft mask is established in the graphics state with the gs operator", as a context of its own.
  private softMaskGroup(step: Step, mask: SoftMask, value: PdfDirectObject | undefined): void {
    const stream = this.deref(value);
    if (stream?.kind !== 'stream') {
      return;
    }
    const { sources, colour } = step.scope.context;
    const drawing: FormDrawing = {
      source: { kind: 'soft-mask', group: mask.group },
      base: { ...INITIAL_STATE, ctm: mask.ctm },
      parent: sources,
      colour,
      markedContent: 'inherit',
      // The mask is graphics state, which 8.11.3.1 applies in hidden marked content too, so its group is drawn visible there; in a stream hidden whole, everything the mask affects is hidden, and so is the group.
      hidden: step.scope.hidden,
      skippable: step.scope.skippable,
      // The state gs has just set, whose clip is the one in force where the mask is set.
      mask: { mask, clip: this.state.drawClip },
    };
    // The group's paints make the mask, not what a cell or glyph procedure draws, so they are not counted among its paints.
    const { counters } = this;
    this.counters = [];
    try {
      this.drawForm(step.where, { value, stream, parentScope: step.scope, drawing });
    } finally {
      this.counters = counters;
    }
  }

  private textShow(operator: string, values: ReadonlyArray<PdfDirectObject>, step: Step): boolean {
    if (operator === 'Tj') {
      this.show(step, values[0]);
    } else if (operator === "'") {
      this.nextLine(0, -this.state.leading);
      this.show(step, values[0]);
    } else if (operator === '"') {
      // Table 109, ": "Move to the next line and show a text string, using aw as the word spacing and ac as the character spacing".
      this.state = { ...this.state, wordSpacing: number(values, 0), characterSpacing: number(values, 1) };
      this.nextLine(0, -this.state.leading);
      this.show(step, values[2]);
    } else if (operator === 'TJ') {
      this.showArray(step, values[0]);
    } else {
      return false;
    }
    return true;
  }

  private showArray(step: Step, array: PdfDirectObject | undefined): void {
    let adjustment: number | undefined;
    for (const item of array?.kind === 'array' ? array.items : []) {
      const value = numberOf(item);
      if (item.kind === 'string') {
        this.show(step, item, adjustment);
        adjustment = undefined;
      } else if (value === undefined) {
        this.warn('bad-operands', `${step.where}: a TJ element is neither a string nor a number`, true);
      } else {
        adjustment = (adjustment ?? 0) + value;
        // ISO 32000-1:2008, 9.4.3, Table 109: the number moves along the font's writing mode, so a font the reserve released is read again first, as an edit since its selection can have changed it, and one that cannot be read leaves the position unknown, as a string in it does.
        const use = this.state.font;
        if (use !== undefined && use.selection.model === undefined && this.fontModel(use) === undefined) {
          this.positionKnown = false;
        } else {
          const [x, y] = adjustmentDisplacement(value, use?.selection.writingMode ?? 0, this.state);
          this.textMatrix = this.translate(this.textMatrix, x, y);
        }
      }
    }
  }

  private reportFont(font: FontModel): void {
    if (this.reportedFonts.has(font.key)) {
      return;
    }
    this.reportedFonts.add(font.key);
    for (const warning of font.warnings) {
      this.warn(warning.code, `font ${font.key}: ${warning.detail}`, false);
    }
  }

  private glyphBudget(): number {
    return this.maxGlyphs - this.shownGlyphs;
  }

  // Takes `bytes` of a shown string's own arrays through `held` before they are made, noting them in `taken` once taken, so that the string gives them back when it is done.
  private takeShown(taken: { shown: number } | undefined, bytes: number): void {
    if (taken !== undefined && this.held !== undefined) {
      this.held.reserve(bytes);
      taken.shown += bytes;
    }
  }

  private claimGlyphs(count: number): void {
    this.shownGlyphs += count;
  }

  // Notes that the glyphs of a string shown in a clipping render mode are not known, so that the clip at ET has an unknown shape (9.3.6).
  private loseTextClip(string: Uint8Array): void {
    if (CLIPPING_MODES.has(this.state.renderMode) && string.length > 0) {
      this.textClip = true;
      this.textClipLost = true;
    }
  }

  private show(step: Step, value: PdfDirectObject | undefined, adjustment?: number): void {
    const use = this.state.font;
    const string = value?.kind === 'string' ? value.bytes : new Uint8Array();
    if (use === undefined) {
      this.warn('resource-missing', `${step.where}: no font is set`, true);
      this.positionKnown = false;
      this.loseTextClip(string);
      return;
    }
    // The bytes taken for the glyphs the font made for this string alone, given back once the string and its glyph procedures are done.
    // `shown`, the bytes taken for the string's own arrays, which a text clip does not keep.
    const taken = this.held === undefined ? undefined : { bytes: 0, shown: 0 };
    try {
      const procedures = this.showString(step, use, string, adjustment, taken);
      // The procedures run with the selection held, not the model, which each glyph takes again, so that no frame keeps a model while a procedure runs.
      if (procedures !== undefined) {
        const { shown } = procedures;
        for (let index = 0; index < shown.glyphs.length; index++) {
          this.glyphProcedure(
            step,
            { use, shown, index, hidden: procedures.hidden },
            procedures.page === undefined ? undefined : { text: procedures.page, glyph: index },
          );
        }
      }
    } finally {
      if (taken !== undefined) {
        this.held?.release(taken.bytes + taken.shown);
      }
    }
  }

  // Shows a string in the font a state selected, and gives the Type 3 glyphs whose procedures draw it; a font that cannot be read again shows nothing and leaves the position unknown.
  private showString(
    step: Step,
    use: FontUse,
    string: Uint8Array,
    adjustment: number | undefined,
    taken: { bytes: number; shown: number } | undefined,
  ): { readonly shown: ShownGlyphs; readonly hidden: Hiding; readonly page: number | undefined } | undefined {
    const { scope } = step;
    const font = this.fontModel(use);
    if (font === undefined) {
      this.positionKnown = false;
      // A Type 3 font, as the one selected was, adds nothing to the clip.
      if (!use.selection.isType3) {
        this.loseTextClip(string);
      }
      return undefined;
    }
    this.reportFont(font);
    const { textMatrix, positionKnown } = this;
    const { renderMode } = this.state;
    const drawGlyphs = font.type3 !== undefined && renderMode !== 3;
    const drawn = this.draw !== undefined && font.type3 === undefined;
    const kept = drawGlyphs || drawn || (scope.pageText && this.handlers.text !== undefined);
    const remaining = this.glyphBudget();
    this.takeShown(taken, string.length * SHOWN_SLOT_HELD_BYTES);
    const split: FontString = this.font(font.key, () => font.glyphs(string, remaining, this.codespace, this.held)) ?? {
      kind: 'undecodable',
      reason: 'the font cannot be read',
    };
    let glyphs: ShownGlyphs | undefined = kept ? NO_SHOWN_GLYPHS : undefined;
    if (split.kind === 'glyphs') {
      if (taken !== undefined) {
        taken.bytes = split.held;
      }
      const count = split.glyphs.length;
      this.claimGlyphs(count);
      // The string's glyphs are kept as the font's array of them and two typed arrays, a slot, six numbers and a byte a glyph, rather than an object and a matrix each, since one string can show up to maxGlyphs glyphs.
      if (kept) {
        this.takeShown(taken, count * SHOWN_GLYPH_HELD_BYTES + SHOWN_ARRAYS_HELD_BYTES);
        glyphs = {
          glyphs: split.glyphs,
          textMatrices: allocate(Float64Array, 6 * count, 'the text matrices of a shown string'),
          positionKnown: allocate(Uint8Array, count, 'the positions of a shown string'),
        };
      }
      let index = 0;
      for (const glyph of split.glyphs) {
        if (glyphs !== undefined) {
          glyphs.textMatrices.set(this.textMatrix, 6 * index);
          glyphs.positionKnown[index] = this.positionKnown ? 1 : 0;
        }
        index++;
        const displacement = glyphDisplacement(glyph, font.writingMode, this.state);
        if (displacement === undefined) {
          this.positionKnown = false;
        } else {
          this.textMatrix = this.translate(this.textMatrix, displacement[0], displacement[1]);
        }
      }
    } else {
      this.positionKnown = false;
    }
    const clips = CLIPPING_MODES.has(renderMode) && string.length > 0;
    this.textClip ||= clips;
    // 9.7.6.2: a string is split by the codespace ranges of its CMap, those of a CMap it uses among them, so where that one is not available the string may hold other codes than those read.
    if (clips && font.type3 === undefined && (split.kind !== 'glyphs' || (font.encoding.kind === 'cmap' && !font.encoding.available))) {
      this.loseTextClip(string);
    }
    const clipGlyphs = this.clipGlyphCount;
    const shape = drawn && glyphs !== undefined ? this.glyphShape(font, glyphs, clips) : undefined;
    // A text clip keeps the glyphs it adds until Q or the end of its stream, so the bytes of those made for this string alone stay taken until the interpretation ends.
    if (taken !== undefined && this.clipGlyphCount > clipGlyphs) {
      this.heldClipGlyphs += taken.bytes;
      taken.bytes = 0;
    }
    const hidden = this.hiddenIn(scope);
    if (font.type3 === undefined && string.length > 0) {
      const fill = FILLING_MODES.has(renderMode) ? this.state.fill : undefined;
      const stroke = STROKING_MODES.has(renderMode) ? this.state.stroke : undefined;
      if (fill !== undefined || stroke !== undefined) {
        this.paintWith('text', fill ?? stroke, fill === undefined ? undefined : stroke, step, hidden, shape, font);
      }
    }
    const text = this.sequence;
    if (scope.pageText) {
      stopAt(
        this.handlers.text?.({
          font,
          string,
          adjustment,
          textMatrix,
          positionKnown,
          shown: glyphs ?? NO_SHOWN_GLYPHS,
          unsplit: split.kind === 'glyphs' ? undefined : split,
          state: this.state,
          context: scope.context,
          markedContent: this.markedContent,
          sequence: this.sequence++,
          hidden: hidden !== false,
          unplaced: this.unplacedCells > 0,
        }),
      );
    }
    // 9.3.6: "Only a value of 3 for text rendering mode shall have any effect on text displayed in a Type 3 font", so in every other mode each glyph is drawn.
    if (drawGlyphs && glyphs !== undefined) {
      return { shown: glyphs, hidden, page: scope.pageText && this.handlers.glyph !== undefined ? text : undefined };
    }
    return undefined;
  }

  private drawFontOf(font: FontModel): DrawFont {
    const known = this.drawFonts.get(font);
    if (known !== undefined) {
      return known;
    }
    const made = drawFont(font);
    this.drawFonts.set(font, made);
    return made;
  }

  // The glyphs a text paint draws, each with its text rendering matrix (9.4.4), which a clipping render mode also adds to the text object's clip.
  private glyphShape(font: FontModel, shown: ShownGlyphs, clips: boolean): DrawShape {
    const { fontSize, horizontalScaling, rise, ctm } = this.state;
    const drawing = this.drawFontOf(font);
    const glyphs: DrawGlyphs = { font: drawing, shown, textScale: [fontSize * horizontalScaling, 0, 0, fontSize, 0, rise], ctm, writingMode: font.writingMode };
    const count = shown.glyphs.length;
    // 9.3.6 combines the accumulated outlines "if any", so a string that added none leaves the clip as it is.
    // A clip keeps its glyphs until Q or the end of its stream, so the glyphs kept are bounded over the page, glyph procedures included, and charged as they are kept.
    if (clips && count > 0) {
      if (this.clipGlyphCount + count > this.maxClipGlyphs) {
        throw new ResourceLimitError('clip-glyphs', `a page adds more than ${String(this.maxClipGlyphs)} glyphs to clips`);
      }
      // The font's counted bytes are counted once for each text object, at the first of its glyphs the text object adds.
      const fontBytes = this.clipFonts?.fonts.has(drawing) !== true ? drawing.counted : 0;
      if (
        this.maxClipPathBytes !== undefined &&
        this.clipPathBytes + (this.pendingClipGlyphs + count) * CLIP_GLYPH_HEAP_BYTES + this.pendingClipFontBytes + fontBytes > this.maxClipPathBytes
      ) {
        throw new ResourceLimitError('clip-paths', `the clipping paths a page keeps hold more than ${String(this.maxClipPathBytes)} bytes of path and glyphs`);
      }
      this.holdClips(count * CLIP_GLYPH_HEAP_BYTES + fontBytes);
      currentMeter().charge(count * CLIP_GLYPH_BYTES);
      this.clipGlyphCount += count;
      this.pendingClipGlyphs += count;
      if (fontBytes > 0) {
        this.clipFonts ??= { fonts: new Set(), bytes: 0 };
        this.clipFonts.fonts.add(drawing);
        this.clipFonts.bytes += fontBytes;
        this.pendingClipFontBytes += fontBytes;
      }
      // A clip keeps each glyph as its own object, which CLIP_GLYPH_HEAP_BYTES counts.
      this.clipGlyphs ??= [];
      for (let index = 0; index < count; index++) {
        const glyph = drawGlyphAt(glyphs, index);
        if (glyph !== undefined) {
          this.clipGlyphs.push(glyph);
        }
      }
    }
    return { kind: 'glyphs', glyphs };
  }

  // 9.6.5: "the current transformation matrix (CTM) shall be the concatenation of the font matrix (FontMatrix in the current font dictionary) and the text space that was in effect at the time the text-showing operator was invoked".
  private glyphProcedure(
    step: Step,
    { use, shown, index, hidden }: { use: FontUse; shown: ShownGlyphs; index: number; hidden: Hiding },
    pageGlyph: Pick<GlyphDrawnEvent, 'text' | 'glyph'> | undefined,
  ): void {
    const glyph = shown.glyphs[index];
    if (glyph === undefined) {
      return;
    }
    const name = glyph.glyphName;
    const painted = this.paintGlyph(step, use, name, hidden);
    if (painted === undefined) {
      return;
    }
    const { font, value, stream, data, described, paint } = painted;
    if (name === undefined || stream?.kind !== 'stream' || data === undefined) {
      return;
    }
    const { fontSize, horizontalScaling, rise, ctm } = this.state;
    const textSpace = multiply([fontSize * horizontalScaling, 0, 0, fontSize, 0, rise], multiplyAt(shown.textMatrices, 6 * index, ctm));
    const reference = value?.kind === 'reference' ? value : undefined;
    this.repeatedKeys(this.quietly(font.reference));
    if (font.charProcs !== undefined) {
      this.repeatedKeys({ kind: 'dictionary', entries: font.charProcs });
    }
    const source: ContentSource = { kind: 'type3-glyph', reference, font: font.key, glyphName: name, described };
    const colour = described === 'd1' ? 'd1-glyph' : step.scope.context.colour;
    const state: GraphicsState = { ...this.state, ctm: multiply(font.glyphMatrix, textSpace) };
    // Table 112, Resources: without it the glyph procedures' names "shall be looked up in the resource dictionary of the page on which the font is used".
    // The procedure of hidden text is hidden whole, and a reader need not run it.
    const scope = this.childScope(step.scope, {
      stream,
      reference,
      source,
      colour,
      state,
      resources: font.resources,
      holder: font.key,
      hidden,
      skippable: step.scope.skippable || hidden !== false,
    });
    const counted = this.counted({ paint, space: 0 }, () => {
      this.nested(step.where, { value: reference, data, scope, markedContent: 'inherit' });
    });
    if (pageGlyph !== undefined) {
      stopAt(this.handlers.glyph?.({ ...pageGlyph, described, paints: counted.paints, visiblePaints: counted.visible, seenPaints: counted.seen }));
    }
  }

  // Paints a glyph of the Type 3 font a state selected, and gives what its procedure reads: the font, taken from the model so that the procedure keeps no model while it runs, the procedure's stream and data, how it describes the glyph and the paint's sequence.
  private paintGlyph(step: Step, use: FontUse, name: string | undefined, hidden: Hiding): GlyphPaint | undefined {
    const model = this.fontModel(use);
    if (model === undefined) {
      return undefined;
    }
    const { key, reference, glyphMatrix, type3 } = model;
    const font: ProcedureFont = { key, reference, glyphMatrix, charProcs: type3?.charProcs, resources: type3?.resources };
    const value = name === undefined ? undefined : font.charProcs?.get(Uint8Array.from(name, character => character.codePointAt(0) ?? 0));
    const stream = this.deref(value);
    const data =
      name === undefined || stream?.kind !== 'stream'
        ? undefined
        : this.decoded(stream, step.where, undefined, value?.kind === 'reference' ? value : undefined);
    const described = data === undefined ? undefined : this.described(data);
    // Table 113: a d1 glyph's description "is executed solely to determine the glyph's shape. Its colour shall be determined by the graphics state in effect each time this glyph is painted by a text-showing operator"; a d0 glyph's description sets its colour and paints it.
    const paint = this.sequence;
    const coloured = described === 'd1' || data === undefined;
    if (coloured) {
      this.colouredGlyphPaints++;
    }
    this.paintWith('text', coloured ? this.state.fill : undefined, undefined, step, hidden, undefined, model);
    return { font, value, stream, data, described, paint };
  }

  // Runs a tiling cell or glyph procedure, counting the paints it makes, and reports them for the paint that drew it.
  private counted(drawn: Pick<DrawnEvent, 'paint' | 'space'>, run: () => void): PaintCount {
    const counter: PaintCount = { paints: 0, visible: 0, seen: 0 };
    this.counters.push(counter);
    try {
      run();
    } finally {
      this.counters.pop();
    }
    stopAt(this.handlers.drawn?.({ ...drawn, paints: counter.paints, visiblePaints: counter.visible }));
    return counter;
  }

  // 9.6.5: a glyph procedure's first operator is d0 or d1.
  private described(data: StreamBytes): 'd0' | 'd1' | undefined {
    try {
      // Returning from the loop closes the reader, which gives back what it holds for the operands before the first operator.
      for (const { operator } of readContentByteSpans(data, this.document.maxNesting, this.held)) {
        return operator === 'd0' || operator === 'd1' ? operator : undefined;
      }
      return undefined;
    } catch (error: unknown) {
      if (unreadable(error)) {
        return undefined;
      }
      throw error;
    }
  }

  private shadowsColorSpace(resources: PdfDictionaryEntries | undefined, name: Uint8Array, family: string): boolean {
    const value = this.quietly(dictionaryOf(this.quietly(resources?.get(COLOR_SPACE)))?.get(name));
    return value !== undefined && value.kind !== 'null' && !(value.kind === 'name' && latin1(value.bytes) === family);
  }

  // A colour space operand: a family name, or a ColorSpace resource (8.6.3).
  private colorSpace(step: Step, name: Uint8Array, previous: ReadonlyArray<number> | undefined): ColorSpaceUse {
    const family = latin1(name);
    if (FAMILIES.has(family)) {
      // Table 74: a family name is the space itself; Poppler 25.03 looks it up in the ColorSpace resources of the content and of every stream drawing it first.
      if (this.handlers.ambiguous !== undefined) {
        const { resourceChain, inherited } = step.scope;
        if (resourceChain.some(resources => this.shadowsColorSpace(resources, name, family)) || this.shadowsColorSpace(inherited, name, family)) {
          this.ambiguity(`${step.where}: a ColorSpace resource is named ${family}`);
        }
      }
      const space = pdfName(family);
      return { space, resourceName: undefined, components: this.initialComponents(space, previous), pattern: undefined };
    }
    const value = this.resource(step, COLOR_SPACE, name);
    const space = value === undefined ? undefined : this.deref(value);
    // A name carried from an earlier stream already has a representative from that read.
    this.memo?.noteName(name, step.read);
    const use: ColorSpaceUse = { space, resourceName: name, components: this.initialComponents(space, previous), pattern: undefined };
    return value?.kind === 'reference' ? { ...use, reference: value, revision: this.document.objects.objectRevision } : use;
  }

  // 8.6.8, Table 74: "In a Lab or ICCBased colour space, the initial colour shall have all components equal to 0.0 unless that falls outside the intervals specified by the space's Range entry, in which case the nearest valid value shall be substituted"; "In a Separation or DeviceN colour space, the initial tint value shall be 1.0 for all colorants". A space that cannot be read has none.
  private initialComponents(space: PdfObject | undefined, previous: ReadonlyArray<number> | undefined): ReadonlyArray<number> {
    const family = space?.kind === 'array' ? this.deref(space.items[0]) : space;
    if (family?.kind !== 'name') {
      this.stateOperands.release(previous);
      return [];
    }
    const name = latin1(family.bytes);
    const fixed = INITIAL_COMPONENTS.get(name);
    if (fixed !== undefined) {
      this.stateOperands.release(previous);
      return fixed;
    }
    const parameter = space?.kind === 'array' ? this.deref(space.items[1]) : undefined;
    if (name === 'DeviceN') {
      if (parameter?.kind === 'array') {
        currentMeter().charge(parameter.items.length * TINT_BYTES);
        return this.stateOperands.replace(previous, parameter.items.length, () => parameter.items.map(() => 1));
      }
      this.stateOperands.release(previous);
      return [];
    }
    const dictionary = dictionaryOf(parameter);
    if (name === 'Lab') {
      const [aMinimum = 0, aMaximum = 0, bMinimum = 0, bMaximum = 0] = this.numbers(dictionary?.get(RANGE), 4) ?? LAB_RANGE;
      return this.stateOperands.replace(previous, 3, () => [0, clampedZero(aMinimum, aMaximum), clampedZero(bMinimum, bMaximum)]);
    }
    const count = numberOf(this.deref(dictionary?.get(COMPONENT_COUNT)));
    if (name !== 'ICCBased' || count === undefined || !ICC_COMPONENTS.has(count)) {
      this.stateOperands.release(previous);
      return [];
    }
    const bounds = this.numbers(dictionary?.get(RANGE), count * 2);
    return this.stateOperands.replace(previous, count, () =>
      Array.from({ length: count }, (_, index) => clampedZero(bounds?.[index * 2] ?? 0, bounds?.[index * 2 + 1] ?? 1)),
    );
  }

  private currentColour(target: 'fill' | 'stroke', { scope }: Step): ColorSpaceUse | undefined {
    return scope.context.colour === 'used' ? this.state[target] : this.ignored[target];
  }

  private select(target: 'fill' | 'stroke', use: ColorSpaceUse, { scope }: Step): void {
    if (scope.context.colour === 'used') {
      this.state = target === 'fill' ? { ...this.state, fill: use } : { ...this.state, stroke: use };
    } else {
      this.ignored = target === 'fill' ? { ...this.ignored, fill: use } : { ...this.ignored, stroke: use };
    }
    stopAt(this.handlers.select?.({ target, use, context: scope.context, sequence: this.sequence++, skippable: scope.skippable }));
  }

  private device(target: 'fill' | 'stroke', family: string, values: ReadonlyArray<PdfDirectObject>, step: Step): void {
    const previous = this.currentColour(target, step)?.components;
    const components = this.stateOperands.replace(previous, values.length, () => values.map((_, index) => number(values, index)));
    this.select(target, { space: pdfName(family), resourceName: undefined, components, pattern: undefined }, step);
  }

  // 8.6.8, Table 74: SC and sc take numbers; SCN and scn also take a final pattern name in a Pattern space.
  private setColor(target: 'fill' | 'stroke', values: ReadonlyArray<PdfDirectObject>, step: Step): void {
    const { where } = step;
    const last = values.at(-1);
    const named = last?.kind === 'name';
    const count = values.length - (named ? 1 : 0);
    if (!values.every((value, index) => index === count || numberOf(value) !== undefined)) {
      this.warn('bad-operands', where, true);
      return;
    }
    const used = step.scope.context.colour === 'used';
    // Where colour operators are ignored, a pattern chosen after an ignored selection is still reported, as that selection was.
    const current = this.currentColour(target, step);
    if (current === undefined || (!used && !named)) {
      return;
    }
    let { pattern } = current;
    if (named) {
      const value = this.resource(step, PATTERN, last.bytes);
      pattern = {
        name: last.bytes,
        reference: value?.kind === 'reference' ? value : undefined,
        value: value === undefined ? undefined : this.deref(value),
        parentState: step.scope.initial,
        parentColour: step.scope.context.colour,
      };
    }
    const components = this.stateOperands.replace(current.components, count, () =>
      (named ? values.slice(0, -1) : values).map((_, index) => number(values, index)),
    );
    const use: ColorSpaceUse = { ...current, components, pattern };
    if (used) {
      this.state = target === 'fill' ? { ...this.state, fill: use } : { ...this.state, stroke: use };
    } else {
      this.select(target, use, step);
    }
  }

  private color(operator: string, values: ReadonlyArray<PdfDirectObject>, step: Step): boolean {
    if (operator === 'CS' || operator === 'cs') {
      const target = operator === 'cs' ? 'fill' : 'stroke';
      const previous = this.currentColour(target, step)?.components;
      this.select(target, this.colorSpace(step, nameBytes(values[0]), previous), step);
    } else if (operator === 'SC' || operator === 'SCN') {
      this.setColor('stroke', operator === 'SC' ? values.filter(value => value.kind !== 'name') : values, step);
    } else if (operator === 'sc' || operator === 'scn') {
      this.setColor('fill', operator === 'sc' ? values.filter(value => value.kind !== 'name') : values, step);
    } else if (operator === 'G' || operator === 'g') {
      this.device(operator === 'g' ? 'fill' : 'stroke', 'DeviceGray', values, step);
    } else if (operator === 'RG' || operator === 'rg') {
      this.device(operator === 'rg' ? 'fill' : 'stroke', 'DeviceRGB', values, step);
    } else if (operator === 'K' || operator === 'k') {
      this.device(operator === 'k' ? 'fill' : 'stroke', 'DeviceCMYK', values, step);
    } else {
      return false;
    }
    return true;
  }

  // 14.6, Table 320: BMC and BDC begin a sequence "terminated by a balancing EMC operator"; BDC's properties are "either an inline dictionary containing the property list or a name object associated with it in the Properties subdictionary".
  private marked(operator: string, values: ReadonlyArray<PdfDirectObject>, step: Step): boolean {
    if (operator === 'BMC' || operator === 'BDC') {
      if (this.markedContent.length >= MAX_STATE_DEPTH) {
        throw new ResourceLimitError('marked-content-depth', `marked content nests deeper than ${String(MAX_STATE_DEPTH)}`);
      }
      const [tag, list] = values;
      const named = list?.kind === 'name' ? this.resource(step, PROPERTIES, list.bytes) : undefined;
      const listed = list?.kind === 'name' ? this.deref(named) : list;
      const properties = dictionaryOf(listed);
      // 8.11.3.2: the sequence is optional content "only if the tag is OC and the dictionary operand is a valid optional content group or optional content membership dictionary", which "shall be a named resource listed in the Properties subdictionary".
      const marksOptional = operator === 'BDC' && named !== undefined && latin1(nameBytes(tag)) === 'OC';
      const optional = marksOptional && this.optionalContent !== undefined;
      const visibility = optional ? this.visibility(named) : 'none';
      const hides = visibility === 'hidden' || visibility === 'contested';
      const position = this.markedContent.length;
      let shown: MarkedContent['optionalContent'];
      if (visibility !== 'none') {
        shown = hides ? 'hidden' : 'visible';
      }
      this.markedContent = [
        ...this.markedContent,
        {
          id: this.markedContentIds++,
          tag: nameBytes(tag),
          properties,
          optionalContent: shown,
          ...(marksOptional && this.reached(named) !== undefined
            ? { optionalContentValue: named, optionalContentDepth: step.scope.optionalContentValues.length }
            : null),
          hiddenFrom: hides ? position : this.markedContent.at(-1)?.hiddenFrom,
          agreedFrom: visibility === 'hidden' ? position : this.markedContent.at(-1)?.agreedFrom,
          textObject: this.textObject,
        },
      ];
    } else if (operator === 'EMC') {
      const open = this.markedContent.at(-1);
      if (open === undefined || this.markedContent.length <= this.markedFloor) {
        this.warn('marked-content-unbalanced', `${step.where}: no marked-content sequence is open in this stream`, false);
        // Renderers end the sequence the drawing stream opened, which changes what optional content hides after it.
        if (this.optionalContent !== undefined && open?.hiddenFrom !== undefined) {
          this.ambiguity(`${step.where}: EMC would end a hidden sequence the drawing stream opened`);
        }
      } else {
        // 14.6: "each pair of matching operators (BMC … EMC, BDC … EMC, or BT … ET) shall be properly (separately) nested"; renderers end a sequence that is not at its EMC, and so does this. The crossing is reported only where optional content is read, which it can hide.
        if (this.optionalContent !== undefined && open.textObject !== this.textObject) {
          this.warn('marked-content-unbalanced', `${step.where}: the marked-content sequence crosses the boundary of a text object`, false);
        }
        this.markedContent = this.markedContent.slice(0, -1);
      }
    } else {
      return operator === 'MP' || operator === 'DP';
    }
    return true;
  }

  // 8.5.2, Table 59: path construction, with the points in user space transformed by the CTM as they are given.
  private construction(operator: string, values: ReadonlyArray<PdfDirectObject>): boolean {
    if (!CONSTRUCTION.has(operator)) {
      return false;
    }
    const at = (index: number): number => number(values, index);
    if (this.draw !== undefined) {
      this.record(operator, at);
    }
    // Only a cover handler is told of the path flattened, and of the clips made of such paths.
    if (this.handlers.cover === undefined) {
      return true;
    }
    // The path takes the CTM when its first segment is added; cm may not appear inside a path object (8.2; Annex L, Figure 9).
    this.path ??= new PathBuilder(this.state.ctm);
    const { path } = this;
    if (operator === 'm') {
      path.moveTo(at(0), at(1));
    } else if (operator === 'l') {
      path.lineTo(at(0), at(1));
    } else if (operator === 'c') {
      path.curveTo([at(0), at(1), at(2), at(3), at(4), at(5)]);
    } else if (operator === 'v') {
      const [x, y] = path.currentPoint() ?? [at(0), at(1)];
      path.curveTo([x, y, at(0), at(1), at(2), at(3)]);
    } else if (operator === 'y') {
      path.curveTo([at(0), at(1), at(2), at(3), at(2), at(3)]);
    } else if (operator === 'h') {
      path.close();
    } else if (operator === 're') {
      path.rectangle([at(0), at(1), at(2), at(3)]);
    } else {
      return false;
    }
    return true;
  }

  // Table 59, as the recorder keeps it for a draw handler, with every segment and curve.
  private record(operator: string, at: (index: number) => number): void {
    this.rawPath ??= new PathRecorder(this.state.ctm, this.maxPathPoints);
    const raw = this.rawPath;
    this.recorded = undefined;
    if (operator === 'm') {
      raw.moveTo(at(0), at(1));
    } else if (operator === 'l') {
      raw.lineTo(at(0), at(1));
    } else if (operator === 'c') {
      raw.curveTo([at(0), at(1), at(2), at(3), at(4), at(5)]);
    } else if (operator === 'v') {
      const [x, y] = raw.currentPoint() ?? [at(0), at(1)];
      raw.curveTo([x, y, at(0), at(1), at(2), at(3)]);
    } else if (operator === 'y') {
      raw.curveTo([at(0), at(1), at(2), at(3), at(2), at(3)]);
    } else if (operator === 'h') {
      raw.close();
    } else {
      raw.rectangle([at(0), at(1), at(2), at(3)]);
    }
  }

  private recordedPath(raw: PathRecorder): RawPath {
    this.recorded ??= raw.path();
    return this.recorded;
  }

  // The recorded path as a draw handler is given it: without its points when it has more lines, curves and closing lines than `most`, since such a path is refused from its verbs alone, its verbs then taken from the copy already made or else copied alone; the copy without points is not kept, so that a paint and a clip of the same path, whose bounds differ, each get their own.
  private drawnPath(raw: PathRecorder, most: number | undefined): RawPath {
    if (most === undefined || raw.segments <= most) {
      return this.recordedPath(raw);
    }
    const { recorded } = this;
    return recorded === undefined ? raw.verbsOnly() : { matrix: recorded.matrix, verbs: recorded.verbs, points: new Float64Array(0) };
  }

  // What a path-painting operator draws, closing the path first for s, b and b* (Table 60); nothing when no path was built.
  private pathShape(operator: string): DrawShape | undefined {
    const raw = this.rawPath;
    if (raw === undefined) {
      return undefined;
    }
    if (CLOSING_PAINTS.has(operator)) {
      raw.close();
      this.recorded = undefined;
    }
    return { kind: 'path', path: this.drawnPath(raw, this.maxDrawnPathSegments), rule: EVEN_ODD_PAINTS.has(operator) ? 'even-odd' : 'nonzero' };
  }

  // 8.5.4: "After the path has been painted, the clipping path in the graphics state shall be set to the intersection of the current clipping path and the newly constructed path."
  private endPath(scope: Scope): void {
    if (this.pendingClip !== undefined) {
      if (this.path !== undefined) {
        this.state = { ...this.state, clip: this.state.clip.intersect(this.path, this.pendingClip) };
      }
      if (this.rawPath !== undefined) {
        this.addDrawClip(
          {
            kind: 'path',
            path: this.drawnPath(this.rawPath, this.maxDrawnClipSegments),
            rule: this.pendingClip,
            origin: 'content',
            parent: this.state.drawClip,
          },
          scope,
        );
      }
    }
    this.pendingClip = undefined;
    this.path = undefined;
    this.rawPath = undefined;
    this.recorded = undefined;
  }

  // 12.7.2, Table 218: the interactive form dictionary's NeedAppearances.
  private needAppearances(): boolean {
    const catalog = dictionaryOf(this.deref(this.document.structure.trailer.get(ROOT)));
    const flag = this.deref(dictionaryOf(this.deref(catalog?.get(ACRO_FORM)))?.get(NEED_APPEARANCES));
    return flag?.kind === 'boolean' && flag.value;
  }

  // 12.5.5: the normal appearance of each chosen annotation, a single stream or the state of a subdictionary that AS names, drawn under the matrix AA; an appearance that is missing or that a reader constructs is reported.
  drawAnnotations(page: PageEntry, pageScope: Scope, mode: 'printable' | 'all' | 'view'): void {
    const entry = dictionaryOf(this.deref(page.reference))?.get(ANNOTS);
    const annotations = this.deref(entry);
    const { changes } = this.document.objects;
    const edited = changes.has(entry?.kind === 'reference' ? entry.objectNumber : page.reference.objectNumber);
    let needAppearances: boolean | undefined;
    for (const [index, item] of annotations?.kind === 'array' ? annotations.items.entries() : []) {
      if (edited) {
        currentMeter().charge(EDITED_ANNOTATION_BYTES);
      }
      const annotation = dictionaryOf(this.deref(item));
      const flags = this.deref(annotation?.get(FLAGS));
      const { printable, hidden: hiddenFlag, noView } = annotationFlags(flags);
      // 12.5.3: F "is an integer"; a renderer reads another number as flags.
      if (mode !== 'all' && flags !== undefined && flags.kind !== 'integer') {
        this.ambiguity(`annotation ${String(index)}: its flags are not an integer`);
      }
      // Table 165: Hidden, "do not display or print the annotation", and NoView, "Do not display the annotation on the screen".
      if (annotation === undefined || (mode === 'printable' && !printable) || (mode === 'view' && (hiddenFlag || noView))) {
        continue;
      }
      const normal = dictionaryOf(this.deref(annotation.get(APPEARANCE)))?.get(NORMAL_APPEARANCE);
      const resolved = this.deref(normal);
      const state = this.deref(annotation.get(APPEARANCE_STATE));
      let value = normal;
      if (resolved?.kind === 'dictionary') {
        value = state?.kind === 'name' ? resolved.entries.get(state.bytes) : undefined;
      }
      const stream = this.deref(value);
      const rectangle = this.rectangleOf(annotation.get(RECT));
      const drawable = stream?.kind === 'stream' && rectangle !== undefined;
      const { missingAppearance } = this.handlers;
      // What only the report of a missing appearance needs is read only for a handler, so that callers without one see what they saw before it existed.
      if (!drawable && missingAppearance === undefined) {
        continue;
      }
      // 8.11.3.3: an annotation with an OC entry is visible "only if the flags have the appropriate settings and the group or membership dictionary indicates it shall be visible"; 8.11.3.1 lets a reader skip one that is hidden.
      // Ghostscript 10.05.1 ignores an annotation's OC entry when printing, so what it hides is contested.
      const visibility = this.optionalContent === undefined ? 'none' : this.visibility(annotation.get(OPTIONAL_CONTENT));
      const hidden: Hiding = visibility === 'hidden' || visibility === 'contested' ? 'contested' : false;
      const where = `the appearance of annotation ${String(index)}`;
      let decoded: StreamBytes | undefined;
      if (missingAppearance !== undefined) {
        // A stream that cannot be decoded draws nothing, and is reported as a missing one, for a widget under NeedAppearances too, since no appearance it has is drawn.
        decoded =
          stream?.kind === 'stream' && rectangle !== undefined ? this.decoded(stream, where, value?.kind === 'reference' ? value : undefined) : undefined;
        const undecodable = stream?.kind === 'stream' && rectangle !== undefined && decoded === undefined;
        const subtype = this.deref(annotation.get(SUBTYPE));
        const widget = subtype?.kind === 'name' && latin1(subtype.bytes) === 'Widget';
        if (widget) {
          needAppearances ??= this.needAppearances();
        }
        const constructed = widget && needAppearances === true;
        if (constructed || decoded === undefined) {
          // Kept for the report alone: no appearance is drawn here, so `optionalContentNamed`, which names what the drawn content reaches, is not called.
          const recorded = this.recording ? annotation.get(OPTIONAL_CONTENT) : undefined;
          stopAt(
            missingAppearance({
              index,
              printable,
              hidden: hidden !== false,
              contested: hidden === 'contested',
              reason: constructed && !undecodable ? 'need-appearances' : 'no-normal-appearance',
              sequence: this.sequence++,
              ...(recorded === undefined ? null : { optionalContentValue: recorded }),
            }),
          );
        }
        if (decoded === undefined) {
          continue;
        }
      }
      if (stream?.kind !== 'stream' || rectangle === undefined) {
        continue;
      }
      const drawing: FormDrawing = {
        source: { kind: 'annotation', index, printable },
        base: { ...INITIAL_STATE, ctm: this.appearanceMatrix(stream, rectangle) },
        parent: [],
        colour: 'used',
        markedContent: 'fresh',
        hidden,
        skippable: hidden !== false,
        // 8.11.3.3: the annotation's OC entry applies to its whole appearance.
        optionalContentValue: this.reached(annotation.get(OPTIONAL_CONTENT)),
      };
      // With a draw handler, an error read as unreadable content, from the draw handler or another, ends the appearance as it ends a content stream, and the next annotation is drawn; without one, such an error leaves as it did before draw events existed.
      try {
        this.drawForm(where, { value, stream, parentScope: pageScope, drawing, decoded });
      } catch (error: unknown) {
        if (this.draw === undefined || !unreadable(error)) {
          throw error;
        }
        this.warn('content-unreadable', `${where} cannot be drawn further: ${error.message}`, true, error.reason);
      }
    }
  }

  // 12.5.5, Algorithm: the BBox transformed by Matrix, "the smallest upright rectangle that encompasses this quadrilateral", is mapped onto Rect by A; Do then applies Matrix, making AA = Matrix × A. An empty box along an axis is not scaled along it.
  private appearanceMatrix(stream: PdfStream, [left, bottom, right, top]: readonly [number, number, number, number]): Matrix {
    const matrix = this.matrixOf(stream.dictionary.get(MATRIX)) ?? IDENTITY;
    const [x1, y1, x2, y2] = this.rectangleOf(stream.dictionary.get(BBOX)) ?? [0, 0, 0, 0];
    const corners = [transformPoint(matrix, x1, y1), transformPoint(matrix, x2, y1), transformPoint(matrix, x2, y2), transformPoint(matrix, x1, y2)];
    const xs = corners.map(([x]) => x);
    const ys = corners.map(([, y]) => y);
    const [boxLeft, boxBottom] = [Math.min(...xs), Math.min(...ys)];
    const [width, height] = [Math.max(...xs) - boxLeft, Math.max(...ys) - boxBottom];
    const scaleX = width === 0 ? 1 : (right - left) / width;
    const scaleY = height === 0 ? 1 : (top - bottom) / height;
    return [scaleX, 0, 0, scaleY, left - boxLeft * scaleX, bottom - boxBottom * scaleY];
  }

  // A colour that paints over what is below: not a pattern, whose cells may leave gaps, and not only None colorants, since 8.6.6.4 says "The special colorant name None shall not produce any visible output" and 8.6.6.5 that a None component "shall never be painted"; an Indexed space paints in its base (8.6.6.3).
  private opaque(space: PdfObject | undefined, depth = 0): boolean {
    if (space?.kind === 'name') {
      return space.bytes.length !== PATTERN.length || latin1(space.bytes) !== 'Pattern';
    }
    if (space?.kind !== 'array' || depth > 2) {
      return false;
    }
    const [family, second] = space.items;
    const familyName = family?.kind === 'name' ? latin1(family.bytes) : undefined;
    if (familyName === 'Separation') {
      return !nameEquals(this.deref(second), 'None');
    }
    if (familyName === 'DeviceN') {
      const names = this.deref(second);
      if (names?.kind !== 'array') {
        return true;
      }
      return !paintsNone(names, this.document.objects, () =>
        names.items.every(name => {
          chargeItems(1);
          return nameEquals(this.deref(name), 'None');
        }),
      );
    }
    if (familyName === 'Indexed') {
      return this.opaque(this.deref(second), depth + 1);
    }
    return familyName !== undefined && familyName !== 'Pattern';
  }

  // 11.7.4.5, Table 149: whether an overprinting fill still paints every process colorant, and so hides what they showed. In overprint mode 1 a DeviceCMYK component of 0 leaves its colorant (8.6.7); renderers read an ICCBased space of four components in the same way or not, and an Indexed space gives no component here, so both count as leaving one unless every component is known to be above 0. Ghostscript 10.05.1 reads a component below 0, which 8.6.8, Table 74, does not allow, as 0.
  private paintsProcess({ space, components }: ColorSpaceUse): boolean {
    const count = processComponents(value => (value?.kind === 'stream' ? value : this.quietly(value)), space);
    return count !== undefined && (count !== 4 || this.state.overprintMode === 0 || (components.length === 4 && components.every(component => component > 0)));
  }

  // Only fills that mark the page count: not those in a pattern cell, a glyph procedure or a soft mask's group.
  private cover(scope: Scope): void {
    const { fillAlpha, blendMode, softMask, fill, fillOverprint, clip, group } = this.state;
    if (fillAlpha !== 1 || blendMode !== 'Normal' || softMask !== undefined || !this.opaque(fill.space)) {
      return;
    }
    // Reading a colour space can report warnings and charge work even when no cover is collected.
    if (this.handlers.cover === undefined || group.alpha !== 1 || group.blendMode !== 'Normal' || group.softMasked) {
      return;
    }
    if (scope.context.sources.some(source => source.kind === 'tiling-pattern' || source.kind === 'type3-glyph' || source.kind === 'soft-mask')) {
      return;
    }
    if (fillOverprint && !this.paintsProcess(fill)) {
      return;
    }
    for (const rectangle of this.path?.axisAlignedRectangles() ?? []) {
      const [left, bottom, right, top] = rectangle;
      const placed = clip.classifyQuad([left, bottom, right, bottom, right, top, left, top]);
      if (placed !== 'outside' && placed !== 'unknown') {
        stopAt(this.handlers.cover({ rectangle, clip, leavesSpots: fillOverprint, context: scope.context, sequence: this.sequence++ }));
      }
    }
  }

  private painting(operation: ContentOperation<MemoryStreamBytes>, values: ReadonlyArray<PdfDirectObject>, step: Step): void {
    const { scope } = step;
    const { operator } = operation;
    const paint = PATH_PAINTS.get(operator);
    if (paint !== undefined) {
      const hidden = this.hiddenIn(scope);
      const shape = this.draw === undefined ? undefined : this.pathShape(operator);
      this.paintWith(
        paint,
        paint === 'stroke' ? this.state.stroke : this.state.fill,
        paint === 'fill-stroke' ? this.state.stroke : undefined,
        step,
        hidden,
        shape,
      );
      // A hidden fill is not drawn, so it covers nothing.
      if (paint !== 'stroke' && hidden === false) {
        this.cover(scope);
      }
      this.endPath(scope);
    } else if (operator === 'W' || operator === 'W*') {
      this.pendingClip = operator === 'W' ? 'nonzero' : 'even-odd';
    } else if (operator === 'n') {
      if (this.pendingClip !== undefined) {
        this.emitPaint('clip', [this.state.fill, this.state.stroke], scope);
      }
      this.endPath(scope);
    } else if (operator === 'Do') {
      this.xObject(step, nameBytes(values[0]));
    } else if (operator === 'sh') {
      this.shading(step, nameBytes(values[0]));
    } else if (operator === 'BI' && operation.inlineImage !== undefined) {
      this.inlineImage(step, operation.inlineImage);
    }
  }

  private imageUse(value: PdfDirectObject | undefined): ColorSpaceUse {
    return { space: value === undefined ? undefined : this.deref(value), resourceName: undefined, components: [], pattern: undefined };
  }

  private xObject(step: Step, name: Uint8Array): void {
    const { scope, where } = step;
    const revision = this.document.objects.objectRevision;
    const value = this.resource(step, XOBJECT, name);
    const object = this.deref(value);
    if (object?.kind !== 'stream') {
      if (value !== undefined) {
        this.warn('resource-missing', `${where}: the XObject resource ${latin1(name)} is not a stream`, true);
      }
      return;
    }
    const subtype = this.deref(object.dictionary.get(SUBTYPE));
    // Table 95 and Table 89: a form's Subtype is Form and an image's Image, compared by bytes so that a long name costs no more than a short one.
    const kind = subtype?.kind !== 'name' ? undefined : nameIs(subtype.bytes, 'Form') ? 'Form' : nameIs(subtype.bytes, 'Image') ? 'Image' : undefined;
    if (kind === undefined) {
      const neither = `${where}: the XObject ${latin1(name)} is neither a form nor an image`;
      this.ambiguity(neither);
      // 8.8.2: a PostScript XObject is meant for a PostScript printer alone, so what it leaves out is not missing; Ghostscript 10.05.1 draws a form without a Subtype.
      if (subtype?.kind !== 'name' || !nameIs(subtype.bytes, 'PS')) {
        this.warn('resource-missing', neither, true);
      }
      return;
    }
    // 8.11.3.3: a form's or image's visibility is that of its own OC entry "along with the current visibility state in the context in which the XObject is invoked"; 8.11.3.1 lets a reader skip one its own entry hides.
    const visibility = this.optionalContent === undefined ? 'none' : this.visibility(object.dictionary.get(OPTIONAL_CONTENT));
    const own: Hiding = visibility === 'hidden' || (visibility === 'contested' && 'contested');
    const hidden = hiding(own, this.hiddenIn(scope));
    const optionalContentValue = this.reached(object.dictionary.get(OPTIONAL_CONTENT));
    if (kind === 'Form') {
      const reference = value?.kind === 'reference' ? value : undefined;
      const { sources, colour } = scope.context;
      const drawing: FormDrawing = {
        source: { kind: 'form', reference },
        base: this.state,
        parent: sources,
        colour,
        markedContent: 'inherit',
        hidden,
        skippable: scope.skippable || own !== false,
        optionalContentValue,
      };
      const key = this.memo === undefined || reference === undefined ? undefined : this.formKey(step, reference, hidden, revision);
      if (key === undefined) {
        this.drawForm(where, { value, stream: object, parentScope: scope, drawing });
      } else {
        this.memoised(key, revision, () => {
          this.drawForm(where, { value, stream: object, parentScope: scope, drawing });
        });
      }
      return;
    }
    // 8.11.3.3: the image's OC entry applies to the image, and to the cells of a tiling pattern an image mask paints with.
    let imageStep = step;
    if (optionalContentValue !== undefined) {
      imageStep = new Step({ ...scope, optionalContentValues: [...scope.optionalContentValues, optionalContentValue] }, step.firstRead);
      imageStep.operation = step.operation;
    }
    // 8.9.5, Table 89, ImageMask: "unmasked areas shall be painted using the current nonstroking colour".
    const mask = this.deref(object.dictionary.get(IMAGE_MASK));
    if (mask?.kind === 'boolean' && mask.value) {
      this.maskBits(where, this.deref(object.dictionary.get(BITS_PER_COMPONENT)));
      // Table 89: an image mask "shall not" have a ColorSpace; Ghostscript 10.05.1 paints one whose ImageMask is an indirect object and that has one as an image.
      if (object.dictionary.get(IMAGE_MASK)?.kind === 'reference' || object.dictionary.get(COLOR_SPACE) !== undefined) {
        this.ambiguity(`${where}: an image mask with a ColorSpace or an indirect ImageMask`);
      }
      this.paintWith('image-mask', this.state.fill, undefined, imageStep, hidden, this.imageShape(object, value));
    } else {
      this.emitPaint('image', [this.imageUse(object.dictionary.get(COLOR_SPACE))], imageStep.scope, hidden, this.imageShape(object, value));
    }
  }

  private imageShape(image: PdfStream, value: PdfDirectObject | undefined): DrawShape | undefined {
    return this.draw === undefined ? undefined : { kind: 'image', image, reference: value?.kind === 'reference' ? value : undefined };
  }

  // The key of a draw of a form that can be skipped, or undefined for a form an edit set or added, whose data its caller may change without an edit, and for a draw under a current transformation matrix that is not finite or in a tiling cell a paint under one draws, whose paints a consumer reports as having no position, which the key, leaving out the matrix, cannot tell from a draw under a finite one. Its parts other than colours and sources are a few numbers each, and colours and sources are described once for each object, so a key costs a bounded amount whatever the content.
  private formKey({ scope }: Step, reference: PdfReference, hidden: Hiding, revision: number): string | undefined {
    if (this.memo === undefined || this.document.objects.changes.has(reference.objectNumber) || !finiteMatrix(this.state.ctm) || this.unplacedCells > 0) {
      return undefined;
    }
    const key = this.memo.key({
      reference: referenceKey(reference),
      revision,
      depth: this.depth,
      active: this.activeStreams,
      sources: scope.context.sources,
      colour: scope.context.colour,
      resourceChain: scope.resourceChain,
      inherited: scope.inherited,
      hidden,
      markedContent: this.markedContent,
      state: this.state,
    });
    return key;
  }

  // Skips a draw whose key a first run stored, counting that run's paints for the cells and glyph procedures around it and how shallow its events were, unless the handler says one of them would end a wait, since a consumer can pair an earlier event with the next one at its depth or shallower and its response can call out to code that edits the document; otherwise draws, and stores the run unless the document was edited during it, it read a stream an edit set or added, whose data the caller may change without an edit, an error read as unreadable content came from the paint handler or a font load, either of which may succeed at the next draw, it made a Type 3 glyph's text paint in a colour, which a consumer pairs with the events after it, or it made a paint event under a current transformation matrix that is not finite, which a draw in an equal state at a smaller matrix would not make. It counts each draw it skips, and each run it would store that the memo is too full to hold.
  private memoised(key: string, revision: number, draw: () => void): void {
    const known = this.memo?.get(key);
    const outer = this.shallowest;
    if (known !== undefined && (known.shallowest === undefined || this.handlers.endsWait?.(known.shallowest) !== true)) {
      for (const counter of this.counters) {
        counter.paints += known.paints;
        counter.visible += known.visible;
        counter.seen += known.seen;
      }
      if (known.shallowest !== undefined) {
        this.shallowest = Math.min(outer ?? Infinity, known.shallowest);
      }
      this.skippedDraws++;
      return;
    }
    const counter: PaintCount = { paints: 0, visible: 0, seen: 0 };
    const glyphPaints = this.colouredGlyphPaints;
    const unplacedPaints = this.unplacedPaints;
    const editedReads = this.editedReads;
    const failedCallouts = this.failedCallouts;
    this.counters.push(counter);
    this.shallowest = undefined;
    let shallowest: number | undefined;
    try {
      draw();
    } finally {
      this.counters.pop();
      shallowest = this.restoreShallowest(outer);
    }
    if (
      this.document.objects.objectRevision === revision &&
      this.colouredGlyphPaints === glyphPaints &&
      this.unplacedPaints === unplacedPaints &&
      this.editedReads === editedReads &&
      this.failedCallouts === failedCallouts
    ) {
      if (this.memo?.store(key, { ...counter, shallowest }) === 'full') {
        this.drawsPastBounds++;
      }
    }
  }

  // 8.6.6.3: a consumer reads an Indexed space's lookup for each paint in it, and 8.6.6.4 and 8.6.6.5 call a Separation or DeviceN space's tint transform, the same fourth entry, for each colour, so a stream an edit set or added there, whose data the caller may change without an edit, is a read of it at each such paint. The entry is counted without reading the space's family, which can read an object no paint reads.
  private countEditedColourEntries(colorSpaces: ReadonlyArray<ColorSpaceUse>): void {
    const { changes } = this.document.objects;
    if (changes.size === 0) {
      return;
    }
    for (const { space } of colorSpaces) {
      const entry = space?.kind === 'array' ? space.items[3] : undefined;
      if (entry?.kind === 'reference' && changes.has(entry.objectNumber)) {
        this.editedReads++;
      }
    }
  }

  // Ends a run begun with no paint event: returns the fewest sources of a paint event it made, and makes the outer run's count include them.
  private restoreShallowest(outer: number | undefined): number | undefined {
    const inner = this.shallowest;
    this.shallowest = inner === undefined ? outer : Math.min(outer ?? Infinity, inner);
    return inner;
  }

  // 8.7.4.2: sh paints the shading named in the Shading resources, in the shading dictionary's ColorSpace (8.7.4.3, Table 78).
  private shading(step: Step, name: Uint8Array): void {
    const value = this.resource(step, SHADING, name);
    const object = this.deref(value);
    const shading = dictionaryOf(object);
    if (shading !== undefined && object !== undefined) {
      const shape: DrawShape | undefined =
        this.draw === undefined ? undefined : { kind: 'shading', shading: object, reference: value?.kind === 'reference' ? value : undefined };
      this.emitPaint('shading', [this.imageUse(shading.get(COLOR_SPACE))], step.scope, undefined, shape);
    }
  }

  // Whether every renderer ends the data of an inline image where this does (`endsWhereRenderersEnd`). The data is a view of the stream that holds EI.
  private endsPlainly(step: Step, image: InlineImage<MemoryStreamBytes>, space: InlineImageSpace): boolean {
    const position = step.operation.imagePosition;
    if (position === undefined) {
      return false;
    }
    return endsWhereRenderersEnd(position.source, position.start, image.data, directValues(image.parameters), space, {
      maxDecodedBytes: this.document.maxDecodedBytes,
      meter: currentMeter(),
      warn: (): void => {
        // What a decode warns of leaves where the data ends as it is.
      },
    });
  }

  private checkInlineImageEnd(step: Step, image: InlineImage<MemoryStreamBytes>, space: InlineImageSpace): void {
    try {
      if (!this.endsPlainly(step, image, space)) {
        this.ambiguity(`${step.where}: renderers end the data of the inline image in other places`);
      }
    } catch (error: unknown) {
      if (!(error instanceof ResourceLimitError) || error.reason !== 'max-decoded-bytes') {
        throw error;
      }
      this.warn('inline-image-decode-limit', `${step.where}: the inline image exceeds maxDecodedBytes (${String(this.document.maxDecodedBytes)} bytes)`, true);
    }
  }

  // What the colour space of an inline image that is not an image mask gives its data, from the operand and the space it names.
  private inlineSpace(operand: ContentOperand | undefined, use: ColorSpaceUse | undefined): InlineImageSpace {
    if (operand === undefined || operand.kind === 'stray-delimiter') {
      return { kind: 'absent' };
    }
    // Ghostscript 10.05.1, MuPDF 1.25.1 and Poppler 25.03 read the name Pattern as the family, not as a resource.
    if (operand.kind === 'name' && latin1(operand.bytes) === 'Pattern') {
      return { kind: 'pattern' };
    }
    const space = use?.space;
    if (space === undefined) {
      return { kind: operand.kind === 'name' ? 'unnamed' : 'unknown' };
    }
    const read = (value: PdfObject | undefined): PdfObject | undefined => (value?.kind === 'reference' ? this.deref(value) : value);
    if (colorSpaceFamily(read, space) === 'Pattern') {
      return { kind: 'pattern' };
    }
    const count = componentCount(read, space);
    return count === undefined ? { kind: 'unknown' } : { kind: 'components', count };
  }

  private inlineImage(step: Step, image: InlineImage<MemoryStreamBytes>): void {
    const { scope } = step;
    const parameter = (keys: ReadonlyArray<string>): ContentOperand | undefined => {
      for (let index = 0; index + 1 < image.parameters.length; index += 2) {
        const key = image.parameters[index];
        if (key?.kind === 'name' && keys.includes(latin1(key.bytes))) {
          return image.parameters[index + 1];
        }
      }
      return undefined;
    };
    const mask = parameter(['IM', 'ImageMask']);
    const isMask = mask?.kind === 'boolean' && mask.value;
    const bits = parameter(['BPC', 'BitsPerComponent']);
    const maskBits = bits?.kind === 'stray-delimiter' ? undefined : bits;
    const space = isMask ? undefined : parameter(['CS', 'ColorSpace']);
    let use: ColorSpaceUse | undefined;
    if (space?.kind === 'name') {
      const family = INLINE_FAMILIES.get(latin1(space.bytes));
      // 8.9.7: the value "may also be the name of a colour space in the ColorSpace subdictionary of the current resource dictionary".
      use =
        family === undefined
          ? { space: this.deref(this.resource(step, COLOR_SPACE, space.bytes)), resourceName: space.bytes, components: [], pattern: undefined }
          : { space: pdfName(family), resourceName: undefined, components: [], pattern: undefined };
    } else if (space !== undefined && space.kind !== 'stray-delimiter') {
      use = this.imageUse(space);
    }
    // An image mask of other than 1 bit a sample, whose data renderers also end in other places, is reported as such below.
    const reportedBits = isMask && maskBits !== undefined && numberOf(maskBits) !== 1;
    if (this.handlers.ambiguous !== undefined && !reportedBits) {
      this.checkInlineImageEnd(step, image, isMask ? { kind: 'components', count: 1 } : this.inlineSpace(space, use));
    }
    // 8.9.7, Table 93 gives each key an abbreviation; renderers choose differently among a key written more than once, in either form.
    const counts = new Map<string, number>();
    for (let index = 0; index + 1 < image.parameters.length; index += 2) {
      const key = image.parameters[index];
      const name = key?.kind === 'name' ? (INLINE_KEYS.get(latin1(key.bytes)) ?? latin1(key.bytes)) : '';
      counts.set(name, (counts.get(name) ?? 0) + 1);
    }
    for (const count of counts.values()) {
      if (count > 1) {
        this.ambiguity(`${step.where}: an inline image writes a key more than once`);
        break;
      }
    }
    const shape = this.draw === undefined ? undefined : inlineShape(image);
    if (isMask) {
      this.maskBits(step.where, maskBits);
      this.paintWith('inline-image-mask', this.state.fill, undefined, step, undefined, shape);
      return;
    }
    this.emitPaint('inline-image', use === undefined ? [] : [use], scope, undefined, shape);
  }
}

// An inline image with its parameters under their full key names (Table 93), copied, since the reader reuses its operand arrays. A key the table does not abbreviate keeps its own bytes, which need not make a name a writer may write (7.3.5, Annex C, Table C.1), so that such a key is ignored as any unknown key is.
const inlineShape = (image: InlineImage<MemoryStreamBytes>): DrawShape => {
  const entries: Array<readonly [Uint8Array, PdfDirectObject]> = [];
  for (let index = 0; index + 1 < image.parameters.length; index += 2) {
    const key = image.parameters[index];
    const value = image.parameters[index + 1];
    if (key?.kind === 'name' && value !== undefined && value.kind !== 'stray-delimiter') {
      const full = key.bytes.length <= LONGEST_INLINE_KEY ? INLINE_KEYS.get(latin1(key.bytes)) : undefined;
      entries.push([full === undefined ? copiedBytes(key.bytes, 'the bytes of a name') : pdfName(full).bytes, value]);
    }
  }
  return { kind: 'inline-image', image: { ...image, parameters: [...image.parameters] }, parameters: parsedDictionaryEntries(entries) };
};

interface PageResources {
  readonly resources: PdfDictionaryEntries | undefined;
  readonly owner: string;
}

// 7.8.3: the page's resource dictionary "shall be designated by the page dictionary’s Resources or is inherited".
const pageResources = (
  interpreter: Interpreter,
  page: PageEntry,
  { document, cache }: { document: DocumentInternals; cache: InheritedCache },
): PageResources => {
  try {
    const found = inherited(document.objects, page, { key: RESOURCES, cache });
    const owner = pageResourcesOwner(found, page);
    const object = found === undefined ? undefined : document.objects.deref(found.value);
    interpreter.dictionaryExpected(object, 'the page', 'its Resources');
    interpreter.repeatedKeys(object);
    const resources = dictionaryOf(object);
    if (found !== undefined && resources === undefined) {
      interpreter.warn('resource-missing', 'the Resources of the page is not a dictionary', true);
    }
    return { resources, owner };
  } catch (error: unknown) {
    if (!unreadable(error)) {
      throw error;
    }
    interpreter.warn('content-unreadable', `the Resources of the page cannot be read: ${error.message}`, true, error.reason);
    return { resources: undefined, owner: referenceKey(page.reference) };
  }
};

/**
 * Interprets a page's content: the graphics state, colour, text state and text positioning, calling the handlers with each paint, text-show and colour-space selection event in content order, until a handler returns `stop`.
 * Each page can hold at most 65,536 dash and colour values in arrays of more than 4 values created by content across its current and saved graphics states in all open streams, with shared arrays counted once. Past that it throws ResourceLimitError `graphics-state-operands`.
 * Damaged content never throws: it becomes warnings and `complete: false`. A page index that is not a page, an annotations mode outside the type, or a limit that is not a non-negative safe integer throws InvalidArgumentError, and a decoded size past the document's limits, content past the interpreter's limits or optional content past the reader's limits ResourceLimitError.
 */
export const interpretPage = (document: DocumentInternals, pageIndex: number, options: InterpretOptions = {}): InterpretResult => {
  const page = Number.isInteger(pageIndex) ? document.pages[pageIndex] : undefined;
  if (page === undefined) {
    throw new InvalidArgumentError(`page index ${shownValue(pageIndex)} is not a page of this document, which has ${String(document.pages.length)}`);
  }
  const annotations = options.annotations ?? 'none';
  // A mode outside the type, as a caller without type checking can pass, is refused rather than drawn as 'all'.
  if (!ANNOTATION_MODES.includes(annotations) && !(annotations === 'view' && options.draw !== undefined)) {
    throw new InvalidArgumentError(`annotations ${shownValue(annotations)} is not one of ${ANNOTATION_MODES.join(', ')}`);
  }
  if (options.maxGlyphs !== undefined && (!Number.isSafeInteger(options.maxGlyphs) || options.maxGlyphs < 0)) {
    throw new InvalidArgumentError('maxGlyphs must be a non-negative safe integer');
  }
  const forms = options.forms ?? 'every-draw';
  if (!FORM_MODES.includes(forms)) {
    throw new InvalidArgumentError(`forms ${shownValue(forms)} is not one of ${FORM_MODES.join(', ')}`);
  }
  // A skipped draw makes none of these events, and the key leaves out what they report beyond paints, such as whether a selection is skippable.
  if (
    forms === 'once-per-state' &&
    [options.select, options.text, options.cover, options.fontKey, options.glyph, options.draw, options.optionalContentNamed].some(
      handler => handler !== undefined,
    )
  ) {
    throw new InvalidArgumentError('forms once-per-state is refused with a select, text, cover, fontKey, glyph, optionalContentNamed or draw handler');
  }
  // A cache made here is the call's own, so it takes through `held` as the interpretation does and gives back when it ends.
  const fonts = options.fonts ?? new FontCache(document, undefined, 'least-recently-used', 'all', options.held);
  const interpreter = new Interpreter(document, options, fonts);
  const stopKeeping = interpreter.keepSelectedFonts();
  try {
    return interpretWith(interpreter, document, page, options, annotations);
  } finally {
    stopKeeping();
    interpreter.releaseHeld();
    if (fonts !== options.fonts) {
      fonts.releaseHeld();
    }
  }
};

// Interprets a page with an interpreter made for it.
const interpretWith = (
  interpreter: Interpreter,
  document: DocumentInternals,
  page: PageEntry,
  options: InterpretOptions,
  annotations: NonNullable<InterpretOptions['annotations']>,
): InterpretResult => {
  const { resources, owner } = pageResources(interpreter, page, { document, cache: options.inheritance ?? createInheritedCache() });
  interpreter.setPage({ resources, owner });
  const content = pageContent(document, page);
  for (const { detail, reason } of content.problems) {
    interpreter.warn('content-unreadable', detail, true, reason);
  }
  const scope: Scope = {
    resources,
    resourceChain: [resources],
    inherited: resources,
    owner,
    context: { sources: [{ kind: 'page' }], colour: 'used' },
    label: stream => `content stream ${String(content.indexes[stream] ?? stream)}`,
    initial: INITIAL_STATE,
    pageText: true,
    hidden: false,
    skippable: false,
    optionalContentValues: [],
  };
  try {
    // The page, the page tree nodes it inherits from and the catalog, which renderers read differently where one repeats a key.
    const nodes = [page.reference, ...ancestorsOf(page)];
    const read: Array<PdfObject | undefined> = [];
    for (const reference of [...nodes, document.structure.trailer.get(ROOT)]) {
      const object = interpreter.quietly(reference);
      interpreter.repeatedKeys(object);
      read.push(object);
    }
    // The page and the nodes above it as they were just read, so that the checks of a handler that asks read none of them again.
    interpreter.pageType(read[0]);
    interpreter.inheritance(nodes, read);
    interpreter.commentsAcrossStreams(content.streams);
    interpreter.run(content.streams, scope);
    interpreter.dropStreamMasks();
    interpreter.finish();
    if (annotations !== 'none') {
      interpreter.drawAnnotations(page, scope, annotations);
    }
  } catch (error: unknown) {
    if (error !== STOPPED) {
      throw error;
    }
    return interpreter.result(true);
  }
  return interpreter.result(false);
};
