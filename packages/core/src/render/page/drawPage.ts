import type { DrawEvent, DrawGlyph, DrawShape, PaintEvent, SoftMask } from '../../content/interpreter.ts';
import type { Matrix } from '../../content/matrix.ts';
import type { RawPath } from '../../content/rawPath.ts';
import type { DocumentInternals } from '../../document/documentInternals.ts';
import type { PdfStream } from '../../object/objectValues.ts';
import type { PdfDictionaryEntries, PdfObject } from '../../object/pdfObject.ts';
import type { BlendMode } from '../blend.ts';
import type { Clip } from '../clip.ts';
import type { OmittedColorants } from '../colour/omittedColorants.ts';
import type { LuminosityGroup, RenderColours } from '../colour/renderColour.ts';
import type { CoverageMask } from '../composite.ts';
import type { ImageReads } from '../image/imageReads.ts';
import type { Bounds, DevicePath, PathSegment, Point } from '../path.ts';
import type { Tile, TilingCell } from '../tiling/tile.ts';
import type { FrameEntry, MaskBuild } from '../transparency/frames.ts';
import type { MaskState } from '../transparency/softMasks.ts';
import type { TransferReading, TransferTables } from '../transparency/transfer.ts';
import type { TextDrawer } from './drawText.ts';
import type { MeshColours } from './meshColours.ts';
import type { CompositeTarget, FillSurface, PageRender } from './pageRender.ts';
import type { PaintColour, PaintColours, ShadingPaint, Srgb, TilingPaint } from './paintColour.ts';
import type { RenderWarningKind, RenderWarningReason } from './renderWarnings.ts';

import { drawGlyphAt, FILLING_MODES, STROKING_MODES, ownPaintAlpha } from '../../content/interpreter.ts';
import { inverse } from '../../content/inverseMatrix.ts';
import { multiply } from '../../content/matrix.ts';
import { allocate } from '../../error/allocation.ts';
import { isPaintRefusal } from '../../error/heldCount.ts';
import { ParseError } from '../../error/parseError.ts';
import { ResourceLimitError } from '../../error/resourceLimitError.ts';
import { UnsupportedFeatureError } from '../../error/unsupportedFeatureError.ts';
import { chargeOutlinePoints } from '../../font/glyph/fontOutlines.ts';
import { nameIs } from '../../object/nameBytes.ts';
import { dictionaryOf, finiteNumbersOf, numberOf } from '../../object/objectValues.ts';
import { pdfName } from '../../object/pdfObject.ts';
import { currentMeter } from '../../operation/operation.ts';
import { blendModeOf } from '../blend.ts';
import { luminosityByte } from '../composite.ts';
import { FUNCTION_LIMITS } from '../functionBuild.ts';
import { drawImage } from '../image/drawImage.ts';
import { bandPixels, intersectBounds, pixelBounds } from '../path.ts';
import { shadeBand } from '../shading/shadeBand.ts';
import { foldTile, overlaps, sampleTile, tileLayout } from '../tiling/tile.ts';
import {
  BUFFER_RECORD_BYTES,
  DISCARD,
  FILL_HEADROOM_BYTES,
  FILL_RECORD_BYTES,
  FRAME_CHARGE_BYTES,
  Frames,
  alphaByte,
  clampAlpha,
} from '../transparency/frames.ts';
import { KEPT_MASK_CHARGE_BYTES, KEPT_MASK_RECORD_BYTES, SoftMasks } from '../transparency/softMasks.ts';

import { ClipChain } from './clipChain.ts';
import { paintParts, paintRawPath } from './drawPath.ts';
import { glyphSubpaths, shapePath } from './drawText.ts';
import { GlyphUnion } from './glyphUnion.ts';
import { GeometryError, fillDevicePath } from './pageRender.ts';
import { appendedSpace, paintStream } from './paintColour.ts';
import { bufferLimitName } from './renderWarnings.ts';
import { referenceSubject } from './warningSubject.ts';

/** The limits that bound one object: an object past one is skipped with `paint-not-drawn` and the page goes on. A `max-held-bytes` refusal skips the object only when the reservation refused is one the paint owns, its drawing buffers (isPaintRefusal); one the call owns ends the page. */
const OBJECT_LIMITS: ReadonlySet<string> = new Set([
  'flatten-depth',
  'render-path-segments',
  'render-dash-steps',
  'max-render-bytes',
  'max-held-bytes',
  'glyph-outline-points',
  'glyph-outline-contours',
  'glyph-outline-depth',
  'glyph-outline-components',
  ...FUNCTION_LIMITS,
]);

/** The colour of a glyph drawn as a box. */
const BOX_GREY: Srgb = [204, 204, 204];

/** The colour a paint in an uncoloured tiling cell is drawn in, whose shape alone the tile keeps. */
const SHAPE_COLOUR: Srgb = [0, 0, 0];

const GLYPH_SPACE: Matrix = [1 / 1000, 0, 0, 1 / 1000, 0, 0];

const TR = pdfName('TR').bytes;
const BC = pdfName('BC').bytes;
const CS = pdfName('CS').bytes;
const GROUP = pdfName('Group').bytes;
const RESOURCES = pdfName('Resources').bytes;
const SUBTYPE = pdfName('Subtype').bytes;
const BBOX = pdfName('BBox').bytes;
const X_STEP = pdfName('XStep').bytes;
const Y_STEP = pdfName('YStep').bytes;
const TILING_TYPE = pdfName('TilingType').bytes;

/** The reason a soft mask fails with when its group stream has a Subtype other than Form, or, for S Luminosity, its Group dictionary, group colour space or resources cannot be read, and the error carries no reason of its own. */
const MASK_GROUP_REASON = 'soft-mask-group' satisfies RenderWarningReason;

/** The reason a soft mask fails with when its S is neither Alpha nor Luminosity. */
const MASK_SUBTYPE_REASON = 'soft-mask-subtype' satisfies RenderWarningReason;

/** The reason a soft mask fails with when its TR cannot be used and no error reason says why. */
const MASK_TRANSFER_REASON = 'soft-mask-transfer' satisfies RenderWarningReason;

// Whether an error is one that fails a mask reading its group or its TR, as it fails an object.
const unreadable = (error: unknown): error is ParseError | UnsupportedFeatureError => error instanceof ParseError || error instanceof UnsupportedFeatureError;

// Why an error skips one object, or undefined when it ends the page.
const skipped = (error: unknown): { readonly reason: RenderWarningReason | undefined } | undefined => {
  if (error instanceof ResourceLimitError) {
    const { reason } = error;
    return OBJECT_LIMITS.has(reason) && (reason !== 'max-held-bytes' || isPaintRefusal(error)) ? { reason } : undefined;
  }
  if (error instanceof ParseError || error instanceof UnsupportedFeatureError) {
    return { reason: error.reason };
  }
  return error instanceof GeometryError ? { reason: undefined } : undefined;
};

// The pixels a clip leaves, as whole pixels.
const clipBounds = (clip: Clip): Bounds => (clip.mask === undefined ? pixelBounds(clip.rect) : intersectBounds(pixelBounds(clip.rect), clip.mask.bounds));

// The device pixels a fill of `path` can cover, one more on each side, from the box of its points, control points included, which holds its curves; undefined where it has no points, as a path the interpreter gives without them, or a point maps to no finite position.
const pointsReach = (path: RawPath, device: Matrix): Bounds | undefined => {
  const { points } = path;
  if (points.length === 0) {
    return undefined;
  }
  const [a, b, c, d, e, f] = multiply(path.matrix, device);
  let left = Infinity;
  let top = Infinity;
  let right = -Infinity;
  let bottom = -Infinity;
  for (let at = 0; at + 1 < points.length; at += 2) {
    const x = points[at] ?? 0;
    const y = points[at + 1] ?? 0;
    const px = a * x + c * y + e;
    const py = b * x + d * y + f;
    left = Math.min(left, px);
    right = Math.max(right, px);
    top = Math.min(top, py);
    bottom = Math.max(bottom, py);
  }
  if (![left, top, right, bottom].every(value => Number.isFinite(value))) {
    return undefined;
  }
  return { left: Math.floor(left) - 1, top: Math.floor(top) - 1, right: Math.ceil(right) + 1, bottom: Math.ceil(bottom) + 1 };
};

const quad = ([a, b, c, d, e, f]: Matrix, [left, bottom, right, top]: readonly [number, number, number, number]): DevicePath => {
  const at = (x: number, y: number): Point => ({ x: a * x + c * y + e, y: b * x + d * y + f });
  const edge = (x: number, y: number): PathSegment => ({ kind: 'line', end: at(x, y) });
  return { subpaths: [{ start: at(left, bottom), segments: [edge(right, bottom), edge(right, top), edge(left, top)], closed: true }], fillRule: 'nonzero' };
};

// The subject a group is warned of under and the words that name it: the event names no stream that holds the group, so the groups with no object number are one subject.
const groupNames = (event: Extract<DrawEvent, { readonly kind: 'begin-group' }>): readonly [subject: string, group: string] =>
  event.reference === undefined
    ? ['group', 'transparency groups with no object number are']
    : [referenceSubject(event.reference), `the transparency group ${referenceSubject(event.reference)} is`];

// A colour and its alpha from 0 to 255, and the shading of a shading pattern or the tiling pattern the part is painted in, whose colour where it is drawn flat `colour` is.
interface Part {
  readonly colour: Srgb;
  readonly alpha: number;
  readonly shading?: ShadingPaint | undefined;
  readonly tiling?: TilingPaint | undefined;
}

