import type { DrawEvent, DrawGlyph, DrawShape, PaintEvent } from '../../content/interpreter.ts';
import type { Matrix } from '../../content/matrix.ts';
import type { DocumentInternals } from '../../document/documentInternals.ts';
import type { Clip } from '../clip.ts';
import type { RenderColours } from '../colour/renderColour.ts';
import type { DevicePath, PathSegment, Point } from '../path.ts';
import type { ClipChain } from './clipChain.ts';
import type { TextDrawer } from './drawText.ts';
import type { FillSurface, PageRender } from './pageRender.ts';
import type { PaintColours, Srgb } from './paintColour.ts';
import type { RenderWarningKind } from './renderWarnings.ts';

import { FILLING_MODES, STROKING_MODES, paintAlpha } from '../../content/interpreter.ts';
import { multiply } from '../../content/matrix.ts';
import { currentMeter } from '../../document/operation.ts';
import { ParseError } from '../../error/parseError.ts';
import { ResourceLimitError } from '../../error/resourceLimitError.ts';
import { UnsupportedFeatureError } from '../../error/unsupportedFeatureError.ts';
import { drawImage } from '../image/drawImage.ts';

import { paintParts, paintRawPath } from './drawPath.ts';
import { chargeOutlinePoints, glyphSubpaths, shapePath } from './drawText.ts';
import { GeometryError, fillDevicePath } from './pageRender.ts';
import { FUNCTION_LIMITS } from './paintColour.ts';
import { holdingStream, namedReference, referenceSubject, resourceName } from './warningSubject.ts';

/** The limits that bound one object: an object past one is skipped with `paint-not-drawn` and the page goes on. */
const OBJECT_LIMITS: ReadonlySet<string> = new Set([
  'flatten-depth',
  'render-path-segments',
  'render-dash-steps',
  'max-render-bytes',
  'glyph-outline-points',
  'glyph-outline-contours',
  'glyph-outline-depth',
  'glyph-outline-components',
  ...FUNCTION_LIMITS,
]);

/** The colour of a glyph drawn as a box. */
const BOX_GREY: Srgb = [204, 204, 204];

const GLYPH_SPACE: Matrix = [1 / 1000, 0, 0, 1 / 1000, 0, 0];

// Why an error skips one object, or undefined when it ends the page.
const skipped = (error: unknown): { readonly reason: string | undefined } | undefined => {
  if (error instanceof ResourceLimitError) {
    return OBJECT_LIMITS.has(error.reason) ? { reason: error.reason } : undefined;
  }
  if (error instanceof ParseError || error instanceof UnsupportedFeatureError) {
    return { reason: error.reason };
  }
  return error instanceof GeometryError ? { reason: undefined } : undefined;
};

// The inverse of an affine matrix, or undefined for a singular one: the 2 × 2 part is divided by its largest entry first, as the stroke scale is, so that its determinant neither underflows to 0 nor overflows for a matrix whose scale is a double, and the translation is mapped back through the inverse.
const inverse = ([a, b, c, d, e, f]: Matrix): Matrix | undefined => {
  const largest = Math.max(Math.abs(a), Math.abs(b), Math.abs(c), Math.abs(d));
  if (largest === 0 || !Number.isFinite(largest)) {
    return undefined;
  }
  const [na, nb, nc, nd] = [a / largest, b / largest, c / largest, d / largest];
  const determinant = na * nd - nb * nc;
  if (determinant === 0) {
    return undefined;
  }
  const ia = nd / determinant / largest;
  const ib = -nb / determinant / largest;
  const ic = -nc / determinant / largest;
  const id = na / determinant / largest;
  const inverted: Matrix = [ia, ib, ic, id, -(e * ia + f * ic), -(e * ib + f * id)];
  return inverted.every(value => Number.isFinite(value)) ? inverted : undefined;
};

const quad = ([a, b, c, d, e, f]: Matrix, [left, bottom, right, top]: readonly [number, number, number, number]): DevicePath => {
  const at = (x: number, y: number): Point => ({ x: a * x + c * y + e, y: b * x + d * y + f });
  const edge = (x: number, y: number): PathSegment => ({ kind: 'line', end: at(x, y) });
  return { subpaths: [{ start: at(left, bottom), segments: [edge(right, bottom), edge(right, top), edge(left, top)], closed: true }], fillRule: 'nonzero' };
};

