import type { ContentSource, PaintEvent, SoftMask } from '../../content/interpreter.ts';
import type { BlendMode } from '../blend.ts';
import type { CoverageMask, KnockoutPart } from '../composite.ts';
import type { Bounds } from '../path.ts';
import type { RenderMemory } from '../renderMemory.ts';
import type { Frames } from '../transparency/frames.ts';
import type { CompositeTarget, FillSurface } from './pageRender.ts';
import type { RenderCharges } from './renderCharges.ts';
import type { RenderWarningKind, RenderWarningReason } from './renderWarnings.ts';

import { allocateBytes } from '../../error/allocation.ts';
import { isPaintRefusal } from '../../error/heldCount.ts';
import { ResourceLimitError } from '../../error/resourceLimitError.ts';
import { mustPropagate } from '../../error/workBudget.ts';
import { blendModeOf } from '../blend.ts';
import { bandPixels, intersectBounds } from '../path.ts';

type Colour = readonly [red: number, green: number, blue: number, alpha: number];

/** The detail of the `transparency-approximated` warning, under the subject `glyph-union`, that a page whose d1 glyph's union could not be widened raises once. */
export const GLYPH_UNION_DETAIL =
  'the paths of a Type 3 glyph described with d1 are composited through their soft mask in parts, since their union could not be widened, so the mask applies more than once where paths of different parts overlap';

/** The procedure of the outermost Type 3 glyph described with d1 that a paint lies in, the same object for every paint of one showing of that glyph, the forms and glyphs it runs included, or undefined for a paint outside one. */
export const d1GlyphOf = (event: PaintEvent): ContentSource | undefined =>
  event.context.colour === 'd1-glyph' ? event.context.sources.find(source => source.kind === 'type3-glyph' && source.described === 'd1') : undefined;

// ISO 32000-1:2008, 11.3.7.3: Union(b, s) = b + s − b × s, on coverage bytes, rounded half up.
const unite = (backdrop: number, source: number): number => {
  if (source === 0 || backdrop === 255) {
    return backdrop;
  }
  if (backdrop === 0 || source === 255) {
    return source;
  }
  const product = source * (255 - backdrop) + 128;
  return backdrop + ((product + (product >> 8)) >> 8);
};

const sameColour = (a: Colour, b: Colour): boolean => a[0] === b[0] && a[1] === b[1] && a[2] === b[2] && a[3] === b[3];

const contains = (outer: Bounds, inner: Bounds): boolean =>
  inner.left >= outer.left && inner.top >= outer.top && inner.right <= outer.right && inner.bottom <= outer.bottom;

const unionBounds = (a: Bounds, b: Bounds): Bounds => ({
  left: Math.min(a.left, b.left),
  top: Math.min(a.top, b.top),
  right: Math.max(a.right, b.right),
  bottom: Math.max(a.bottom, b.bottom),
});

// The paints of one showing of a d1 glyph under one built soft mask, and the coverage they have united so far, in one colour.
interface Run {
  readonly glyph: ContentSource;
  readonly softMask: SoftMask;
  readonly mask: CoverageMask;
  readonly blendMode: BlendMode;
  colour: Colour | undefined;
  box: Bounds | undefined;
  bytes: Uint8Array;
}

/**
 * The shape of a Type 3 glyph described with d1 under a soft mask, composited once: Table 113 executes such a glyph's description "solely to determine the glyph's shape", and an elementary object such as text has one shape (ISO 32000-1:2008, 9.6.5 and 11.3.7.2), so the paints of one showing of the glyph are united, Union(b, s) = b + s − b × s on their coverage bytes (11.3.7.3), and the union is composited in their colour through the mask once, where their own overlaps would otherwise be masked once for each paint.
 * A run of paints starts at the first paint of a glyph under a built mask and takes every later paint of the same showing under the same mask and blend mode, until `flush` composites it: the draw handler flushes before every draw event but a clip and a paint that joins the run, so that the run is composited into the frame and under the mask it was drawn for, before that mask is dropped; a paint in another colour or alpha, such as a glyph drawn as a grey box, composites the run so far first and starts the union again. A paint with per-pixel colours composites the run first and is composited as it is.
 * The union's bytes, one a pixel of the bounds its bands cover inside the target's box, are reserved on the render memory only while a draw event is handled (`hold` and `release`), so that nothing stays reserved when the interpretation throws between events; each band united is charged as pixels composited, and so is the union each time it grows.
 */