// The spaces a path's or a text paint uses: the fill space, at index 0, where it `fills`, and the stroke space at `strokeIndex`, which follows the fill space where the paint also fills (PaintEvent.colorSpaces), undefined for a paint that does not stroke.
interface PaintRoles {
  readonly fills: boolean;
  readonly strokeIndex: number | undefined;
}

// A path is filled and stroked as its operator says (ISO 32000-1:2008, 8.5.3.1), and text as its rendering mode does (9.3.6, Table 106).
const paintRoles = ({ kind, state }: PaintEvent, shape: 'path' | 'glyphs'): PaintRoles => {
  const fills = shape === 'path' ? kind === 'fill' || kind === 'fill-stroke' : FILLING_MODES.has(state.renderMode);
  const strokes = shape === 'path' ? kind === 'stroke' || kind === 'fill-stroke' : STROKING_MODES.has(state.renderMode);
  return { fills, strokeIndex: strokes ? (fills ? 1 : 0) : undefined };
};

// The part of a paint that is in a tiling pattern: the pattern, the alpha from 0 to 255 and the index of the space the pattern is in.
interface TiledPart {
  readonly tiling: TilingPaint;
  readonly alpha: number;
  readonly space: number;
}

// The part of a paint that waits for its tiling pattern's cell, of which `oneObject` leaves at most one.
const tiledPart = (fill: Part | undefined, stroke: Part | undefined, { strokeIndex }: PaintRoles): TiledPart | undefined => {
  if (fill?.tiling !== undefined) {
    return { tiling: fill.tiling, alpha: fill.alpha, space: 0 };
  }
  return stroke?.tiling === undefined ? undefined : { tiling: stroke.tiling, alpha: stroke.alpha, space: strokeIndex ?? 0 };
};

// The subject a soft mask is warned of under, its group's reference.
const maskSubject = (mask: SoftMask): string => (mask.group === undefined ? 'soft-mask' : referenceSubject(mask.group));

// The words that name a soft mask in a warning.
const maskWords = (mask: SoftMask): string => (mask.group === undefined ? 'a soft mask' : `the soft mask whose group is ${referenceSubject(mask.group)}`);

const part = (colour: PaintColour, alpha: number): Part | undefined =>
  colour === undefined || colour === 'omitted'
    ? undefined
    : !('kind' in colour)
      ? { colour, alpha: alphaByte(alpha) }
      : colour.kind === 'shading'
        ? { colour: colour.flat, alpha: alphaByte(alpha), shading: colour }
        : { colour: colour.flat, alpha: alphaByte(alpha), tiling: colour };

/** The most pixels a paint's colours are made for at once where they are computed pixel by pixel, unless one row holds more: 64 KiB of colours, so that the colours of a paint over a page of print resolution add little to its coverage. */
const STRIP_PIXELS = 16_384;

// Composites a paint's coverage of `band` at `alpha` in the colours `shade` writes, four bytes a pixel, for one strip of whole rows after another, top to bottom, through one buffer reserved with the render memory before it is made, so that a paint it refuses composites nothing.
const compositeStrips = (
  { target, memory }: FillSurface,
  band: Bounds,
  coverage: Uint8Array,
  alpha: number,
  shade: (strip: Bounds, colours: Uint8Array) => void,
): void => {
  const width = band.right - band.left;
  const rows = Math.min(band.bottom - band.top, Math.max(1, Math.floor(STRIP_PIXELS / width)));
  memory.withBytes(rows * width * 4, () => {
    const buffer = allocate(Uint8Array, rows * width * 4, "the colours of a strip of a paint's band");
    for (let { top } = band; top < band.bottom; top += rows) {
      const strip = { left: band.left, top, right: band.right, bottom: Math.min(band.bottom, top + rows) };
      const pixels = bandPixels(strip);
      const from = (top - band.top) * width;
      const colours = buffer.subarray(0, pixels * 4);
      shade(strip, colours);
      target.compositeColours(strip, coverage.subarray(from, from + pixels), colours, alpha);
    }
  });
};

// The pattern a part is painted in, if any.
const patternOf = (part: Part): ShadingPaint | TilingPaint | undefined => part.shading ?? part.tiling;

// A paint whose part in a tiling pattern waits for the pattern's cell, which the content interpreter draws after the paint (ISO 32000-1:2008, 8.7.3.1): the paint's draw event sequence, the index of the space the pattern is in, the pattern, and the clip, soft mask and blend mode it is drawn under, with what draws it into a surface.
interface HeldPaint {
  readonly sequence: number;
  readonly space: number;
  readonly tiling: TilingPaint;
  readonly clip: Clip;
  readonly mask: CoverageMask | undefined;
  readonly blend: BlendMode;
  readonly draw: (surface: FillSurface) => void;
  /** The device pixels the paint can reach, which bound the part of the cell drawn into its tile. */
  readonly box: Bounds;
}

// A tiling cell being drawn into a tile by a drawer of its own, over frames and a clip chain of its own, with the bytes the tile reserves, and the paint that waits for it.
interface CellTile {
  readonly drawer: PageDrawer;
  readonly frames: Frames;
  readonly chain: ClipChain;
  readonly tile: Tile;
  readonly reserved: number;
  readonly held: HeldPaint;
  /** Whether the cell is TilingType 2 and stretched to whole pixel steps, which Table 75 does not allow it. */
  readonly distorted: boolean;
}

// A tiling cell whose events the drawer routes to the drawer drawing it into a tile, or discards where no paint waits for it; `depth` counts the cells begun inside it and not yet ended.
interface CellRoute {
  depth: number;
  readonly tile: CellTile | undefined;
}

// The parts of a paint drawn, either of them undefined when the paint does not draw it, and whether the colorants `omitColorants` names leave out every part the paint draws.
interface PaintParts {
  readonly fill: Part | undefined;
  readonly stroke: Part | undefined;
  readonly leftOut: boolean;
}

// What every glyph of one text paint is drawn with: the fill and stroke colours the render mode paints and that resolve, each with its alpha from 0 to 255, the surface its outlines are drawn into, the inverse of the CTM, and the matrix from user space to device space.
interface GlyphPaint {
  readonly outlines: FillSurface;
  readonly fill: Part | undefined;
  readonly stroke: Part | undefined;
  readonly userFromPage: Matrix | undefined;
  readonly strokeMatrix: Matrix;
}

/** What the draw handler of one renderPage call draws with. */
export interface PageDrawerParts {
  readonly surface: FillSurface;
  /** The call's frames, whose target is the surface's. */
  readonly frames: Frames;
  readonly device: Matrix;
  readonly root: Clip;
  readonly chain: ClipChain;
  readonly paints: PaintColours;
  readonly text: TextDrawer;
  readonly colours: RenderColours;
  readonly document: DocumentInternals;
  readonly warn: (kind: RenderWarningKind, subject: string, detail: string, reason?: RenderWarningReason) => void;
  readonly maxCoefficientBytes: number;
  readonly predictorRows: 'within-image-row' | 'any';
  /** The call's image readings, which every image XObject's dictionary is read through. */
  readonly images: ImageReads;
  /** The call's soft masks, which the frames keep each mask built in. */
  readonly masks: SoftMasks;
  /** The call's transfer tables, which a soft mask's TR is read through. */
  readonly transfers: TransferTables;
  /** The page's resources, which a soft mask's group with no Resources of its own is drawn against (ISO 32000-1:2008, 7.8.3). */
  readonly pageResources: () => PdfDictionaryEntries | undefined;
  /** The meshes the call has painted, which every mesh is drawn through. */
  readonly meshes: MeshColours;
  /** The colorants the call leaves out, undefined when it leaves out none. */
  readonly omitColorants: OmittedColorants | undefined;
  /** The coloured tiling pattern whose cell this drawer draws into a tile, undefined for the page and for an uncoloured cell, whose tile keeps shapes alone. */
  readonly cell?: TilingPaint['named'] | undefined;
}