const byte = (alpha: number): number => Math.round(alpha * 255);

// A colour and its alpha from 0 to 255.
interface Part {
  readonly colour: Srgb;
  readonly alpha: number;
}

const part = (colour: Srgb | undefined, alpha: number): Part | undefined => (colour === undefined ? undefined : { colour, alpha: byte(alpha) });

// The parts of a paint drawn, either of them undefined when the paint does not draw it.
interface PaintParts {
  readonly fill: Part | undefined;
  readonly stroke: Part | undefined;
}

// What every glyph of one text paint is drawn with: the fill and stroke colours the render mode paints and that resolve, each with its alpha from 0 to 255, the inverse of the CTM, and the matrix from user space to device space.
interface GlyphPaint {
  readonly fill: Part | undefined;
  readonly stroke: Part | undefined;
  readonly userFromPage: Matrix | undefined;
  readonly strokeMatrix: Matrix;
}

/** What the draw handler of one renderPage call draws with. */
export interface PageDrawerParts {
  readonly surface: FillSurface;
  readonly device: Matrix;
  readonly root: Clip;
  readonly chain: ClipChain;
  readonly paints: PaintColours;
  readonly text: TextDrawer;
  readonly colours: RenderColours;
  readonly document: DocumentInternals;
  readonly warn: (kind: RenderWarningKind, subject: string, detail: string, reason?: string) => void;
}

/**
 * The draw handler of one renderPage call: it draws each paint that optional content does not hide under its clip, folding the enclosing groups' alpha into the paint's, so that a transparency group's content is drawn directly, and discards every event between `begin-soft-mask` and `begin-tiling` and their ends, nesting included.
 * Groups, soft masks and blend modes it cannot composite are warned of with `transparency-approximated`, except in content optional content hides or a soft mask or tiling cell holds: a group as it begins, a soft mask or blend mode at each paint it applies to.
 * A paint, or the clip node it needs, that passes a limit bounding one object, or meets a ParseError, an UnsupportedFeatureError or a RangeError of the geometry modules, is skipped with `paint-not-drawn`, whose subject is the paint's draw event sequence and whose reason names the limit or the error's reason; everything else ends the call.
 * Each glyph of a text paint is its own object: one that fails so is skipped alone and the other glyphs are drawn, with one `paint-not-drawn` for each reason glyphs of the paint were skipped for, whose subject is the paint's sequence and the position of the first glyph skipped for that reason, `<sequence>:<position>`. A glyph past a glyph outline limit is instead drawn as a box, with one `paint-not-drawn` per font key and glyph index in the program.
 */
export class PageDrawer {
  readonly page: PageRender;
  private readonly parts: PageDrawerParts;
  private suppressed = 0;
  private clip: Clip;
  private sequence = 0;

  constructor(parts: PageDrawerParts) {
    this.parts = parts;
    this.clip = parts.root;
    const { surface, colours, document, warn } = parts;
    // The getters read the paint being drawn.
    const clipOf = (): Clip => this.clip;
    const sequenceOf = (): number => this.sequence;
    this.page = {
      target: surface.target,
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
      fillPath: (path, colour, alpha) => {
        fillDevicePath(surface, path, undefined, this.clip, colour, alpha);
      },
      get sequence() {
        return sequenceOf();
      },
    };
  }