export class GlyphUnion {
  /** The surface the paints of a run are drawn into: the target unites their coverage instead of compositing it. */
  readonly surface: FillSurface;
  private readonly frames: Frames;
  private readonly memory: RenderMemory;
  private readonly charges: RenderCharges;
  private readonly warn: (kind: RenderWarningKind, subject: string, detail: string, reason?: RenderWarningReason) => void;
  private run: Run | undefined;
  private reserved = 0;

  constructor(frames: Frames, surface: FillSurface, warn: (kind: RenderWarningKind, subject: string, detail: string, reason?: RenderWarningReason) => void) {
    this.frames = frames;
    this.warn = warn;
    this.memory = surface.memory;
    this.charges = surface.charges;
    const base = frames.target;
    const target: CompositeTarget = {
      width: base.width,
      height: base.height,
      get box() {
        return base.box;
      },
      get partialPage() {
        return base.partialPage;
      },
      composite: (band, coverage, colour) => {
        this.add(band, coverage, colour);
      },
      knockout: (fill, stroke) => {
        this.knockout(fill, stroke);
      },
      compositeColours: (band, coverage, colours, alpha) => {
        this.flush();
        base.compositeColours(band, coverage, colours, alpha);
      },
    };
    this.surface = { ...surface, target };
  }

  /** Whether a run is open, so that the paint being drawn is drawn into `surface`. */
  get open(): boolean {
    return this.run !== undefined;
  }

  /** Reserves the union's bytes while a draw event is handled. */
  hold(): void {
    const size = this.run?.bytes.length ?? 0;
    if (size > 0) {
      this.memory.reserve(size);
      this.reserved = size;
    }
  }

  /** Releases what `hold` and the event's growth reserved, keeping the union for the next event. */
  release(): void {
    const { reserved } = this;
    this.reserved = 0;
    this.memory.release(reserved);
  }

  /** Before anything of a paint is looked up: composites the run unless the paint, a path or glyphs as `joinable` says, is of the run's glyph under its soft mask, so that what the paint looks up is not refused for the union's bytes. */
  prepare(event: PaintEvent, joinable: boolean): void {
    const { run } = this;
    if (
      run !== undefined &&
      !(joinable && run.glyph === d1GlyphOf(event) && run.softMask === event.state.softMask && run.blendMode === blendModeOf(event.state.blendMode))
    ) {
      this.flush();
    }
  }

  /** Once a paint's mask is known: opens a run for a path or glyphs of a d1 glyph under a built `mask`, unless one is open for it. */
  enter(event: PaintEvent, joinable: boolean, mask: CoverageMask | undefined): void {
    this.prepare(event, joinable);
    const glyph = joinable && mask !== undefined ? d1GlyphOf(event) : undefined;
    const { softMask } = event.state;
    if (this.run === undefined && glyph !== undefined && softMask !== undefined && mask !== undefined) {
      this.run = { glyph, softMask, mask, blendMode: blendModeOf(event.state.blendMode), colour: undefined, box: undefined, bytes: new Uint8Array(0) };
    }
  }

  /** Composites the run's union once through its soft mask into the innermost frame, and closes the run. */
  flush(): void {
    const { run } = this;
    if (run === undefined) {
      return;
    }
    this.run = undefined;
    this.composite(run);
  }

  private composite(run: Run): void {
    const { box, colour, bytes } = run;
    try {
      if (box !== undefined && colour !== undefined) {
        const { frames } = this;
        const saved = frames.paintMask;
        const savedBlend = frames.paintBlend;
        frames.paintMask = run.mask;
        frames.paintBlend = run.blendMode;
        try {
          frames.target.composite(box, bytes, colour);
        } finally {
          frames.paintMask = saved;
          frames.paintBlend = savedBlend;
        }
      }
    } finally {
      run.box = undefined;
      run.colour = undefined;
      run.bytes = new Uint8Array(0);
      this.release();
    }
  }