/**
 * The draw handler of one renderPage call: it draws each paint that optional content does not hide under its clip into the innermost frame (`Frames`), blended with what lies below it under its blend mode (ISO 32000-1:2008, 11.3.5). A transparency group whose alpha, clamped to 0 to 1, is below 1, whose soft mask is built, whose blend mode is not Normal or that is isolated is composited as a unit through a buffer of its own under its blend mode, a non-isolated one taking in its backdrop once something is blended into it (11.4.8); a non-isolated group at alpha 1 under Normal with no soft mask built, or one whose buffer the render memory refuses, is drawn directly with its alpha folded into its paints, the latter without its soft mask and blend mode; one at alpha 0, one optional content hides, one whose clip node fails and one whose box holds no pixel draw nothing.
 * A paint in a tiling pattern waits for the pattern's cell, which the content interpreter draws after it, between `begin-tiling` and `end-tiling` (ISO 32000-1:2008, 8.7.3.1): the cell is drawn by a drawer of its own into a tile (`tileOf`), and the paint is then drawn with the tile's colours at each pixel (`tiled`), composited with its own alpha, blend mode and soft mask (11.6.7). Every other cell's events are discarded, nesting included: those of a paint hidden, left out, skipped or drawn flat, and those of a paint's other space. A paint at alpha 0, or one whose clip, frame and soft mask, and for a fill its points, leave it no pixel, is drawn in the pattern's flat colour with no tile and no warning, since no colour it takes can show. A paint whose cell does not begin before the next event, or that cannot be tiled, is drawn in the pattern's flat colour with `pattern-approximated`, which a TilingType 2 cell stretched to whole pixel steps also raises, under the pattern's subject followed by `:distorted`. A coloured cell is drawn as an isolated group, where ISO 32000-1:2008, 11.6.7 makes it a non-isolated one, so a paint or group in it that blends under a mode other than Normal with the tile's own content is warned of with `transparency-approximated` under the pattern's subject followed by `:isolated`.
 * A soft mask (ISO 32000-1:2008, 11.6.5.2) is built where gs sets it: its group is drawn into a frame over the pixels the clip in force at the gs and the group's own clip leave, opaque in the backdrop colour BC for S Luminosity and transparent for S Alpha, and reduced at its end to a byte a pixel through its transfer function, which it keeps until the content interpreter drops it. Each paint and group under it is composited with its coverage multiplied by the mask (11.6.4.3), except an image whose own SMask replaces it (Table 89); an image with a Mask stream or a colour key is composited through it, its own mask, part of its shape (11.6.4.2), multiplied in. A mask fails, its content discarded and the paints and groups under it drawn unmasked, when its S is neither Alpha nor Luminosity, its group's Subtype is present and not Form, its TR cannot be used, the node of its group's own clip has failed, the render memory refuses its frame, or a limit bounding one object or a ParseError or UnsupportedFeatureError meets it as it begins; it fails too, with nothing under it drawn, when the node of the clip in force at its gs has failed before it or fails as it begins, which is looked up before anything else of the mask is read, so that such a mask, charged its frame before the lookup, reads, charges and warns of nothing more; the reason it fails with is that of the limit or error where it carries one, for a clip node that failed before the reason that node failed with, `soft-mask-subtype` for its S, `soft-mask-transfer` for a TR that cannot be used with no reason of its own, and else `soft-mask-group`, for a group stream whose Subtype is not Form or, for S Luminosity, whose Group dictionary, group colour space or resources cannot be read. A mask whose clip node failed with no reason of its own, such as for a device coordinate that is not finite, fails without one. A mask whose G is not a stream is never begun: nothing of it is built or charged, and the paints under it are drawn unmasked with a warning that has no reason.
 * Groups and soft masks it cannot composite are warned of with `transparency-approximated`, except for a paint or group optional content hides, in a tiling cell no paint waits for, a group that draws nothing or a failed mask discards, and under a soft mask whose clip in force at its gs failed, which draws nothing: a group as it begins, under its subject followed by `:buffer` when the render memory refuses its buffer, a soft mask that failed or was never begun, at each paint or group it applies to, and a group under a mask never begun being warned of under its own subject; a luminosity soft mask's group whose CS is absent or a space such a group cannot use, a BC that cannot be read and a TR name other than Identity and Default as the mask begins, under the subject of the mask's group followed by `:CS`, `:BC` or `:TR`. A soft mask set outside discarded content is begun, built and warned of wherever optional content hides the gs that sets it, such as in hidden marked content or in a hidden form that is not a transparency group.
 * A paint, or the clip node it needs, that passes a limit bounding one object, or meets a ParseError, an UnsupportedFeatureError or a RangeError a geometry module throws for its arguments (GeometryError), is skipped with `paint-not-drawn`, whose subject is the paint's draw event sequence and whose reason names the limit or the error's reason, and so is a group whose clip node fails so as it begins, under its begin event's sequence, and a soft mask whose clip in force at its gs fails so as the mask begins, under its begin event's sequence, the mask failing with the reason and nothing under that clip drawn; everything else ends the call.
 * Each glyph of a text paint is its own object: one that fails so is skipped alone and the other glyphs are drawn, with one `paint-not-drawn` for each reason glyphs of the paint were skipped for, whose subject is the paint's sequence and the position of the first glyph skipped for that reason, `<sequence>:<position>`. A glyph past a glyph outline limit is instead drawn as a box, with one `paint-not-drawn` per font key and glyph index in the program.
 * Paints in the colorants `omitColorants` names are left out, as if the page did not paint them, except while a soft mask's group is drawn, with the forms, groups and soft masks it draws, where ISO 32000-1:2008, 11.7.3 makes no spot colorant available and they are drawn as without the option.
 */
export class PageDrawer {
  readonly page: PageRender;
  private readonly parts: PageDrawerParts;
  private clip: Clip;
  // The soft masks that failed for the clip in force at their gs: every paint and group under one lies under that failed clip and draws nothing, so none of them is warned of for the mask. Held weakly, for the call.
  private readonly lostMasks = new WeakSet<SoftMask>();
  // The paints of the d1 glyph being shown under a soft mask, united so that the mask applies to the glyph once.
  private readonly glyphs: GlyphUnion;
  // The paint waiting for its tiling pattern's cell, and the cell whose events are being routed.
  private held: HeldPaint | undefined;
  private cell: CellRoute | undefined;

  constructor(parts: PageDrawerParts) {
    this.parts = parts;
    this.clip = parts.root;
    this.glyphs = new GlyphUnion(parts.frames, parts.surface, parts.warn);
    const { surface, colours, document, warn, paints, maxCoefficientBytes, predictorRows, images } = parts;
    // The getter reads the clip of the paint being drawn.
    const clipOf = (): Clip => this.clip;
    this.page = {
      target: surface.target,
      unmasked: parts.frames.unmasked,
      get clip() {
        return clipOf();
      },
      colours,
      memory: surface.memory,
      document,
      charge: bytes => {
        currentMeter().charge(bytes);
      },
      warn,
      paints,
      charges: surface.charges,
      maxCoefficientBytes,
      predictorRows,
      images,
    };
  }

  /** Handles one draw event; never stops the interpretation. */
  draw(event: DrawEvent): undefined {
    const { glyphs } = this;
    glyphs.hold();
    try {
      this.handle(event);
    } finally {
      glyphs.release();
    }
    return undefined;
  }

  /** Once the content is interpreted: composites the d1 glyph paints united so far and draws a paint still waiting for a tiling cell that never began in its flat colour. */
  finish(): void {
    this.glyphs.hold();
    try {
      this.glyphs.flush();
      this.drawHeldFlat();
    } finally {
      this.glyphs.release();
    }
  }

  /** Releases what a tiling cell being drawn holds, its tile's reservation, frames and clip chain, so that nothing stays reserved once a call ends or throws. */
  release(): void {
    const tile = this.cell?.tile;
    this.cell = undefined;
    this.held = undefined;
    if (tile !== undefined) {
      this.releaseTile(tile);
    }
  }

  private handle(event: DrawEvent): undefined {
    const { frames } = this.parts;
    const { cell, held } = this;
    if (cell !== undefined) {
      this.routeCell(cell, event);
      return undefined;
    }
    // A paint waiting for its cell is drawn flat at the first event that is not a cell begun for it: its cell never began.
    if (held !== undefined && !(event.kind === 'begin-tiling' && event.paint === held.sequence)) {
      this.drawHeldFlat();
    }
    // A d1 glyph's paints are composited at the first event that is not a clip or another paint, which comes before the frame or the mask they are composited into changes: the soft mask's drop-soft-mask comes, at the latest, at the end of the content stream that set it.
    if (event.kind !== 'clip' && event.kind !== 'paint') {
      this.glyphs.flush();
    }
    switch (event.kind) {
      case 'paint':
        if (!frames.discarding && !event.event.hidden) {
          this.paint(event.event, event.shape, event.sequence);
        }
        return undefined;
      case 'begin-group': {
        // Every begin event pushes exactly one entry, whatever deciding it throws, so that its end event pops it.
        let entry: FrameEntry = DISCARD;
        try {
          entry = this.groupEntry(event);
        } finally {
          frames.push(entry);
        }
        return undefined;
      }
      case 'begin-soft-mask': {
        let entry: FrameEntry = DISCARD;
        try {
          entry = this.maskEntry(event);
        } finally {
          frames.push(entry);
        }
        return undefined;
      }
      case 'begin-tiling':
        this.cell = this.beginCell(event);
        return undefined;
      case 'drop-soft-mask':
        this.parts.masks.drop(event.begin);
        return undefined;
      case 'end-group':
      case 'end-soft-mask':
        frames.pop();
        return undefined;
      default:
        // A clip is built at the next paint under it.
        return undefined;
    }
  }