  /** Handles one draw event; never stops the interpretation. */
  draw(event: DrawEvent): undefined {
    const { warn } = this.parts;
    switch (event.kind) {
      case 'paint':
        if (this.suppressed === 0 && !event.event.hidden) {
          this.paint(event.event, event.shape, event.sequence);
        }
        return undefined;
      case 'begin-group':
        if (this.suppressed === 0 && !event.hidden && (event.alpha < 1 || event.blendMode !== 'Normal' || event.softMask !== undefined || event.knockout)) {
          // The event names no stream that holds the group, so the groups with no object number are one subject.
          const [subject, group] =
            event.reference === undefined
              ? ['group', 'transparency groups with no object number are']
              : [referenceSubject(event.reference), `the transparency group ${referenceSubject(event.reference)} is`];
          warn('transparency-approximated', subject, `${group} drawn directly, the paints at the folded alpha, without the blend mode, soft mask or knockout`);
        }
        return undefined;
      // A soft mask's group makes the mask and never paints the page (ISO 32000-1:2008, 11.6.5.2), so discarding it approximates nothing; each visible paint under the mask is warned of as it is drawn unmasked.
      case 'begin-soft-mask':
      case 'begin-tiling':
        this.suppressed++;
        return undefined;
      case 'end-soft-mask':
      case 'end-tiling':
        this.suppressed--;
        return undefined;
      default:
        // A clip is built at the next paint under it; the end of a group changes nothing drawn.
        return undefined;
    }
  }

  private paint(event: PaintEvent, shape: DrawShape, sequence: number): void {
    // A path ended by n after W or W* paints nothing; its clip arrives as a clip event.
    if (event.kind === 'clip') {
      return;
    }
    this.sequence = sequence;
    try {
      const clip = this.parts.chain.clipFor(event.state.drawClip);
      if (clip === 'failed') {
        return;
      }
      this.clip = clip;
      this.approximations(event);
      this.dispatch(event, shape, sequence);
    } catch (error: unknown) {
      const skip = skipped(error);
      if (skip === undefined) {
        throw error;
      }
      const detail = `paint ${String(sequence)} is not drawn: ${error instanceof Error ? error.message : String(error)}`;
      this.parts.warn('paint-not-drawn', String(sequence), detail, skip.reason);
    }
  }

