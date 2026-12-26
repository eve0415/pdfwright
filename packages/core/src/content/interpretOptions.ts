import type { InheritedCache } from '../document/loadedPage.ts';
import type { HeldCount, HeldMultiplier } from '../error/heldCount.ts';
import type { FontCache } from '../font/fontCache.ts';
import type { FontModel } from '../font/fontModel.ts';
import type { HeldAccount, HeldBytes } from '../operation/heldBytes.ts';
import type { IrregularToken } from '../parse/lexer.ts';
import type {
  ColorSelectEvent,
  CoverEvent,
  DrawEvent,
  DrawnEvent,
  DrawShape,
  GlyphDrawnEvent,
  MissingAppearanceEvent,
  OptionalContentNamedEvent,
  PaintEvent,
  TextShowEvent,
} from './contentEvents.ts';
import type { InspectWarning, WarningSubject } from './inspectWarning.ts';
import type { ContentLimits } from './interpreterLimits.ts';
import type { OptionalContent } from './optionalContent.ts';

import { optionReader } from '../error/optionReader.ts';

import { HELD_FONTS_HELD } from './fontSelections.ts';
import { DEFAULT_KEPT_CONTENT_BYTES } from './interpreterLimits.ts';

/** What a held-bytes ledger with a bound of its own counts `InterpretOptions.kept.clips` at: 1.1 times what it takes, above the 4.9 MiB the paths and text clip glyphs of the clipping paths kept were measured to hold at 4,718,592 bytes counted (docs/rendering.md, Memory). */
const CLIP_PATHS_HELD: HeldMultiplier = { numerator: 11, denominator: 10 };

/** Page inspections bound kept content and tracked streams independently. */
export const INSPECTION_KEPT_CONTENT_LIMITS: Required<Pick<InterpretOptions, 'maxKeptContentBytes' | 'maxKeptContentRecords'>> = {
  maxKeptContentBytes: DEFAULT_KEPT_CONTENT_BYTES,
  maxKeptContentRecords: 65_536,
};

/** The counts an interpretation takes what it holds through, `InterpretOptions` `held` and `kept`: accounts of a call's ledger under the names a `max-held-bytes` refusal gives, each at the figure its holder was measured at; none without a ledger. */
export const interpretationHolders = (
  holding: HeldBytes | undefined,
): { readonly held?: HeldAccount; readonly kept?: { readonly clips: HeldAccount; readonly content: HeldAccount; readonly fonts: HeldAccount } } =>
  holding === undefined
    ? {}
    : {
        held: holding.account('The content interpretation'),
        kept: {
          clips: holding.account('The clipping paths', CLIP_PATHS_HELD),
          content: holding.account('The kept content'),
          fonts: holding.account('The dropped fonts kept', HELD_FONTS_HELD),
        },
      };

/**
 * Which annotations' normal appearances are drawn after the page content (ISO 32000-1:2008, 12.5.3, Table 165):
 * - `none`: no annotation;
 * - `view`: those displayed on a screen, whose flags set neither Hidden nor NoView;
 * - `printable`: those that print, whose flags set Print and not Hidden;
 * - `all`: every one, whatever its flags.
 */
export type AnnotationSelection = 'none' | 'view' | 'printable' | 'all';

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
  /** Receives every warning in report order with its full detail, so the interpretation keeps no warning list and determines `complete` the same way, and what the warning is about where it is about one thing. */
  readonly warning?: (warning: InspectWarning, subject?: WarningSubject) => void;
  /** Called under `optionalContentRecording: 'record'` with each optional content value the content reaches where it reaches it, whether or not anything is painted under it: the value of each BDC with the tag OC and a named property list, and the OC entry of each form and image drawn and of each annotation whose appearance is drawn (ISO 32000-1:2008, 8.11.3.2 and 8.11.3.3). */
  readonly optionalContentNamed?: (event: OptionalContentNamedEvent) => void;
}

export interface InterpretOptions extends InterpretHandlers, ContentLimits {
  /** The document's font cache, shared between pages so that each font is read once; a new one is made when absent. */
  readonly fonts?: FontCache;
  /** Inherited page attributes shared between pages. */
  readonly inheritance?: InheritedCache;
  /** Which annotations' normal appearances are drawn after the page content: none by default. */
  readonly annotations?: AnnotationSelection;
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
   * Takes the bytes of what the interpretation holds of its operands, its copies of ExtGState dash arrays and the glyphs fonts make for one string alone, before it holds them, and gives them back when it drops them: operandHeldBytes for each operand from the time it is read until its operator has run, and the tables that finding the ends of inline images needs from before each is allocated to the end of its stream (`InlineImageEnds`), so that the operands before a Do stay counted while its form runs; SHOWN_SLOT_HELD_BYTES for each byte of a shown string before its font splits it, and SHOWN_GLYPH_HELD_BYTES for each glyph and SHOWN_ARRAYS_HELD_BYTES more before the arrays that keep its glyphs' text matrices are made, until the string and its glyph procedures are done; dashCopyHeldBytes for each array of the `D` entry of a graphics state parameter dictionary that gs copies (ISO 32000-1:2008, 8.4.5, Table 58), until the interpretation ends; and what FontModel `glyphs` takes for the glyphs a shown string makes outside its font's store (9.4.3), until the string and the glyph procedures of a Type 3 font (9.6.5) are done, or, when the string adds them to a text clip (9.3.6), until the interpretation ends. Absent, nothing is counted.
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

/** The values of AnnotationSelection, in the order a refusal lists them. */
export const ANNOTATION_SELECTIONS: ReadonlyArray<AnnotationSelection> = ['none', 'view', 'printable', 'all'];

/** The `annotations` option of the inspection function `call`, or undefined when it is absent. */
export const inspectedAnnotations = (call: string, value: unknown): AnnotationSelection | undefined =>
  optionReader(call, 'inspect-options').oneOf('annotations', value, ANNOTATION_SELECTIONS);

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