  // The entry a group pushes (ISO 32000-1:2008, 11.4): nothing drawn for a group optional content hides, inside discarded content or at alpha 0; a non-isolated group at alpha 1 under Normal with no soft mask built drawn directly into the current frame, which Normal source-over, being associative, draws as compositing it would; any other a buffer of its own over the pixels its clip leaves, composited back under its blend mode at its alpha times the alpha folded since the innermost buffer.
  // Every group that reaches a buffer's decision, below alpha 1, through a built mask, under a blend mode other than Normal or isolated, is charged FRAME_CHARGE_BYTES before its clip is looked up, granted a buffer or not: one whose clip fails, whose box is empty or whose buffer would pass maxRenderBytes is charged too. A group hidden, discarded, at alpha 0, or non-isolated at alpha 1 under Normal with no mask built looks nothing up and is charged nothing, so that a page whose groups are all of those is drawn and charged as without frames.
  private groupEntry(event: Extract<DrawEvent, { readonly kind: 'begin-group' }>): FrameEntry {
    const { frames, chain, warn } = this.parts;
    if (frames.discarding || event.hidden) {
      return DISCARD;
    }
    // ISO 32000-1:2008, 11.3.7.2 gives every shape and opacity input the range 0 to 1, so the group's alpha is clamped to it.
    const alpha = clampAlpha(event.alpha);
    // A group under a mask lost with its clip draws nothing, so it is warned of neither for its mask nor for how it is composited; it is decided and charged as any other.
    const lost = event.softMask !== undefined && this.lostMasks.has(event.softMask);
    const maskState = event.softMask === undefined ? undefined : this.parts.masks.stateOf(event.softMask);
    if (alpha === 0) {
      // A group at alpha 0 draws nothing, as compositing it would under any blend mode, so only what the group would approximate drawn otherwise is warned of.
      const approximated = this.groupApproximations(event, maskState === undefined);
      if (!lost && approximated.length > 0) {
        const [subject, group] = groupNames(event);
        warn('transparency-approximated', subject, `${group} drawn as nothing at alpha 0, ${approximated.join(', ')}`);
      }
      return DISCARD;
    }
    const mask = maskState?.kind === 'built' ? maskState.coverage : undefined;
    if (event.softMask !== undefined && maskState?.kind === 'failed' && !lost) {
      this.maskFailed(event.softMask, maskState);
    }
    const blendMode = blendModeOf(event.blendMode);
    // A non-isolated group at alpha 1 under Normal composited onto its backdrop gives what drawing its paints onto that backdrop gives (ISO 32000-1:2008, 11.4.8), whatever blend modes they use; an isolated group's paints are blended with a transparent backdrop (11.4.5), so it takes a buffer.
    if (alpha === 1 && mask === undefined && blendMode === 'Normal' && !event.isolated) {
      if (!lost && (event.softMask !== undefined || event.knockout)) {
        this.groupWarning(event);
      }
      return { kind: 'direct', alpha };
    }
    if (blendMode !== 'Normal' && !lost) {
      this.isolationLost();
    }
    currentMeter().charge(FRAME_CHARGE_BYTES);
    let clip: Clip | 'failed';
    try {
      clip = chain.clipFor(event.state.drawClip);
    } catch (error: unknown) {
      const skip = skipped(error);
      if (skip === undefined) {
        throw error;
      }
      const detail = `group ${String(event.sequence)} is not drawn: ${error instanceof Error ? error.message : String(error)}`;
      warn('paint-not-drawn', String(event.sequence), detail, skip.reason);
      return DISCARD;
    }
    if (clip === 'failed') {
      return DISCARD;
    }
    let box = intersectBounds(pixelBounds(clip.rect), frames.box);
    if (clip.mask !== undefined) {
      box = intersectBounds(box, clip.mask.bounds);
    }
    // ISO 32000-1:2008, 11.6.5.2: outside its box a mask takes its outside value, so the group shows there unless that value is 0.
    if (mask !== undefined && mask.outside === 0) {
      box = intersectBounds(box, mask.box);
    }
    if (bandPixels(box) === 0) {
      return DISCARD;
    }
    let entry: FrameEntry;
    try {
      entry = frames.groupEntry(box, alphaByte(frames.folded * alpha), mask, blendMode, event.isolated);
    } catch (error: unknown) {
      const skip = skipped(error);
      if (skip === undefined) {
        throw error;
      }
      // Drawn directly, the group's alpha folded into its paints: Normal source-over is associative, so only overlaps inside the group below alpha 1, its soft mask and its own blend mode differ, and for an isolated group what is blended inside it, which is warned of where it is blended (isolationLost).
      const [subject, group] = groupNames(event);
      const also = [...this.groupApproximations(event, false), ...(blendMode === 'Normal' ? [] : [`under Normal in place of the blend mode ${blendMode}`])];
      if (alpha !== 1 || mask !== undefined || also.length > 0) {
        warn(
          'transparency-approximated',
          `${subject}:buffer`,
          `${group} drawn directly at the folded alpha${event.softMask === undefined ? '' : ', unmasked'}, since its buffer would pass ${bufferLimitName(skip.reason)}${also.map(words => `, ${words}`).join('')}`,
          skip.reason,
        );
      }
      return { kind: 'direct', alpha, isolated: event.isolated ? { subject, group, reason: skip.reason } : undefined };
    }
    const approximated = this.groupApproximations(event, maskState === undefined);
    if (approximated.length > 0) {
      const [subject, group] = groupNames(event);
      warn('transparency-approximated', subject, `${group} composited as a unit at its alpha, ${approximated.join(', ')}`);
    }
    return entry;
  }

  // One warning for each isolated group drawn directly that what is blended now blends with what lies below, since its buffer was refused (ISO 32000-1:2008, 11.4.5), and one for a coloured cell drawn as an isolated group whose root what is blended now reaches, where 11.6.7 makes the cell a non-isolated group blended with what lies under the paint.
  private isolationLost(): void {
    const { cell, frames } = this.parts;
    if (cell !== undefined && frames.blendsWithPage()) {
      const { subject, object } = cell();
      this.parts.warn(
        'transparency-approximated',
        `${subject}:isolated`,
        `${object} has its cell drawn as an isolated group, so what is blended inside it under a blend mode other than Normal is blended with the cell's own content alone, not with what lies under the paint`,
      );
    }
    for (const { subject, group, reason } of this.parts.frames.directIsolated()) {
      this.parts.warn(
        'transparency-approximated',
        `${subject}:isolated`,
        `${group} drawn directly, since its buffer would pass ${bufferLimitName(reason)}, so what is blended inside it is blended with what lies below it`,
        reason,
      );
    }
  }

  // What drawing a group composited as a unit approximates: a knockout group drawn as a non-knockout one (11.4.6) and a soft mask that was never begun, as one whose G is not a stream.
  private groupApproximations(event: Extract<DrawEvent, { readonly kind: 'begin-group' }>, masked: boolean): Array<string> {
    const approximated: Array<string> = [];
    if (event.knockout) {
      approximated.push('as a non-knockout group');
    }
    if (masked && event.softMask !== undefined) {
      approximated.push('without its soft mask');
    }
    return approximated;
  }

  private groupWarning(event: Extract<DrawEvent, { readonly kind: 'begin-group' }>): void {
    const [subject, group] = groupNames(event);
    this.parts.warn('transparency-approximated', subject, `${group} drawn directly, the paints at the folded alpha, without the soft mask or knockout`);
  }

  // The entry a soft mask's group pushes (ISO 32000-1:2008, 11.6.5.2): nothing drawn inside discarded content, else a frame its content is drawn into and reduced to the mask when it ends, or nothing drawn for a mask that fails, whose paints are drawn unmasked.
  private maskEntry(event: Extract<DrawEvent, { readonly kind: 'begin-soft-mask' }>): FrameEntry {
    const { frames, masks } = this.parts;
    if (frames.discarding) {
      return DISCARD;
    }
    currentMeter().charge(FRAME_CHARGE_BYTES);
    try {
      return this.buildMask(event);
    } catch (error: unknown) {
      const skip = skipped(error);
      if (skip === undefined) {
        throw error;
      }
      masks.fail(event.sequence, event.mask, skip.reason);
      return DISCARD;
    }
  }

  private buildMask(event: Extract<DrawEvent, { readonly kind: 'begin-soft-mask' }>): FrameEntry {
    const { frames, masks, chain, colours, transfers, warn } = this.parts;
    const { mask, sequence } = event;
    // Every paint and group the mask applies to lies inside the clip in force at the gs that set it, so that clip is looked up first: when it has failed or fails now, nothing under it is drawn, and nothing more of the mask is read, charged or warned of.
    const applied = this.appliedClip(event);
    if (applied === undefined) {
      return DISCARD;
    }
    if (applied === 'failed') {
      masks.fail(sequence, mask, chain.failureOf(event.clip));
      this.lostMasks.add(mask);
      return DISCARD;
    }
    const subject = maskSubject(mask);
    // Table 144: S is Alpha or Luminosity.
    const luminosity = mask.subtype === 'Luminosity';
    if (!luminosity && mask.subtype !== 'Alpha') {
      masks.fail(sequence, mask, MASK_SUBTYPE_REASON);
      return DISCARD;
    }
    // Table 144: G is a transparency group XObject, which ISO 32000-1:2008, 8.10.2, Table 95 gives the Subtype Form; a G whose Subtype is absent is read as one.
    const subtype = this.formEntry(event.form, SUBTYPE);
    if (subtype.kind === 'failed') {
      masks.fail(sequence, mask, subtype.reason);
      return DISCARD;
    }
    if (subtype.value !== undefined && !(subtype.value.kind === 'name' && nameIs(subtype.value.bytes, 'Form'))) {
      masks.fail(sequence, mask, MASK_GROUP_REASON);
      return DISCARD;
    }
    let transfer: TransferReading;
    try {
      transfer = transfers.read(mask.dictionary.get(TR));
    } catch (error: unknown) {
      if (!unreadable(error)) {
        throw error;
      }
      masks.fail(sequence, mask, error.reason ?? MASK_TRANSFER_REASON);
      return DISCARD;
    }
    if (transfer.kind === 'refused') {
      masks.fail(sequence, mask, transfer.reason ?? MASK_TRANSFER_REASON);
      return DISCARD;
    }
    if (transfer.named) {
      warn(
        'transparency-approximated',
        `${subject}:TR`,
        `${maskWords(mask)} reads its transfer function, a name other than Identity and Default, as the identity`,
      );
    }
    const { table } = transfer;
    let colourMode = frames.frame.colourMode;
    let backdrop: readonly [number, number, number] = [0, 0, 0];
    // 11.6.5.2: outside the group's bounding box the mask is the transfer function of 0 for Alpha, and of the backdrop's luminosity for Luminosity.
    let outside = table[0] ?? 0;
    if (luminosity) {
      const entry = this.formEntry(event.form, GROUP);
      if (entry.kind === 'failed') {
        masks.fail(sequence, mask, entry.reason);
        return DISCARD;
      }
      const group = dictionaryOf(entry.value);
      let read: LuminosityGroup;
      try {
        read = colours.luminosityGroup(group?.get(CS), this.maskResources(event.form), mask.dictionary.get(BC));
      } catch (error: unknown) {
        if (!unreadable(error)) {
          throw error;
        }
        masks.fail(sequence, mask, error.reason ?? MASK_GROUP_REASON);
        return DISCARD;
      }
      if (read.colourSpace === 'absent') {
        warn(
          'transparency-approximated',
          `${subject}:CS`,
          `${maskWords(mask)} has no group colour space, which a luminosity mask requires, so its group is read in DeviceGray, DeviceRGB and DeviceCMYK without calibration`,
        );
      } else if (read.colourSpace === 'unusable') {
        warn(
          'transparency-approximated',
          `${subject}:CS`,
          `${maskWords(mask)} has a group colour space that a luminosity mask's group cannot use, so its group is read in DeviceGray, DeviceRGB and DeviceCMYK without calibration and its backdrop colour as one grey`,
        );
      }
      if (read.backdropReading === 'ignored') {
        warn(
          'transparency-approximated',
          `${subject}:BC`,
          `the backdrop colour of ${maskWords(mask)} is not a number for each component of its group colour space, so it is the colour space's initial colour`,
        );
      }
      colourMode = read.mode;
      backdrop = [(read.backdrop >> 16) & 0xff, (read.backdrop >> 8) & 0xff, read.backdrop & 0xff];
      outside = table[luminosityByte(backdrop[0], backdrop[1], backdrop[2])] ?? 0;
    }
    // Nothing of the mask's group lies outside the group's own clip, its BBox (ISO 32000-1:2008, 8.10.2, Table 95), outside which the mask takes its outside value (11.6.5.2).
    const own = chain.clipFor(event.state.drawClip);
    if (own === 'failed') {
      masks.fail(sequence, mask, chain.failureOf(event.state.drawClip));
      return DISCARD;
    }
    const box = intersectBounds(intersectBounds(frames.box, clipBounds(applied)), clipBounds(own));
    const build: MaskBuild = { mask, begin: sequence, luminosity, table, outside, backdrop, colourMode };
    if (bandPixels(box) === 0) {
      currentMeter().charge(KEPT_MASK_CHARGE_BYTES);
      masks.hold(sequence, mask, KEPT_MASK_RECORD_BYTES);
      masks.keep(sequence, { bytes: new Uint8Array(0), box, outside });
      return DISCARD;
    }
    return frames.maskEntry(box, build);
  }