  private approximations(event: PaintEvent): void {
    const { warn, document } = this.parts;
    const { state } = event;
    if (state.softMask !== undefined) {
      const { group } = state.softMask;
      if (group === undefined) {
        const stream = holdingStream(document, event.context, event.resourceChain);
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
    }
    // ISO 32000-1:2008, 11.3.5: the interpreter reads Compatible as Normal.
    if (state.blendMode !== 'Normal') {
      warn('transparency-approximated', state.blendMode, `the blend mode ${state.blendMode} is drawn as Normal`);
    }
  }

  private dispatch(event: PaintEvent, shape: DrawShape, sequence: number): void {
    const { surface, device, paints } = this.parts;
    const { clip } = this;
    const { state } = event;
    switch (shape.kind) {
      case 'path': {
        // ISO 32000-1:2008, 8.5.3.1 and 11.7.4.4: B and its variants fill and stroke the path as one object.
        const strokeIndex = event.kind === 'stroke' ? 0 : event.kind === 'fill-stroke' ? 1 : undefined;
        const { fill, stroke } = this.partsOf(event, event.kind === 'fill' || event.kind === 'fill-stroke', strokeIndex);
        paintRawPath(
          surface,
          clip,
          shape.path,
          device,
          fill === undefined ? undefined : { rule: shape.rule, ...fill },
          stroke === undefined ? undefined : { line: state.line, ...stroke },
        );
        return;
      }
      case 'glyphs':
        this.text(event, shape.glyphs, sequence);
        return;
      case 'image':
      case 'inline-image': {
        const mask = event.kind === 'image-mask' || event.kind === 'inline-image-mask';
        drawImage(this.page, {
          paint: event,
          shape,
          toDevice: multiply(state.ctm, device),
          alpha: byte(paintAlpha(event, 0)),
          fill: mask ? paints.colourOf(event, 0) : undefined,
        });
        return;
      }
      case 'shading': {
        const use = event.colorSpaces[0];
        const colour = use === undefined ? undefined : paints.shadingColour(shape.shading, use, event.resources, false, shape.reference);
        if (colour === undefined) {
          return;
        }
        // ISO 32000-1:2008, 8.7.4.2 and 8.7.4.5.1: sh paints the current clip, within the shading's BBox when it has one.
        const box = paints.shadingBox(shape.shading);
        const { width, height } = surface.target;
        const area = box === undefined ? quad([1, 0, 0, 1, 0, 0], [0, 0, width, height]) : quad(multiply(state.ctm, device), box);
        this.shadingWarning(event, shape);
        fillDevicePath(surface, area, undefined, clip, colour, byte(paintAlpha(event, 0)));
        return;
      }
    }
  }

  // A shading sh paints is named by its Shading resource name and reference; one that is not an indirect object is keyed by the stream that holds it, so that its warning is one for that stream, and named by the first one's resource name.
  private shadingWarning(event: PaintEvent, shape: Extract<DrawShape, { readonly kind: 'shading' }>): void {
    const { warn, document } = this.parts;
    if (shape.reference !== undefined) {
      warn(
        'shading-approximated',
        referenceSubject(shape.reference),
        `the shading ${namedReference(document, event.resources, 'Shading', shape.reference)} is drawn in one flat colour`,
      );
      return;
    }
    const stream = holdingStream(document, event.context, event.resourceChain);
    const name = resourceName(document, event.resources, 'Shading', shape.shading);
    const first = name === undefined ? '' : `, the first /${name},`;
    warn('shading-approximated', `shading:${stream.key}`, `the shadings with no object number in ${stream.description}${first} are drawn in one flat colour`);
  }

  // The filling and stroking parts of a paint, each its colour and its alpha from 0 to 255, or undefined where the paint does not fill or stroke or the space paints nothing; the fill space is at index 0 and the stroke space at `strokeIndex`, undefined for a paint that does not stroke.
  // ISO 32000-1:2008, 9.6.5, Table 113: a d1 glyph's colour "shall be determined by the graphics state in effect each time this glyph is painted by a text-showing operator", so a stroke in a d1 glyph procedure, and in the forms and glyph procedures it runs, is drawn with the text's fill colour at the fill alpha, as Ghostscript 10.05.1 and Poppler 25.03 draw it in every render mode and MuPDF 1.25.1 in render mode 0, and its stroke space is not resolved.
  private partsOf(event: PaintEvent, fills: boolean, strokeIndex: number | undefined): PaintParts {
    const { paints } = this.parts;
    const fill = fills ? part(paints.colourOf(event, 0), paintAlpha(event, 0)) : undefined;
    if (strokeIndex === undefined) {
      return { fill, stroke: undefined };
    }
    if (event.context.colour !== 'd1-glyph') {
      return { fill, stroke: part(paints.colourOf(event, strokeIndex), paintAlpha(event, strokeIndex)) };
    }
    return { fill, stroke: fills ? fill : part(paints.fillOf(event), paintAlpha({ kind: 'fill', state: event.state }, 0)) };
  }

  // ISO 32000-1:2008, 9.3.6, Table 106: render modes 0, 2, 4 and 6 fill, 1, 2, 5 and 6 stroke, and 2 and 6 fill and stroke each glyph as one object (11.7.4.4).
  // Each glyph is its own object: one that meets a limit bounding one object, or a ParseError, an UnsupportedFeatureError or a RangeError of the geometry modules, is skipped and the others are drawn.
  // The paint warns once for each reason a glyph was skipped, with the subject `<sequence>:<position>` of the first glyph skipped for it, and a detail that gives the count of glyphs skipped for it and the first one's message.
  private text(event: PaintEvent, glyphs: Extract<DrawShape, { readonly kind: 'glyphs' }>['glyphs'], sequence: number): void {
    const { text, warn } = this.parts;
    const { state } = event;
    text.refresh();
    const filling = FILLING_MODES.has(state.renderMode);
    const stroking = STROKING_MODES.has(state.renderMode);
    const { fill, stroke } = this.partsOf(event, filling, stroking ? (filling ? 1 : 0) : undefined);
    const paint: GlyphPaint = {
      fill,
      stroke,
      userFromPage: inverse(state.ctm),
      strokeMatrix: multiply(state.ctm, this.parts.device),
    };
    const failures = new Map<string | undefined, { readonly first: number; readonly message: string; count: number }>();
    for (const [index, glyph] of glyphs.entries()) {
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
    const { surface, device, text } = this.parts;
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
      surface,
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
