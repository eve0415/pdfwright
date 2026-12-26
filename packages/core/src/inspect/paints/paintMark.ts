import type { PaintEvent } from '../../content/contentEvents.ts';
import type { ObjectReader } from '../../content/defaultColorSpace.ts';
import type { ColorSpaceUse } from '../../content/graphicsState.ts';

import { ownPaintAlpha } from '../../content/contentEvents.ts';
import { FILLING_MODES, STROKING_MODES } from '../../content/operands.ts';
import { dictionaryOf, numberOf } from '../../object/objectValues.ts';
import { pdfName } from '../../object/pdfObject.ts';

const PATTERN_TYPE = pdfName('PatternType').bytes;
const PAINT_TYPE = pdfName('PaintType').bytes;

const IMAGES: ReadonlySet<PaintEvent['kind']> = new Set(['image', 'inline-image', 'image-mask', 'inline-image-mask']);

/** Whether a paint is text in a Type 3 font, which its glyphs' procedures paint (ISO 32000-1:2008, 9.6.5). */
export const isType3Text = ({ kind, state }: PaintEvent): boolean => kind === 'text' && state.font?.selection.isType3 === true;

/** Whether a paint is made in the current colour of a `d1` glyph procedure, which is the colour of the text (ISO 32000-1:2008, Table 113); an image or a shading there has colours of its own. */
export const paintsInTextColour = ({ kind, context }: PaintEvent): boolean =>
  context.colour === 'd1-glyph' && kind !== 'image' && kind !== 'inline-image' && kind !== 'shading';

/** The colour space use an event's own space at `owner` paints in. */
export const useOf = (event: PaintEvent, owner: number): ColorSpaceUse | undefined => (paintsInTextColour(event) ? event.state.fill : event.colorSpaces[owner]);

/** The number of an event's own colour spaces, which come before those patterns paint in: 2 for `B` and for text that fills and strokes, and otherwise 1. */
export const ownSpaceCount = ({ spaceOf }: PaintEvent): number => {
  let own = 0;
  while (own < spaceOf.length && spaceOf[own] === own) {
    own++;
  }
  return Math.max(own, 1);
};

/** The Type 3 text paint whose glyph procedure's paints are to follow. One that no procedure follows, its glyph's being missing or unreadable, is a paint of its own, which `take` gives. */
export class PendingType3Text {
  private pending: PaintEvent | undefined = undefined;

  /** Waits for the procedure of `event`; text in no colour paints nothing, so it is not waited for. */
  wait(event: PaintEvent): void {
    if (event.colorSpaces.length > 0) {
      this.pending = event;
    }
  }

  /** Whether an event with `depth` sources ends the wait without the procedure having run: one nested deeper than the text is inside it. */
  endsAt(depth: number): boolean {
    return this.pending !== undefined && depth <= this.pending.context.sources.length;
  }

  /** The procedure of the paint numbered `paint` has run, so that paint is no longer waited for. */
  drawn(paint: number): void {
    if (this.pending?.sequence === paint) {
      this.pending = undefined;
    }
  }

  /** Ends the wait and gives the paint waited for, if there is one. */
  take(): PaintEvent | undefined {
    const { pending } = this;
    this.pending = undefined;
    return pending;
  }
}

/**
 * Whether a paint leaves no mark because of its alpha (ISO 32000-1:2008, 11.3.3), whatever its colour: the alpha constant it is painted at, times `group`, the alpha of the groups it is in, is 0 or less, or not a number. `owner` is as `markBeforeColour` takes it.
 * The shape of a `d1` Type 3 glyph, which is also what text in a Type 3 font paints, is painted at the fill alpha, but in a render mode that does not fill Ghostscript 10.05.1 paints it at the stroke alpha too, and in one that strokes so does MuPDF 1.25.1, so in every mode but 0 and 4 it leaves no mark only where both leave none. Any other glyph procedure's paints are at their own alpha. Table 58 gives no range for the alpha constants, and renderers paint nothing below 0.
 */
export const invisibleAlpha = (event: PaintEvent, owner: number, group: number): boolean => {
  const { kind, state } = event;
  let own = ownPaintAlpha(event, owner);
  if (IMAGES.has(kind)) {
    // Ghostscript 10.05.1 draws an image or image mask it downsamples whatever its own alpha constant, though not under a group's.
    own = 1;
  } else if (event.context.colour === 'd1-glyph' || isType3Text(event)) {
    own = FILLING_MODES.has(state.renderMode) && !STROKING_MODES.has(state.renderMode) ? state.fillAlpha : Math.max(state.fillAlpha, state.strokeAlpha);
  }
  const alpha = own * group;
  return alpha <= 0 || Number.isNaN(alpha);
};

/**
 * Why a paint leaves no mark before its colour is considered: optional content hides it (ISO 32000-1:2008, 8.11.3.1), its alpha is 0 (11.3.3), or it is in the group of a soft mask (11.6.5.2); `undescribed` for a paint that may leave a mark in a Type 3 glyph procedure that begins with neither d0 nor d1, whose colour renderers differ on; undefined for a paint that may leave a mark.
 * `owner` is the index of the event's own colour space the paint is made in: 0 for a fill, 1 for the stroke of B and of text that fills and strokes.
 */
export const markBeforeColour = (event: PaintEvent, owner: number): 'optional-content' | 'alpha' | 'soft-mask-group' | 'undescribed' | undefined => {
  if (event.hidden && !event.contested) {
    return 'optional-content';
  }
  const { sources } = event.context;
  let undescribed = false;
  let cell = false;
  for (let index = 0; index < sources.length; index++) {
    const source = sources[index];
    if (source?.kind === 'soft-mask') {
      return 'soft-mask-group';
    }
    // Table 112: a glyph procedure's first operator is "either d0 or d1"; renderers paint one that begins otherwise in differing colours.
    undescribed ||= source?.kind === 'type3-glyph' && source.described === undefined;
    cell ||= source?.kind === 'tiling-pattern';
  }
  // In a tiling cell only the paint's own alpha counts: 11.6.7 composites the cell at the alpha of the paint drawing it, but MuPDF 1.25.1 and Poppler 25.03 draw a pattern stroked at a stroke alpha of 0.
  if (invisibleAlpha(event, owner, cell ? 1 : event.state.group.alpha)) {
    return 'alpha';
  }
  return undescribed ? 'undescribed' : undefined;
};

/**
 * What a paint in a Pattern space marks, the space's family having been read as Pattern: nothing without a pattern, whose initial colour "causes nothing to be painted" (8.6.8, Table 74); its cell's paints for a tiling pattern (8.7.3.1), which say what they mark themselves; an unknown colour for a shading pattern; and a colour that cannot be resolved for anything else.
 */
export const patternMark = (read: ObjectReader, use: ColorSpaceUse): 'empty-pattern' | 'cells' | 'shading' | 'unresolved' => {
  if (use.pattern === undefined) {
    return 'empty-pattern';
  }
  const pattern = use.pattern.value;
  const type = numberOf(read(dictionaryOf(pattern)?.get(PATTERN_TYPE)));
  if (type === 1 && pattern?.kind === 'stream') {
    const paintType = numberOf(read(pattern.dictionary.get(PAINT_TYPE)));
    if (paintType === 1 || paintType === 2) {
      return 'cells';
    }
  }
  return type === 2 ? 'shading' : 'unresolved';
};