  // The clip in force at the gs that set a soft mask, or undefined when its node fails as the mask begins, passing a limit bounding one object or meeting a ParseError, an UnsupportedFeatureError or a GeometryError: every paint and group the mask applies to lies under that node, so none of them is drawn or reaches a warning of its own, and this one warning, under the begin event's sequence, says so; the mask fails with the reason of the failure.
  // The mask group's own clip is looked up apart: when it fails, the mask fails, and the paints under it are drawn unmasked with the warning of a failed mask.
  private appliedClip(event: Extract<DrawEvent, { readonly kind: 'begin-soft-mask' }>): Clip | 'failed' | undefined {
    try {
      return this.parts.chain.clipFor(event.clip);
    } catch (error: unknown) {
      const skip = skipped(error);
      if (skip === undefined) {
        throw error;
      }
      const detail = `soft mask ${String(event.sequence)} is not built, and nothing under the clip in force where it is set is drawn: ${error instanceof Error ? error.message : String(error)}`;
      this.parts.warn('paint-not-drawn', String(event.sequence), detail, skip.reason);
      this.parts.masks.fail(event.sequence, event.mask, skip.reason);
      this.lostMasks.add(event.mask);
      return undefined;
    }
  }

  // An entry of a soft mask's group, or, when it cannot be read, the reason the mask fails with: the error's own, else MASK_GROUP_REASON.
  private formEntry(
    form: PdfStream,
    key: Uint8Array,
  ): { readonly kind: 'read'; readonly value: PdfObject | undefined } | { readonly kind: 'failed'; readonly reason: RenderWarningReason } {
    try {
      return { kind: 'read', value: this.parts.document.objects.deref(form.dictionary.get(key)) };
    } catch (error: unknown) {
      if (!unreadable(error)) {
        throw error;
      }
      return { kind: 'failed', reason: error.reason ?? MASK_GROUP_REASON };
    }
  }

  // The resources a soft mask's group is drawn against: its own, else the page's.
  private maskResources(form: PdfStream): PdfDictionaryEntries | undefined {
    return dictionaryOf(this.parts.document.objects.deref(form.dictionary.get(RESOURCES))) ?? this.parts.pageResources();
  }

  // The mask a paint under `softMask` is composited through: the mask built, or none, with a warning, for a mask that failed or was never begun, as one whose G is not a stream.
  private maskOf(event: PaintEvent): CoverageMask | undefined {
    const { softMask } = event.state;
    if (softMask === undefined) {
      return undefined;
    }
    const state = this.parts.masks.stateOf(softMask);
    if (state?.kind === 'built') {
      return state.coverage;
    }
    if (state?.kind === 'failed') {
      this.maskFailed(softMask, state);
      return undefined;
    }
    const { warn, document } = this.parts;
    const { group } = softMask;
    if (group === undefined) {
      const stream = paintStream(document, event);
      warn(
        'transparency-approximated',
        `soft-mask:${stream.key}`,
        `a soft mask with no group is not applied in ${stream.description}, and the paints under it are drawn unmasked`,
      );
    } else {
      warn(
        'transparency-approximated',
        referenceSubject(group),
        `a soft mask is not applied, and the paints under the mask whose group is ${referenceSubject(group)} are drawn unmasked`,
      );
    }
    return undefined;
  }

  // One warning for each mask group whose mask failed, with the reason of the error or limit behind it.
  private maskFailed(mask: SoftMask, state: Extract<MaskState, { readonly kind: 'failed' }>): void {
    const subject = maskSubject(mask);
    this.parts.warn(
      'transparency-approximated',
      subject,
      `a soft mask is not applied, and the paints under the mask whose group is ${subject} are drawn unmasked`,
      state.reason,
    );
  }

  // Routes an event of the cell being drawn to its tile's drawer, or discards it; the cell's own end-tiling ends the route and composites the paint that waited for the tile.
  private routeCell(cell: CellRoute, event: DrawEvent): void {
    if (event.kind === 'begin-tiling') {
      cell.depth++;
    } else if (event.kind === 'end-tiling') {
      if (cell.depth === 0) {
        this.cell = undefined;
        if (cell.tile !== undefined) {
          this.endCell(cell.tile);
        }
        return;
      }
      cell.depth--;
    }
    cell.tile?.drawer.draw(event);
  }

  // The route of a cell that begins: drawn into a tile when it is the cell of the space of the paint waiting for it (HeldPaint), else discarded, as the cells of paints that are hidden, left out, skipped, drawn flat or not held (`hold`) are. A cell that cannot be tiled draws the paint flat; one whose tile keeps no pixel draws nothing.
  private beginCell(event: Extract<DrawEvent, { readonly kind: 'begin-tiling' }>): CellRoute {
    const { held } = this;
    if (held === undefined || event.paint !== held.sequence || event.space !== held.space) {
      return { depth: 0, tile: undefined };
    }
    this.held = undefined;
    let tile: CellTile | string | undefined;
    try {
      tile = this.tileOf(event, held);
    } catch (error: unknown) {
      const skip = skipped(error);
      if (skip === undefined) {
        throw error;
      }
      this.drawHeldFlat(
        held,
        error instanceof ResourceLimitError ? `its tile would pass ${bufferLimitName(error.reason)}` : 'its cell cannot be read',
        skip.reason,
      );
      return { depth: 0, tile: undefined };
    }
    if (typeof tile === 'string') {
      this.drawHeldFlat(held, tile);
      return { depth: 0, tile: undefined };
    }
    return { depth: 0, tile };
  }

  // The cell's BBox, ordered, its XStep and YStep, and its TilingType where it can be read as a number (ISO 32000-1:2008, Table 75), or undefined when the BBox is not four numbers or a step is not a number other than 0.
  private cellOf(pattern: PdfStream): TilingCell | undefined {
    const { document } = this.parts;
    const box = finiteNumbersOf(document, pattern.dictionary.get(BBOX), 4);
    const xStep = numberOf(document.objects.deref(pattern.dictionary.get(X_STEP)));
    const yStep = numberOf(document.objects.deref(pattern.dictionary.get(Y_STEP)));
    if (box === undefined || xStep === undefined || yStep === undefined) {
      return undefined;
    }
    if (!Number.isFinite(xStep) || !Number.isFinite(yStep) || xStep === 0 || yStep === 0) {
      return undefined;
    }
    const [x0 = 0, y0 = 0, x1 = 0, y1 = 0] = box;
    // TilingType decides only whether a stretched cell is warned of, so one that cannot be read is taken as absent rather than refusing the cell.
    let tilingType: number | undefined;
    try {
      tilingType = numberOf(document.objects.deref(pattern.dictionary.get(TILING_TYPE)));
    } catch (error: unknown) {
      if (!unreadable(error)) {
        throw error;
      }
    }
    return { box: [Math.min(x0, x1), Math.min(y0, y1), Math.max(x0, x1), Math.max(y0, y1)], xStep, yStep, tilingType };
  }

