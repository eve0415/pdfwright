import { readLimit } from '../error/optionReader.ts';
import { MAX_OPERATIONS } from '../parse/contentOperations.ts';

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
export const SHOWN_SLOT_HELD_BYTES = 16;

/** The bytes a shown string whose glyphs are kept for a paint, a glyph procedure or a text handler is counted through `InterpretOptions.held` for each glyph, before the arrays are made: six 8-byte numbers of its text matrix and a byte for whether its position is known. */
export const SHOWN_GLYPH_HELD_BYTES = 49;

/** The bytes such a string's two typed arrays are counted beside their elements. */
export const SHOWN_ARRAYS_HELD_BYTES = 256;

/** The points `InterpretOptions.kept.clipCopies` counts each glyph of a text clip as: four, for the six numbers of the glyph's matrix and the fields that name the glyph, since `walkGeometry`, which counts a point at 88 bytes, measured its copy of a glyph at 274 bytes, above the 264 of three points. */
export const CLIP_COPY_GLYPH_POINTS = 4;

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
export const TINT_BYTES = 8;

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

/** The default for `InterpretOptions.maxGlyphs`, and for the option of that name of the calls that pass it on: 1,000,000. */
export const DEFAULT_MAX_GLYPHS = 1_000_000;

/** The number of resource chains a page interpretation can build before it empties the memo in `bounded` mode or starts charging new chains in `all` mode. */
export const MAX_KEPT_RESOURCE_CHAINS = 4096;

/**
 * The processed bytes charged before a resource chain is built past MAX_KEPT_RESOURCE_CHAINS in `all` mode, beside RESOURCE_CHAIN_ENTRY_BYTES for each dictionary, to account for the chain and the records a paint walk can keep for it.
 * Measured under V8 in Node 26 as heap and ArrayBuffer bytes after a forced collection, on pages whose forms each draw two forms with Resources of their own, against the same page one level shallower: 476 to 484 bytes a chain of 18 or 19 dictionaries, 916 of 55 and 1,037 of 65, about 256 beside 12 for each dictionary; with a fill in each form and forms walked once for each state, 715, 1,175 and 1,294, about 470 beside 13 for each dictionary, which this and RESOURCE_CHAIN_ENTRY_BYTES charge 816, 1,392 and 1,552.
 */
export const RESOURCE_CHAIN_BYTES = 512;

/** The processed bytes charged per dictionary when a resource chain is built past MAX_KEPT_RESOURCE_CHAINS in `all` mode, beside RESOURCE_CHAIN_BYTES. */
export const RESOURCE_CHAIN_ENTRY_BYTES = 16;

/**
 * The processed bytes charged for each annotation of a page's Annots array that an edit set, written in a page dictionary an edit set or as an object an edit set or added, before the annotation is read, in every call that reads annotations (CWE-770, CWE-400).
 * No parse charges such an array or the annotations written in it, and no `maxObjectValues` bounds its length, while the optional content reader keeps a membership for the OC entry of each annotation it reads. Measured under V8 in Node 26 as heap and ArrayBuffer bytes after a forced collection, rendering 50,000 such annotations held about 499 bytes each when each OC entry named a missing object and 816 when each was a membership dictionary written directly with warnings of its own, at most 0.80 bytes for each byte this charges.
 */
export const EDITED_ANNOTATION_BYTES = 1024;

/** The limits on the content of one page, each a non-negative safe integer that takes its default when it is undefined; `null` and any other value throw InvalidArgumentError with reason `invalid-limit`. */
export interface ContentLimits {
  /** The content operations a page may execute, counting each operator, and a form's, tiling pattern cell's, Type 3 glyph procedure's, soft-mask group's and annotation appearance's each time it is drawn; past it ResourceLimitError `max-operations` is thrown. Default 10,000,000. */
  readonly maxOperations?: number;
  /** The decoded content bytes a page may lex, summed over its content streams and counting a form's, tiling pattern cell's, Type 3 glyph procedure's, soft-mask group's and annotation appearance's each time it is drawn; past it ResourceLimitError `max-content-bytes` is thrown. Default 268,435,456 (256 MiB). */
  readonly maxContentBytes?: number;
  /** The glyphs a page may show, counting those of a form, tiling pattern cell, Type 3 glyph procedure, soft-mask group and annotation appearance each time it is drawn; past it ResourceLimitError `max-glyphs` is thrown. Default 1,000,000. */
  readonly maxGlyphs?: number;
}

/** The limits of the content interpreter, each a non-negative safe integer. */
export type InterpreterLimits = Required<ContentLimits>;

/**
 * The limits of the content interpreter that the public function `call` is given, with their defaults applied.
 * A limit that is not a non-negative safe integer, as a caller without type checking can pass, is refused rather than compared: no count is ever past NaN.
 */
export const interpreterLimits = (call: string, options: ContentLimits): InterpreterLimits => ({
  maxOperations: readLimit(call, 'maxOperations', options.maxOperations) ?? MAX_OPERATIONS,
  maxContentBytes: readLimit(call, 'maxContentBytes', options.maxContentBytes) ?? MAX_CONTENT_BYTES,
  maxGlyphs: readLimit(call, 'maxGlyphs', options.maxGlyphs) ?? DEFAULT_MAX_GLYPHS,
});

// How many bytes of the renderer's content bound allow one tracked stream, including its reference, kept entry, and the view and buffer of decoded data. Empty forms decoded into buffers of their own held about 312 bytes each in Node 26.
export const KEPT_CONTENT_RECORD_BYTES = 512;
