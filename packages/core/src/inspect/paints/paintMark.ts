import type { ObjectReader } from '../../content/defaultColorSpace.ts';
import type { ColorSpaceUse, PaintEvent } from '../../content/interpreter.ts';

import { FILLING_MODES } from '../../content/interpreter.ts';
import { dictionaryOf, numberOf } from '../../object/objectValues.ts';
import { pdfName } from '../../object/pdfObject.ts';

const PATTERN_TYPE = pdfName('PatternType').bytes;
const PAINT_TYPE = pdfName('PaintType').bytes;

const IMAGES: ReadonlySet<PaintEvent['kind']> = new Set(['image', 'inline-image', 'image-mask', 'inline-image-mask']);

/**
 * Why a paint leaves no mark before its colour is considered: optional content hides it (ISO 32000-1:2008, 8.11.3.1), its alpha is 0 (11.3.3), or it is in the group of a soft mask (11.6.5.2); `undescribed` for a paint that may leave a mark in a Type 3 glyph procedure that begins with neither d0 nor d1, whose colour renderers differ on; undefined for a paint that may leave a mark.
 * `owner` is the index of the event's own colour space the paint is made in: 0 for a fill, 1 for the stroke of B and of text that fills and strokes.
 */
export const markBeforeColour = (event: PaintEvent, owner: number): 'optional-content' | 'alpha' | 'soft-mask-group' | 'undescribed' | undefined => {
  if (event.hidden && !event.contested) {
    return 'optional-content';
  }
  const { sources } = event.context;
  let glyph = false;
  let undescribed = false;
  let cell = false;
  for (let index = 0; index < sources.length; index++) {
    const source = sources[index];
    if (source?.kind === 'soft-mask') {
      return 'soft-mask-group';
    }
    glyph ||= source?.kind === 'type3-glyph';
    // Table 112: a glyph procedure's first operator is "either d0 or d1"; renderers paint one that begins otherwise in differing colours.
    undescribed ||= source?.kind === 'type3-glyph' && source.described === undefined;
    cell ||= source?.kind === 'tiling-pattern';
  }
  const { state } = event;
  // A renderer paints a Type 3 glyph's shape at the fill or at the stroke alpha, as its render mode fills or strokes. In a tiling cell only its own alpha counts: 11.6.7 composites the cell at the paint's alpha, which MuPDF 1.25.1 does not. Table 58 gives no range for the alpha constants, and renderers paint nothing below 0.
  const group = cell ? 1 : state.group.alpha;
  const strokes =
    event.kind === 'stroke' || (event.kind === 'fill-stroke' && owner === 1) || (event.kind === 'text' && (owner > 0 || !FILLING_MODES.has(state.renderMode)));
  let own = glyph ? Math.max(state.fillAlpha, state.strokeAlpha) : strokes ? state.strokeAlpha : state.fillAlpha;
  // Ghostscript 10.05.1 draws an image or image mask it downsamples whatever its own alpha constant, though not under a group's.
  if (IMAGES.has(event.kind)) {
    own = 1;
  }
  const alpha = own * group;
  if (alpha <= 0 || Number.isNaN(alpha)) {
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