  /**
   * The tile a cell is drawn into, by a drawer of its own whose device matrix maps the page's default space to tile pixels (tileLayout), over frames and a clip chain of its own, whose root clip is the tile; or the words saying why the cell cannot be tiled, or undefined when its tile keeps no pixel, its BBox having no area or none of it lying where the paint reaches, so that the paint draws nothing.
   * Charged FRAME_CHARGE_BYTES, and its pixels as composited, as a group's buffer is; its four bytes a pixel and its record are granted only with FILL_HEADROOM_BYTES a pixel and FILL_RECORD_BYTES still free beside them, then reserved, and a tile past maxRenderBytes throws ResourceLimitError `max-render-bytes` having reserved nothing.
   */
  private tileOf(event: Extract<DrawEvent, { readonly kind: 'begin-tiling' }>, held: HeldPaint): CellTile | string | undefined {
    const cell = this.cellOf(event.pattern);
    if (cell === undefined) {
      return 'its BBox is not four numbers or its XStep or YStep is not a number other than 0';
    }
    const layout = tileLayout(cell, event.state.ctm, this.parts.device, held.box);
    if (layout === 'singular') {
      return 'its matrix maps its cell to no area';
    }
    if (layout === 'step') {
      return 'its XStep or YStep is too long to tile';
    }
    const { width, height } = layout;
    const pixels = width * height;
    if (pixels === 0) {
      return undefined;
    }
    const { colours, warn, text } = this.parts;
    const { memory, charges } = this.parts.surface;
    currentMeter().charge(FRAME_CHARGE_BYTES);
    const reserved = 4 * pixels + BUFFER_RECORD_BYTES;
    if (!Number.isSafeInteger(reserved + FILL_HEADROOM_BYTES * pixels + FILL_RECORD_BYTES)) {
      throw new ResourceLimitError('max-render-bytes', 'The live render buffers exceed the render byte limit.');
    }
    memory.ensure(reserved + FILL_HEADROOM_BYTES * pixels + FILL_RECORD_BYTES);
    memory.reserve(reserved);
    try {
      charges.cells(pixels);
      const rgba = allocate(Uint8ClampedArray, 4 * pixels, "a tiling pattern's tile");
      const box = { left: 0, top: 0, right: width, bottom: height };
      const frames = new Frames({ rgba, width, height, memory, charges, colours, masks: new SoftMasks(memory), pageBox: box, warn });
      const surface: FillSurface = { target: frames.target, memory, charges, guard: { left: -1, top: -1, right: width + 1, bottom: height + 1 } };
      const root: Clip = { rect: box };
      const chain = new ClipChain(surface, root, layout.cellDevice, text, warn);
      const drawer = new PageDrawer({
        ...this.parts,
        surface,
        frames,
        device: layout.cellDevice,
        root,
        chain,
        masks: frames.masks,
        cell: held.tiling.uncoloured ? undefined : held.tiling.named,
      });
      const tile = { ...layout, rgba, colour: held.tiling.uncoloured ? held.tiling.flat : undefined };
      return { drawer, frames, chain, tile, reserved, held, distorted: cell.tilingType === 2 && layout.stretched };
    } catch (error: unknown) {
      memory.release(reserved);
      throw error;
    }
  }

  // Ends a cell drawn into a tile: the tile's drawer finishes, its frames and chain are released, a tile whose copies overlap is folded within one period (foldTile), its fold reserved and charged as composited, and the paint that waited for it is drawn through it (`tiled`); the tile's reservation is released whatever that throws.
  private endCell(cell: CellTile): void {
    try {
      cell.drawer.finish();
    } catch (error: unknown) {
      this.releaseTile(cell);
      throw error;
    }
    let { tile } = cell;
    let folded = 0;
    const { memory, charges } = this.parts.surface;
    try {
      this.closeTile(cell);
      if (overlaps(tile)) {
        const pixels = Math.min(tile.width, tile.columns) * Math.min(tile.height, tile.rows);
        try {
          memory.reserve(4 * pixels);
        } catch (error: unknown) {
          if (!(error instanceof ResourceLimitError)) {
            throw error;
          }
          this.drawHeldFlat(cell.held, `its tile would pass ${bufferLimitName(error.reason)}`, error.reason);
          return;
        }
        folded = 4 * pixels;
        charges.cells(tile.width * tile.height);
        tile = foldTile(tile, allocate(Uint8ClampedArray, folded, "a tiling pattern's folded tile"));
      }
      if (cell.distorted) {
        // ISO 32000-1:2008, Table 75: a TilingType 2 cell "shall not be distorted", its spacing varying by up to a device pixel so that XStep and YStep are achieved on average; here it is spaced as TilingType 1 is.
        const { subject, object } = cell.held.tiling.named();
        this.parts.warn(
          'pattern-approximated',
          `${subject}:distorted`,
          `${object} has TilingType 2 and is drawn with its cell stretched so that its XStep and YStep take whole device pixels, as TilingType 1 is`,
        );
      }
      this.drawHeld(cell.held, this.tiled(this.parts.surface, tile));
    } finally {
      memory.release(cell.reserved + folded);
    }
  }

  // Releases a tile's frames and clip chain, which hold what its cell built, and restores the colour mode and colorants of the frame the tile was begun in.
  private closeTile(cell: CellTile): void {
    try {
      cell.frames.release();
    } finally {
      cell.chain.release();
    }
  }

  private releaseTile(cell: CellTile): void {
    try {
      cell.drawer.release();
      this.closeTile(cell);
    } finally {
      this.parts.surface.memory.release(cell.reserved);
    }
  }

  /**
   * Holds a paint whose part is in a tiling pattern, `tiled`, until the pattern's cell for its space is drawn, with the pixels it can reach: those its clip leaves within the frame it is drawn into, within its soft mask's box where the mask is 0 outside it, and within `reach` where the caller knows more.
   * A paint at alpha 0, or one that reaches no pixel, is not held and returns false, so that it is drawn as in one colour, with no tile and no warning, since no colour it takes can show; its cell's events are then discarded.
   */
  private hold(sequence: number, { space, tiling, alpha }: TiledPart, draw: (surface: FillSurface) => void, reach?: Bounds): boolean {
    const { frames } = this.parts;
    const mask = frames.paintMask;
    let box = intersectBounds(clipBounds(this.clip), frames.box);
    if (mask !== undefined && mask.outside === 0) {
      box = intersectBounds(box, mask.box);
    }
    if (reach !== undefined) {
      box = intersectBounds(box, reach);
    }
    if (alpha === 0 || bandPixels(box) === 0) {
      return false;
    }
    this.held = { sequence, space, tiling, clip: this.clip, mask, blend: frames.paintBlend, draw, box };
    return true;
  }

  // Draws a held paint into `surface` under the clip, soft mask and blend mode it was held under; one that passes a limit bounding one object, or meets a ParseError, an UnsupportedFeatureError or a GeometryError, is skipped with `paint-not-drawn`.
  private drawHeld(held: HeldPaint, surface: FillSurface): void {
    const { frames } = this.parts;
    this.clip = held.clip;
    frames.paintMask = held.mask;
    frames.paintBlend = held.blend;
    try {
      this.readyBlend();
      held.draw(surface);
    } catch (error: unknown) {
      const skip = skipped(error);
      if (skip === undefined) {
        throw error;
      }
      const detail = `paint ${String(held.sequence)} is not drawn: ${error instanceof Error ? error.message : String(error)}`;
      this.parts.warn('paint-not-drawn', String(held.sequence), detail, skip.reason);
    } finally {
      frames.paintMask = undefined;
      frames.paintBlend = 'Normal';
    }
  }

  // Draws a held paint in its pattern's flat colour, with `pattern-approximated` saying why: by default that its cell never began.
  private drawHeldFlat(held: HeldPaint | undefined = this.held, why = 'its cell is not drawn', reason?: RenderWarningReason): void {
    if (held === undefined) {
      return;
    }
    if (held === this.held) {
      this.held = undefined;
    }
    const { subject, object } = held.tiling.named();
    this.parts.warn('pattern-approximated', subject, `${object} is drawn in one flat colour, since ${why}`, reason);
    this.drawHeld(held, this.parts.surface);
  }

  /**
   * The surface a paint in a tiling pattern is drawn into: each coverage the paint composites is composited with the colours of the pattern's tile at each of its pixels (sampleTile), at the paint's alpha, rather than in one colour; the cell's result is so composited with the alpha, blend mode and soft mask of the paint (ISO 32000-1:2008, 11.6.7).
   * The colours are made for a strip of the band at a time (compositeStrips), and the band's pixels are charged as composited.
   */
  private tiled(surface: FillSurface, tile: Tile): FillSurface {
    const { target, charges } = surface;
    const tiledTarget: CompositeTarget = {
      get width() {
        return target.width;
      },
      get height() {
        return target.height;
      },
      get box() {
        return target.box;
      },
      get partialPage() {
        return target.partialPage;
      },
      composite: (band, coverage, colour) => {
        compositeStrips(surface, band, coverage, colour[3], (strip, colours) => {
          charges.cells(bandPixels(strip));
          sampleTile(tile, strip, colours);
        });
      },
      knockout: (fill, stroke) => {
        target.knockout(fill, stroke);
      },
      compositeColours: (band, coverage, colours, alpha) => {
        target.compositeColours(band, coverage, colours, alpha);
      },
    };
    return { ...surface, target: tiledTarget };
  }

  // The alpha a paint's space at an index is drawn at: its own alpha constant, clamped to 0 to 1 (ISO 32000-1:2008, 11.3.7.2), times the alpha folded since the innermost frame with a buffer (11.6.4.4).
  private alphaOf(event: Pick<PaintEvent, 'kind' | 'state'>, index: number): number {
    return clampAlpha(ownPaintAlpha(event, index)) * this.parts.frames.folded;
  }