  private knockout(fill: KnockoutPart, stroke: KnockoutPart): void {
    // In a d1 glyph the stroke is drawn in the fill's colour at the fill's alpha, so the two parts of one paint unite as two paints do.
    const { run } = this;
    if (run !== undefined && sameColour(fill.colour, stroke.colour)) {
      // The union is widened to both parts first, so that a refusal writes nothing of either.
      if (run.colour !== undefined && !sameColour(run.colour, fill.colour)) {
        this.composite(run);
      }
      const box = this.frames.target.box;
      const areas = [intersectBounds(fill.band, box), intersectBounds(stroke.band, box)].filter(area => bandPixels(area) > 0);
      const [first, second] = areas;
      if (first !== undefined) {
        this.widen(run, second === undefined ? first : unionBounds(first, second));
      }
      this.add(fill.band, fill.coverage, fill.colour);
      this.add(stroke.band, stroke.coverage, stroke.colour);
      return;
    }
    this.flush();
    this.frames.target.knockout(fill, stroke);
  }

  private add(band: Bounds, coverage: Uint8Array, colour: Colour): void {
    const { run } = this;
    if (run === undefined) {
      this.frames.target.composite(band, coverage, colour);
      return;
    }
    if (run.colour !== undefined && !sameColour(run.colour, colour)) {
      this.composite(run);
    }
    run.colour = colour;
    const area = intersectBounds(band, this.frames.target.box);
    const pixels = bandPixels(area);
    if (pixels === 0) {
      return;
    }
    this.widen(run, area);
    this.charges.cells(pixels);
    const { box = area, bytes } = run;
    const width = box.right - box.left;
    const bandWidth = band.right - band.left;
    for (let y = area.top; y < area.bottom; y++) {
      let at = (y - box.top) * width + area.left - box.left;
      let from = (y - band.top) * bandWidth + area.left - band.left;
      for (let x = area.left; x < area.right; x++) {
        bytes[at] = unite(bytes[at] ?? 0, coverage[from] ?? 0);
        at++;
        from++;
      }
    }
  }

  // Widens the union to `area`; when the render memory refuses the wider union, maxHeldBytes refusing it as one paint's own included, the run so far is composited and the union starts again at `area`, which only then may be refused, and the page is warned once, under one subject, with the reason of the limit, that the glyph's paths were masked in parts.
  private widen(run: Run, area: Bounds): void {
    try {
      this.grow(run, area);
    } catch (error: unknown) {
      if (!(error instanceof ResourceLimitError) || (mustPropagate(error) && !isPaintRefusal(error)) || run.box === undefined) {
        throw error;
      }
      const { colour } = run;
      this.composite(run);
      run.colour = colour;
      this.warn('transparency-approximated', 'glyph-union', GLYPH_UNION_DETAIL, error.reason);
      this.grow(run, area);
    }
  }

  // Widens the union to `area`, reserving the larger buffer before the smaller is released.
  private grow(run: Run, area: Bounds): void {
    const old = run.box;
    if (old !== undefined && contains(old, area)) {
      return;
    }
    const box = old === undefined ? area : unionBounds(old, area);
    const size = bandPixels(box);
    this.memory.reserve(size);
    const held = this.reserved;
    this.reserved = size;
    this.memory.release(held);
    this.charges.cells(size);
    const bytes = allocateBytes(size, "a glyph's union");
    if (old !== undefined) {
      const width = box.right - box.left;
      const oldWidth = old.right - old.left;
      for (let y = old.top; y < old.bottom; y++) {
        const start = (y - old.top) * oldWidth;
        bytes.set(run.bytes.subarray(start, start + oldWidth), (y - box.top) * width + old.left - box.left);
      }
    }
    run.box = box;
    run.bytes = bytes;
  }
}
