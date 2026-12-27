import type { FontModel, FontString } from '../font/fontModel.ts';
import type { Matrix } from '../number/matrix.ts';
import type { PdfStream } from '../object/objectValues.ts';
import type { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import type { PdfDirectObject, PdfObject, PdfReference } from '../object/pdfObject.ts';
import type { MemoryStreamBytes } from '../object/streamBytes.ts';
import type { InlineImage } from '../parse/contentOperations.ts';
import type { Clip, FillRule } from './clip.ts';
import type { ColorSpaceUse, ColourUse, DrawClip, GraphicsState, PlateGroup, SoftMask } from './graphicsState.ts';
import type { PaintedPlates, TextPlates } from './plates.ts';
import type { RawPath } from './rawPath.ts';
import type { DrawGlyphs, ShownGlyphs } from './shownGlyphs.ts';

import { FILLING_MODES } from './operands.ts';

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

/** Where a paint or text-show event happened. */
export interface PaintContext {
  /** The content streams being interpreted, outermost first: the page or an annotation appearance, then any forms, patterns, glyph procedures and soft-mask groups inside it. */
  readonly sources: ReadonlyArray<ContentSource>;
  readonly colour: ColourUse;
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
  /** For a cover handler, the plates the render mode's fill and stroke paint the string's glyphs on, and undefined without one. For a Type 3 font they are those of the fill, the colour of its `d1` glyphs alone (ISO 32000-1:2008, 9.6.5, Table 113). */
  readonly plates: TextPlates | undefined;
}

/**
 * An opaque fill of a rectangle with sides parallel to the page axes, alone or among up to MAX_RECTANGLES that do not overlap in one path, not wholly clipped away: alpha 1, blend mode Normal, no soft mask, a colour space that is not a Pattern or a None separation.
 * Whatever the page showed there before on the plates the fill replaces, where the clip lets it paint, is hidden, and so is every plate of what came before the innermost isolated group the fill is in, whose result is composited there as one opaque object (11.4.5). Fills of other shapes, images and shadings that hide content are not reported, nor is an overprinting fill that replaces no plate, or none that is sure (8.6.7; 11.7.4.5, Table 149).
 */
export interface CoverEvent {
  /** [left bottom right top] in page space. */
  readonly rectangle: readonly [number, number, number, number];
  /** The clip the fill was painted under: only the part of the rectangle inside it covers anything. */
  readonly clip: Clip;
  readonly inks: PaintedPlates['inks'];
  readonly replaces: PaintedPlates['replaces'];
  /** The innermost group around the fill that changes which plates it prints on. */
  readonly group: PlateGroup | undefined;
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

/** An optional content value the content reaches; see InterpretHandlers `optionalContentNamed`. */
export interface OptionalContentNamedEvent {
  /** The entry as written, a reference to the group or membership dictionary where it is indirect. */
  readonly value: PdfDirectObject;
}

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
export const strokes = (kind: PaintKind, state: GraphicsState, index: number): boolean => {
  if (kind === 'fill-stroke') {
    return index === 1;
  }
  if (kind === 'text') {
    return state.font?.selection.isType3 !== true && (index > 0 || !FILLING_MODES.has(state.renderMode));
  }
  return kind === 'stroke';
};

// The alpha constant of the space at an index, before the enclosing groups' alpha is applied.
export const ownAlpha = (kind: PaintKind, state: GraphicsState, index: number): number => (strokes(kind, state, index) ? state.strokeAlpha : state.fillAlpha);

export const alphaOf = (kind: PaintKind, state: GraphicsState, index: number): number => ownAlpha(kind, state, index) * state.group.alpha;