  private paint(event: PaintEvent, shape: DrawShape, sequence: number): void {
    // A path ended by n after W or W* paints nothing; its clip arrives as a clip event.
    if (event.kind === 'clip') {
      return;
    }
    // A paint whose every part the paint event alone shows to be left out is decided before anything of it is looked up, so that it draws, reads, charges and warns of nothing, as if the page did not paint it; any other is decided where its colour space is resolved.
    if (this.leftOutAhead(event, shape)) {
      return;
    }
    // Only a path or glyphs joins the union of a d1 glyph's paints; anything else composites it first.
    const joinable = shape.kind === 'path' || shape.kind === 'glyphs';
    this.glyphs.prepare(event, joinable);
    try {
      const clip = this.parts.chain.clipFor(event.state.drawClip);
      if (clip === 'failed') {
        return;
      }
      this.clip = clip;
      const { frames } = this.parts;
      frames.paintMask = this.maskOf(event);
      // ISO 32000-1:2008, 11.3.5: the paint is blended with what lies below it under the current blend mode (readyBlend).
      frames.paintBlend = blendModeOf(event.state.blendMode);
      try {
        this.glyphs.enter(event, joinable, frames.paintMask);
        this.dispatch(event, shape, sequence);
      } finally {
        frames.paintMask = undefined;
        frames.paintBlend = 'Normal';
      }
    } catch (error: unknown) {
      const skip = skipped(error);
      if (skip === undefined) {
        throw error;
      }
      const detail = `paint ${String(sequence)} is not drawn: ${error instanceof Error ? error.message : String(error)}`;
      this.parts.warn('paint-not-drawn', String(sequence), detail, skip.reason);
    }
  }

  // ISO 32000-1:2008, 11.3.5: a paint under a blend mode other than Normal is blended with what lies below it, so once its colour is known to draw, and before anything it draws with is reserved, the non-isolated groups' buffers it lands in take in their backdrops (Frames.readyBackdrop), and each isolated group drawn directly around it is warned of. A paint `omitColorants` leaves out never gets here, so it changes no group; anything composited under a blend mode without coming here is readied as Frames.route composites it.
  private readyBlend(): void {
    const { frames } = this.parts;
    if (frames.paintBlend !== 'Normal') {
      this.isolationLost();
      frames.readyBackdrop();
    }
  }

  // The surface the paint being drawn is drawn into: the d1 glyph union's while a run of it is open.
  private get surface(): FillSurface {
    return this.glyphs.open ? this.glyphs.surface : this.parts.surface;
  }

  // Whether the colorants `omitColorants` names leave out every part a paint draws, decided from what the paint event holds alone (OmittedColorants.paintLeftOut), reading no object; false while a soft mask's group is drawn, whose frame draws the colorants (BufferFrame.colorants), since ISO 32000-1:2008, 11.7.3 makes no spot colorant available there. A path's or text's fill is decided by its fill space and its stroke by its stroke space, a stencil mask by its fill space, an image by its own space and a shading by its ColorSpace; in a d1 glyph procedure, and the forms and glyph procedures it runs, every paint is decided by the text's fill colour, in which 9.6.5, Table 113 paints the glyph.
  private leftOutAhead(event: PaintEvent, shape: DrawShape): boolean {
    const omit = this.parts.omitColorants;
    if (omit === undefined || this.parts.frames.frame.colorants === 'drawn') {
      return false;
    }
    if (event.context.colour === 'd1-glyph') {
      return omit.paintLeftOut(event.state.fill, 'unlisted');
    }
    // A pattern's own space is decided by the space the content interpreter appended for it, which is the space it paints in.
    const listed = (index: number): boolean => {
      const use = event.colorSpaces[index];
      return use !== undefined && omit.paintLeftOut(use, appendedSpace(event, index));
    };
    if (shape.kind !== 'path' && shape.kind !== 'glyphs') {
      return listed(0);
    }
    const { fills, strokeIndex } = paintRoles(event, shape.kind);
    const fill = fills && listed(0);
    if (strokeIndex === undefined) {
      return fill;
    }
    return (!fills || fill) && listed(strokeIndex);
  }

  private dispatch(event: PaintEvent, shape: DrawShape, sequence: number): void {
    const { device, paints } = this.parts;
    const { surface } = this;
    const { clip } = this;
    const { state } = event;
    switch (shape.kind) {
      case 'path': {
        // ISO 32000-1:2008, 8.5.3.1 and 11.7.4.4: B and its variants fill and stroke the path as one object.
        const roles = paintRoles(event, 'path');
        const parts = this.partsOf(event, roles);
        if (parts.leftOut) {
          return;
        }
        const [fill, stroke] = this.united(...this.oneObject(parts.fill, parts.stroke, 'a path is filled and stroked with it as one object'));
        const draw = (target: FillSurface): void => {
          paintRawPath(
            target,
            clip,
            shape.path,
            device,
            fill === undefined ? undefined : { rule: shape.rule, ...fill },
            stroke === undefined ? undefined : { line: state.line, ...stroke },
          );
        };
        // A part in a tiling pattern is drawn once the pattern's cell is, which comes after the paint; `oneObject` leaves at most one such part. A fill reaches no pixel beyond its points' box.
        const tiled = tiledPart(fill, stroke, roles);
        if (tiled !== undefined) {
          const reach = stroke === undefined ? pointsReach(shape.path, device) : undefined;
          if (this.hold(sequence, tiled, draw, reach)) {
            return;
          }
        }
        this.readyBlend();
        draw(this.shaded(surface, fill?.shading ?? stroke?.shading, state.ctm));
        return;
      }
      case 'glyphs':
        this.text(event, shape.glyphs, sequence);
        return;
      case 'image':
      case 'inline-image': {
        // ISO 32000-1:2008, 8.9.6.2: a stencil mask paints the fill colour, a pattern included; it is resolved only for the two mask kinds, and a stencil mask whose fill colour is left out is not read.
        const toDevice = multiply(state.ctm, device);
        const alpha = alphaByte(this.alphaOf(event, 0));
        const stencil = event.kind === 'image-mask' || event.kind === 'inline-image-mask';
        // ISO 32000-1:2008, 8.7.3.3: in an uncoloured cell a stencil mask gives its shape alone, as a path does (`partsOf`).
        const colour = !stencil ? undefined : event.context.colour === 'uncoloured-pattern' ? SHAPE_COLOUR : paints.colourOf(event, 0);
        if (colour === 'omitted') {
          return;
        }
        // A stencil mask painted in a shading or tiling pattern is drawn in the pattern's flat colour.
        const fill = colour !== undefined && 'kind' in colour ? this.flat(colour, 'it fills a stencil mask') : colour;
        drawImage(this.page, {
          paint: event,
          shape,
          toDevice,
          alpha,
          fill,
          ready: () => {
            this.readyBlend();
          },
        });
        return;
      }
      case 'shading': {
        const use = event.colorSpaces[0];
        const shading = use === undefined ? undefined : paints.shadingPaint(shape.shading, use, event.resources, undefined, shape.reference, event);
        if (shading === undefined || shading === 'omitted') {
          return;
        }
        this.readyBlend();
        // ISO 32000-1:2008, 8.7.4.2 and 8.7.4.5.1: sh paints the current clip, within the shading's BBox when it has one.
        const box = paints.shadingBox(shape.shading);
        const { width, height } = surface.target;
        const area = box === undefined ? quad([1, 0, 0, 1, 0, 0], [0, 0, width, height]) : quad(multiply(state.ctm, device), box);
        fillDevicePath(this.shaded(surface, shading, state.ctm), area, undefined, clip, shading.flat, alphaByte(this.alphaOf(event, 0)));
        return;
      }
    }
  }

  /**
   * The surface a paint in `shading` is drawn into, `surface` itself where there is none: each coverage the paint composites is composited with the shading's colour at each of its pixels (shadeBand, and MeshColours for a mesh), placed by the shading pattern's matrix or, for a shading `sh` paints, by `ctm`, rather than in one colour.
   * The colours of a shading of type 1 to 3 are made for a strip of the band at a time (compositeStrips), and those of a mesh, which is read whole to draw any part of it, for the whole band, four bytes a pixel reserved with the render memory before they are made and released once composited.
   */
  private shaded(surface: FillSurface, shading: ShadingPaint | undefined, ctm: Matrix): FillSurface {
    if (shading === undefined) {
      return surface;
    }
    const { plan, options } = shading;
    const { meshes } = this.parts;
    const toDevice = multiply(shading.toPage ?? ctm, this.parts.device);
    const { target, memory, charges } = surface;
    const work = {
      charge: (bytes: number): void => {
        currentMeter().charge(bytes);
      },
      cells: (count: number): void => {
        charges.cells(count);
      },
      withBytes: <T>(bytes: number, use: () => T): T => memory.withBytes(bytes, use),
    };
    const shadedTarget: CompositeTarget = {
      get width() {
        return target.width;
      },
      get height() {
        return target.height;
      },
      get box() {
        return target.box;
      },
      get partialPage() {
        return target.partialPage;
      },
      composite: (band, coverage, colour) => {
        if (plan.kind !== 'mesh') {
          compositeStrips(surface, band, coverage, colour[3], (strip, colours) => {
            shadeBand(plan, toDevice, strip, colours, options, work);
          });
          return;
        }
        const pixels = bandPixels(band);
        memory.withBytes(pixels * 4, () => {
          const colours = allocate(Uint8Array, pixels * 4, 'the colours of a shaded band');
          meshes.shade(plan, toDevice, band, target.box, colours, options, work);
          target.compositeColours(band, coverage, colours, colour[3]);
        });
      },
      knockout: (fill, stroke) => {
        target.knockout(fill, stroke);
      },
      compositeColours: (band, coverage, colours, alpha) => {
        target.compositeColours(band, coverage, colours, alpha);
      },
    };
    return { ...surface, target: shadedTarget };
  }

  // The colour a shading pattern is drawn in where it cannot be drawn point by point, or a tiling pattern where its cell cannot be repeated, warned of with `shading-approximated` or `pattern-approximated` under the pattern's subject, `where` saying what it paints there.
  private flat(pattern: ShadingPaint | TilingPaint, where: string): Srgb {
    const named = pattern.named?.();
    if (named !== undefined) {
      this.parts.warn(
        pattern.kind === 'shading' ? 'shading-approximated' : 'pattern-approximated',
        named.subject,
        `${named.object} is drawn in one flat colour where ${where}`,
      );
    }
    return pattern.flat;
  }

  // The fill and stroke of one paint, each part in a shading or tiling pattern drawn flat (`flat`) while the paths of a d1 glyph are united under a soft mask, since the union is composited through the mask once, in one colour (GlyphUnion).
  private united(fill: Part | undefined, stroke: Part | undefined): readonly [Part | undefined, Part | undefined] {
    if (!this.glyphs.open) {
      return [fill, stroke];
    }
    const flatPart = (part: Part | undefined): Part | undefined => {
      const pattern = part === undefined ? undefined : patternOf(part);
      return part === undefined || pattern === undefined
        ? part
        : { colour: this.flat(pattern, "it paints a Type 3 glyph's paths united under a soft mask"), alpha: part.alpha };
    };
    return [flatPart(fill), flatPart(stroke)];
  }

  // The fill and stroke of one paint, a part in a shading or tiling pattern drawn flat (`flat`) when the paint both fills and strokes, since the two are composited as one object (ISO 32000-1:2008, 11.7.4.4), each in one colour.
  private oneObject(fill: Part | undefined, stroke: Part | undefined, where: string): readonly [Part | undefined, Part | undefined] {
    if (fill === undefined || stroke === undefined) {
      return [fill, stroke];
    }
    const flatPart = (part: Part): Part => {
      const pattern = patternOf(part);
      return pattern === undefined ? part : { colour: this.flat(pattern, where), alpha: part.alpha };
    };
    return [flatPart(fill), flatPart(stroke)];
  }

  // The filling and stroking parts of a paint, each its colour and its alpha from 0 to 255, or undefined where the paint does not fill or stroke or the space paints nothing.
  // ISO 32000-1:2008, 9.6.5, Table 113: a d1 glyph's colour "shall be determined by the graphics state in effect each time this glyph is painted by a text-showing operator", so a stroke in a d1 glyph procedure, and in the forms and glyph procedures it runs, is drawn with the text's fill colour at the fill alpha, as Ghostscript 10.05.1 and Poppler 25.03 draw it in every render mode and MuPDF 1.25.1 in render mode 0, and its stroke space is not resolved.
  private partsOf(event: PaintEvent, { fills, strokeIndex }: PaintRoles): PaintParts {
    const { paints } = this.parts;
    // ISO 32000-1:2008, 8.7.3.3: an uncoloured cell gives shapes alone, which the paint drawing the cell paints in the colour scn gave there, so a paint inside it resolves no colour and is drawn as its shape (`sampleTile`).
    if (event.context.colour === 'uncoloured-pattern') {
      const shape = (index: number): Part => ({ colour: SHAPE_COLOUR, alpha: alphaByte(this.alphaOf(event, index)) });
      return { fill: fills ? shape(0) : undefined, stroke: strokeIndex === undefined ? undefined : shape(strokeIndex), leftOut: false };
    }
    const fillColour = fills ? paints.colourOf(event, 0) : undefined;
    const fill = part(fillColour, this.alphaOf(event, 0));
    if (strokeIndex === undefined) {
      return { fill, stroke: undefined, leftOut: fillColour === 'omitted' };
    }
    if (event.context.colour !== 'd1-glyph') {
      const strokeColour = paints.colourOf(event, strokeIndex);
      return {
        fill,
        stroke: part(strokeColour, this.alphaOf(event, strokeIndex)),
        leftOut: (!fills || fillColour === 'omitted') && strokeColour === 'omitted',
      };
    }
    if (fills) {
      return { fill, stroke: fill, leftOut: fillColour === 'omitted' };
    }
    const strokeColour = paints.fillOf(event);
    const stroke = part(strokeColour, this.alphaOf({ kind: 'fill', state: event.state }, 0));
    // The cell the content interpreter draws after a stroke is that of its stroke space, not of the text's fill, so a stroke in a tiling pattern is drawn flat.
    return {
      fill,
      stroke: stroke?.tiling === undefined ? stroke : { colour: this.flat(stroke.tiling, "it strokes a Type 3 glyph's paths"), alpha: stroke.alpha },
      leftOut: strokeColour === 'omitted',
    };
  }

  // ISO 32000-1:2008, 9.3.6, Table 106: render modes 0, 2, 4 and 6 fill, 1, 2, 5 and 6 stroke, and 2 and 6 fill and stroke each glyph as one object (11.7.4.4).
  // Each glyph is its own object: one that meets a limit bounding one object, or a ParseError, an UnsupportedFeatureError or a GeometryError, is skipped and the others are drawn.
  // The paint warns once for each reason a glyph was skipped, with the subject `<sequence>:<position>` of the first glyph skipped for it, and a detail that gives the count of glyphs skipped for it and the first one's message.
  private text(event: PaintEvent, glyphs: Extract<DrawShape, { readonly kind: 'glyphs' }>['glyphs'], sequence: number): void {
    const { text } = this.parts;
    const { state } = event;
    text.refresh();
    const roles = paintRoles(event, 'glyphs');
    const parts = this.partsOf(event, roles);
    // Text whose every part is left out is not shaped, so its font is not read for it.
    if (parts.leftOut) {
      return;
    }
    const [fill, stroke] = this.united(...this.oneObject(parts.fill, parts.stroke, 'text is filled and stroked with it as one object'));
    const draw = (outlines: FillSurface): void => {
      this.glyphsOf(event, glyphs, sequence, {
        outlines,
        fill,
        stroke,
        userFromPage: inverse(state.ctm),
        strokeMatrix: multiply(state.ctm, this.parts.device),
      });
    };
    // Text in a tiling pattern is drawn once the pattern's cell is, which comes after the paint; `oneObject` leaves at most one such part.
    const tiled = tiledPart(fill, stroke, roles);
    if (tiled !== undefined && this.hold(sequence, tiled, draw)) {
      return;
    }
    this.readyBlend();
    draw(this.shaded(this.surface, fill?.shading ?? stroke?.shading, state.ctm));
  }

  // The glyphs of one text paint, each drawn as its own object with `paint`.
  private glyphsOf(event: PaintEvent, glyphs: Extract<DrawShape, { readonly kind: 'glyphs' }>['glyphs'], sequence: number, paint: GlyphPaint): void {
    const { warn } = this.parts;
    const failures = new Map<RenderWarningReason | undefined, { readonly first: number; readonly message: string; count: number }>();
    for (let index = 0; index < glyphs.shown.glyphs.length; index++) {
      const glyph = drawGlyphAt(glyphs, index);
      if (glyph === undefined) {
        continue;
      }
      try {
        this.glyph(event, glyph, paint);
      } catch (error: unknown) {
        const skip = skipped(error);
        if (skip === undefined) {
          throw error;
        }
        const failure = failures.get(skip.reason);
        if (failure === undefined) {
          failures.set(skip.reason, { first: index, message: error instanceof Error ? error.message : String(error), count: 1 });
        } else {
          failure.count++;
        }
      }
    }
    for (const [reason, { first, message, count }] of failures) {
      const detail =
        count === 1
          ? `glyph ${String(first)} of paint ${String(sequence)} is not drawn: ${message}`
          : `${String(count)} glyphs of paint ${String(sequence)} are not drawn, the first is glyph ${String(first)}: ${message}`;
      warn('paint-not-drawn', `${String(sequence)}:${String(first)}`, detail, reason);
    }
  }

  // One glyph as its own object. A glyph drawn as a box is filled grey once, at the larger of the alphas of the parts the render mode paints whose colour draws, the fill's alpha for the fill and the stroke's for the stroke: a /None Separation or a colour that cannot be resolved draws no box for its part (ISO 32000-1:2008, 8.6.6.4).
  private glyph(event: PaintEvent, glyph: DrawGlyph, paint: GlyphPaint): void {
    const { device, text } = this.parts;
    const { surface } = this;
    const { clip } = this;
    const shape = text.shape(glyph);
    const toGlyph = multiply(GLYPH_SPACE, glyph.matrix);
    if (shape.kind === 'box') {
      if (paint.fill !== undefined || paint.stroke !== undefined) {
        fillDevicePath(
          surface,
          shapePath(shape, multiply(toGlyph, device)),
          undefined,
          clip,
          BOX_GREY,
          Math.max(paint.fill?.alpha ?? 0, paint.stroke?.alpha ?? 0),
        );
      }
      return;
    }
    const { fill, stroke, userFromPage } = paint;
    // The pen is round in user space, so a glyph is stroked from user space: glyph space × 1/1000 × Trm × CTM⁻¹; a singular CTM strokes nothing.
    const strokes = stroke !== undefined && userFromPage !== undefined;
    if (fill === undefined && !strokes) {
      return;
    }
    chargeOutlinePoints(shape.path);
    paintParts(
      paint.outlines,
      clip,
      fill === undefined ? undefined : { path: shapePath(shape, multiply(toGlyph, device)), mode: shape.mode, colour: fill.colour, alpha: fill.alpha },
      stroke === undefined || userFromPage === undefined
        ? undefined
        : {
            subpaths: glyphSubpaths(shape.path, multiply(toGlyph, userFromPage)),
            toDevice: paint.strokeMatrix,
            line: event.state.line,
            colour: stroke.colour,
            alpha: stroke.alpha,
          },
    );
  }
}
