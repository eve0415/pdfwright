import type { SoftMask } from '../../content/interpreter.ts';
import type { BlendMode } from '../blend.ts';
import type { ColourMode, NamedColorants, RenderColours } from '../colour/renderColour.ts';
import type { Blending, CoverageMask, Raster } from '../composite.ts';
import type { CompositeTarget } from '../page/pageRender.ts';
import type { RenderCharges } from '../page/renderCharges.ts';
import type { RenderWarningKind, RenderWarningReason } from '../page/renderWarnings.ts';
import type { Bounds } from '../path.ts';
import type { RenderMemory } from '../renderMemory.ts';
import type { SoftMasks } from './softMasks.ts';

import { allocate, allocateBytes } from '../../error/allocation.ts';
import { ResourceLimitError } from '../../error/resourceLimitError.ts';
import { currentMeter } from '../../operation/operation.ts';
import {
  blendBandIn,
  blendColoursIn,
  blendKnockoutIn,
  blendLayer,
  compositeArea,
  compositeBand,
  compositeBandIn,
  compositeColours,
  compositeColoursIn,
  compositeKnockout,
  compositeKnockoutIn,
  compositeLayer,
  compositeNonIsolated,
  underlayBackdrop,
} from '../composite.ts';
import { bufferLimitName } from '../page/renderWarnings.ts';
import { bandPixels, FLAT_SUBPATH_BYTES, HELD_SEGMENT_BYTES, intersectBounds, SUBPATH_POINT_BYTES, SUBPATH_RECORD_BYTES } from '../path.ts';

import { KEPT_MASK_CHARGE_BYTES, KEPT_MASK_RECORD_BYTES, reduceMaskArea } from './softMasks.ts';

const LITTLE_ENDIAN = new Uint8Array(Uint16Array.of(1).buffer, 0, 1)[0] === 1;

/** The bytes a buffered frame's record is reserved at beside its pixels: the frame, its raster, its box, the wrapper of its pixel array without the pixels, the entry and level that hold it, and for a soft mask's frame what it is reduced with. Measured at 430 to 500 bytes of heap on Node for a group's, and about 50 more for a soft mask's. */
export const BUFFER_RECORD_BYTES = 1024;

/** The processed bytes charged for its record, its reservation and its clip's lookup for each frame pushed for a soft mask begun outside discarded content, and for a transparency group drawn below alpha 1, through a soft mask that is built, under a blend mode other than Normal or isolated, granted a buffer or not: charged before the lookup, it is paid too when the clip fails, the box is empty, the mask fails or the buffer would pass maxRenderBytes. A group hidden, discarded, at alpha 0, or non-isolated at alpha 1 under Normal with no mask built is charged nothing. */
export const FRAME_CHARGE_BYTES = 256;

/** The bytes each pixel of a non-isolated group's buffer reserves for its group alpha once the buffer takes in its backdrop: one 32-bit float. */
export const GROUP_ALPHA_BYTES = 4;

/** The bytes a pixel a fill holds while it is scanned, its coverage byte and the eight bytes a cell the accumulating scan reserves for a box it integrates at once, which a buffer is granted only with free beside it over its whole box, with FILL_RECORD_BYTES more; a box the scan takes one row at a time needs less. */
export const FILL_HEADROOM_BYTES = 9;

/**
 * The most bytes the records of a rectangle filled over a whole box hold, which a buffer is granted only with free beside its FILL_HEADROOM_BYTES a pixel: 1,288, the four points and five records of its path (4 × SUBPATH_POINT_BYTES + 5 × SUBPATH_RECORD_BYTES), held while it is flattened, and its flattened subpath and the three points it keeps (FLAT_SUBPATH_BYTES + 3 × HELD_SEGMENT_BYTES), held while it is scanned.
 * A fill of more segments holds more, so it can still be refused inside a buffer granted at that margin.
 */
export const FILL_RECORD_BYTES: number = 4 * SUBPATH_POINT_BYTES + 5 * SUBPATH_RECORD_BYTES + FLAT_SUBPATH_BYTES + 3 * HELD_SEGMENT_BYTES;

/** An alpha constant clamped to 0 to 1, the range ISO 32000-1:2008, 11.3.7.2 gives every shape and opacity input; a value that is not a number is 0. */
export const clampAlpha = (alpha: number): number => (alpha > 0 ? Math.min(alpha, 1) : 0);

/** An alpha from 0 to 1, clamped, as a byte from 0 to 255. */
export const alphaByte = (alpha: number): number => Math.round(clampAlpha(alpha) * 255);

/**
 * A straight-alpha 8-bit sRGB buffer paints are composited into, in the page's pixel coordinates over `raster.box`: the page's own, a transparency group's composited onto the frame below it at `alpha` under `blendMode` when the group ends (ISO 32000-1:2008, 11.4), or a soft mask's group's.
 * `dirty` is the union of the areas painted, which is all that compositing the buffer back has to read, and `reserved` the bytes the buffer and its record hold on the render memory, 0 for the page's.
 */
export interface BufferFrame {
  readonly kind: 'page' | 'group' | 'mask';
  readonly raster: Raster;
  dirty: Bounds | undefined;
  /** The alpha, from 0 to 255, the buffer is composited back at. */
  readonly alpha: number;
  /** The blend mode the buffer is composited back under. */
  readonly blendMode: BlendMode;
  /** Whether the frame is a group's whose content is composited against a transparent backdrop (ISO 32000-1:2008, 11.4.5); true for the page's and a soft mask's, which hold their own backdrop from the start. */
  readonly isolated: boolean;
  /** The group alpha αg of a non-isolated group's buffer once it holds the group's backdrop (11.4.8), one number from 0 to 1 a pixel of its box, and undefined before then and for every other frame, whose own alpha is that. */
  groupAlpha: Float32Array | undefined;
  /** Whether the render memory refused the buffer its group alpha, so that it never takes in its backdrop. */
  backdropRefused: boolean;
  readonly reserved: number;
  /** The colour mode the content inside the frame is resolved in. */
  readonly colourMode: ColourMode;
  /** Whether the paints inside the frame leave out the colorants `omitColorants` names, `left-out`, or draw them, `drawn`, as inside a soft mask's group and every group it draws, since ISO 32000-1:2008, 11.7.3 makes no spot colorant available in a group that defines a soft mask. */
  readonly colorants: NamedColorants;
  /** A group's soft mask, which the buffer is composited back through. */
  readonly mask: CoverageMask | undefined;
  /** A soft mask's group's: what reducing the buffer to the mask takes. */
  readonly build: MaskBuild | undefined;
}

/** What a soft mask's frame is reduced with when its group ends (ISO 32000-1:2008, 11.6.5.2). */
export interface MaskBuild {
  readonly mask: SoftMask;
  /** The sequence of the mask's `begin-soft-mask` event. */
  readonly begin: number;
  /** S Luminosity, whose buffer starts opaque in the backdrop colour and is reduced to its luminosity, rather than S Alpha, whose buffer starts transparent and is reduced to its alpha. */
  readonly luminosity: boolean;
  /** The transfer function TR as a table of 256 bytes. */
  readonly table: Uint8Array;
  /** The mask's value outside its box: TR(0) for Alpha, TR of the backdrop's luminosity for Luminosity. */
  readonly outside: number;
  /** The backdrop colour BC in sRGB, for Luminosity. */
  readonly backdrop: readonly [red: number, green: number, blue: number];
  /** The colour mode the group's content is resolved in. */
  readonly colourMode: ColourMode;
}

/** An isolated transparency group drawn directly because the render memory refused its buffer: the subject it is warned of under, the words that name it, and the reason of the refusal. */
export interface DirectIsolatedGroup {
  readonly subject: string;
  readonly group: string;
  readonly reason: RenderWarningReason | undefined;
}

/**
 * What a begin event pushes: a frame with its own buffer, a group drawn directly into the frame below with its alpha folded into its paints, an isolated group's among them when its buffer was refused, or content that is discarded, as a tiling cell's or a group that draws nothing.
 */
export type FrameEntry =
  | { readonly kind: 'buffer'; readonly frame: BufferFrame }
  | { readonly kind: 'direct'; readonly alpha: number; readonly isolated?: DirectIsolatedGroup | undefined }
  | { readonly kind: 'discard' };

/** The entry of content that draws nothing. */
export const DISCARD: FrameEntry = { kind: 'discard' };

interface Level {
  readonly entry: FrameEntry;
  // The innermost buffer frame and the folded alpha inside the entry.
  readonly frame: BufferFrame;
  readonly folded: number;
  // Whether the entry lies inside a soft mask's group, its own or one it is drawn into.
  readonly masking: boolean;
}

/** What the frames of one renderPage call are made over. */
export interface FrameParts {
  readonly rgba: Uint8ClampedArray;
  readonly width: number;
  readonly height: number;
  readonly memory: RenderMemory;
  readonly charges: RenderCharges;
  /** The call's colour resolver, whose mode and paint colorants follow the innermost buffer frame's. */
  readonly colours: Pick<RenderColours, 'mode' | 'paintColorants'>;
  /** The call's soft masks, which each mask frame is kept in as it ends. */
  readonly masks: SoftMasks;
  /** The page box in device space, whose right and bottom sides can lie inside the buffer's last column and row. */
  readonly pageBox: Bounds;
  /** The call's warning sink. */
  readonly warn: (kind: RenderWarningKind, subject: string, detail: string, reason?: RenderWarningReason) => void;
}

// The bytes a frame's group alpha holds on the render memory.
const groupAlphaBytes = (frame: BufferFrame): number => (frame.groupAlpha === undefined ? 0 : GROUP_ALPHA_BYTES * frame.groupAlpha.length);

// Whether a frame is a non-isolated group's buffer that does not yet hold its backdrop and was never refused it.
const needsBackdrop = (frame: BufferFrame | undefined): boolean =>
  frame !== undefined && frame.kind === 'group' && !frame.isolated && frame.groupAlpha === undefined && !frame.backdropRefused;

const union = (a: Bounds | undefined, b: Bounds): Bounds =>
  a === undefined
    ? b
    : { left: Math.min(a.left, b.left), top: Math.min(a.top, b.top), right: Math.max(a.right, b.right), bottom: Math.max(a.bottom, b.bottom) };

/**
 * The stack of frames of one renderPage call, the page's buffer at the bottom: every begin event pushes one entry and its end event pops it, and every paint is composited through `target` into the innermost frame that has a buffer.
 * `target` keeps the page's width and height, since every frame is in page coordinates, and its `box` is the innermost buffer's, outside which nothing is written: a band is cut to it, and to the mask's box where the mask is 0 outside, before a kernel sees it. Into the page's own buffer, with no mask, it composites as compositeBand, compositeKnockout and compositeColours composite into the page.
 * `folded` is the product of the clamped alphas of the groups drawn directly since the innermost buffer, multiplied outermost first from 1, as the content interpreter multiplies a group's alpha into the alpha of the groups enclosing it, so that where no frame has a buffer a paint's alpha is the interpreter's `paintAlpha`.
 * `paintMask` is the coverage mask the paint being composited is multiplied by, undefined for none; each pixel of a band it applies to is charged as one composited before it is composited.
 * A buffer and its record are reserved on the render memory before the buffer is allocated and released when its entry is popped or `release` is called, so the frames hold no more than the memory grants; the stack is no deeper than the content streams nest.
 */
export class Frames {
  readonly target: CompositeTarget;
  /** The target through which a paint is composited without `paintMask`, as an image with its own SMask is (ISO 32000-1:2008, Table 89). */
  readonly unmasked: CompositeTarget;
  /** The soft masks kept, which `release` releases with the frames. */
  readonly masks: SoftMasks;
  paintMask: CoverageMask | undefined;
  /** The blend mode the paint being composited is blended with (ISO 32000-1:2008, 11.3.5), Normal outside a paint. */
  paintBlend: BlendMode = 'Normal';
  private readonly page: BufferFrame;
  private readonly pageBox: Bounds;
  private readonly levels: Array<Level> = [];
  private discards = 0;
  private readonly memory: RenderMemory;
  private readonly charges: RenderCharges;
  private readonly colours: Pick<RenderColours, 'mode' | 'paintColorants'>;
  private readonly warn: FrameParts['warn'];

  constructor({ rgba, width, height, memory, charges, colours, masks, pageBox, warn }: FrameParts) {
    this.warn = warn;
    this.pageBox = pageBox;
    this.memory = memory;
    this.charges = charges;
    this.colours = colours;
    this.masks = masks;
    const box = { left: 0, top: 0, right: width, bottom: height };
    this.page = {
      kind: 'page',
      raster: { rgba, box },
      dirty: undefined,
      alpha: 255,
      blendMode: 'Normal',
      isolated: true,
      groupAlpha: undefined,
      backdropRefused: false,
      reserved: 0,
      colourMode: colours.mode,
      colorants: colours.paintColorants,
      mask: undefined,
      build: undefined,
    };
    this.target = this.targetOf(rgba, width, height, true);
    this.unmasked = this.targetOf(rgba, width, height, false);
  }

  /** The pixels the innermost buffer frame holds. */
  get box(): Bounds {
    return this.frame.raster.box;
  }

  /** The alpha folded into paints since the innermost buffer frame. */
  get folded(): number {
    return this.levels.at(-1)?.folded ?? 1;
  }

  /** Whether the innermost entries include one whose content is discarded. */
  get discarding(): boolean {
    return this.discards > 0;
  }

  /**
   * The isolated groups drawn directly that what is composited now would blend with what lies below, innermost first: those entered since the innermost buffer that holds its own backdrop, an isolated group's, a soft mask's or the page's, through the buffers of non-isolated groups between, whose backdrops lie below them (ISO 32000-1:2008, 11.4.5, 11.4.8).
   */
  directIsolated(): Array<DirectIsolatedGroup> {
    const found: Array<DirectIsolatedGroup> = [];
    for (let index = this.levels.length - 1; index >= 0; index--) {
      const entry = this.levels[index]?.entry;
      if (entry?.kind === 'buffer') {
        if (entry.frame.kind !== 'group' || entry.frame.isolated) {
          break;
        }
      } else if (entry?.kind === 'direct' && entry.isolated !== undefined) {
        found.push(entry.isolated);
      }
    }
    return found;
  }

  /** Whether what is composited now is blended with the page's own buffer: no buffer entered since holds its own backdrop, an isolated group's or a soft mask's, only the buffers of non-isolated groups, whose backdrops lie below them (ISO 32000-1:2008, 11.4.5, 11.4.8). */
  blendsWithPage(): boolean {
    return this.levels.every(({ entry }) => entry.kind !== 'buffer' || (entry.frame.kind === 'group' && !entry.frame.isolated));
  }

  /** The entries pushed and not yet popped. */
  get depth(): number {
    return this.levels.length;
  }

  /** The innermost buffer frame. */
  get frame(): BufferFrame {
    return this.levels.at(-1)?.frame ?? this.page;
  }

  /**
   * A group's buffer over `box`, composited back at `alpha` from 0 to 255 under `blendMode`: granted only when its four bytes a pixel and its record fit on the render memory with FILL_HEADROOM_BYTES a pixel and FILL_RECORD_BYTES still free beside them, then reserved, its pixels charged as composited, and allocated fully transparent. A non-isolated group's buffer takes in its backdrop only once something is blended into it (`readyBackdrop`).
   * Under a blend mode other than Normal the innermost frame is first made to hold its own backdrop (`readyBackdrop`), since the group's result is blended with all that lies below it.
   * Throws ResourceLimitError `max-render-bytes` when the memory refuses, having reserved nothing for the group, and releases its reservation when anything after it throws, such as ResourceLimitError `allocation-failed` when the engine refuses to allocate the buffer the memory granted.
   */
  groupEntry(box: Bounds, alpha: number, mask?: CoverageMask, blendMode: BlendMode = 'Normal', isolated = false): FrameEntry {
    if (blendMode !== 'Normal') {
      this.readyBackdrop();
    }
    const pixels = bandPixels(box);
    const reserved = 4 * pixels + BUFFER_RECORD_BYTES;
    this.memory.ensure(reserved + FILL_HEADROOM_BYTES * pixels + FILL_RECORD_BYTES);
    this.memory.reserve(reserved);
    try {
      this.charges.cells(pixels);
      const raster = { rgba: allocate(Uint8ClampedArray, 4 * pixels, "a transparency group's buffer"), box };
      const { colourMode, colorants } = this.frame;
      return {
        kind: 'buffer',
        frame: {
          kind: 'group',
          raster,
          dirty: undefined,
          alpha,
          blendMode,
          isolated,
          groupAlpha: undefined,
          backdropRefused: false,
          reserved,
          colourMode,
          colorants,
          mask,
          build: undefined,
        },
      };
    } catch (error: unknown) {
      this.memory.release(reserved);
      throw error;
    }
  }

  /**
   * A soft mask's frame over `box` (ISO 32000-1:2008, 11.6.5.2), granted only when its buffer of four bytes a pixel, its record, and the byte a pixel and the record the mask is kept in fit on the render memory with FILL_HEADROOM_BYTES a pixel and FILL_RECORD_BYTES still free beside them. The mask's bytes are held by the soft masks from then until the mask is dropped; the buffer and its record are reserved until the frame is popped, its pixels charged as composited, and it starts opaque in the backdrop colour for Luminosity, transparent for Alpha.
   * Throws ResourceLimitError `max-render-bytes` when the memory refuses, having reserved nothing, and releases the buffer's reservation when anything after it throws, such as ResourceLimitError `allocation-failed` when the engine refuses to allocate the buffer the memory granted.
   */
  maskEntry(box: Bounds, build: MaskBuild): FrameEntry {
    const pixels = bandPixels(box);
    const reserved = 4 * pixels + BUFFER_RECORD_BYTES;
    const kept = pixels + KEPT_MASK_RECORD_BYTES;
    this.memory.ensure(reserved + kept + FILL_HEADROOM_BYTES * pixels + FILL_RECORD_BYTES);
    this.masks.hold(build.begin, build.mask, kept);
    this.memory.reserve(reserved);
    try {
      this.charges.cells(pixels);
      const rgba = allocate(Uint8ClampedArray, 4 * pixels, "a soft mask's group buffer");
      if (build.luminosity) {
        const [red, green, blue] = build.backdrop;
        if (red === 255 && green === 255 && blue === 255) {
          rgba.fill(255);
        } else {
          const packed = LITTLE_ENDIAN ? ((255 << 24) | (blue << 16) | (green << 8) | red) >>> 0 : ((red << 24) | (green << 16) | (blue << 8) | 255) >>> 0;
          new Uint32Array(rgba.buffer, rgba.byteOffset, pixels).fill(packed);
        }
      }
      return {
        kind: 'buffer',
        frame: {
          kind: 'mask',
          raster: { rgba, box },
          dirty: undefined,
          alpha: 255,
          blendMode: 'Normal',
          isolated: true,
          groupAlpha: undefined,
          backdropRefused: false,
          reserved,
          colourMode: build.colourMode,
          colorants: 'drawn',
          mask: undefined,
          build,
        },
      };
    } catch (error: unknown) {
      this.memory.release(reserved);
      throw error;
    }
  }

  /** Pushes an entry, which takes over the reservation it holds. */
  push(entry: FrameEntry): void {
    const masking = (this.levels.at(-1)?.masking ?? false) || (entry.kind === 'buffer' && entry.frame.kind === 'mask');
    if (entry.kind === 'buffer') {
      this.levels.push({ entry, frame: entry.frame, folded: 1, masking });
      this.colours.mode = entry.frame.colourMode;
      this.colours.paintColorants = entry.frame.colorants;
      return;
    }
    if (entry.kind === 'discard') {
      this.discards++;
    }
    this.levels.push({ entry, frame: this.frame, folded: entry.kind === 'direct' ? this.folded * entry.alpha : this.folded, masking });
  }

  /**
   * Pops the innermost entry: a group's buffer is composited back onto the frame below, over its dirty area, charged as composited first, at its alpha through its soft mask under its blend mode, its backdrop removed first when it took it in (ISO 32000-1:2008, 11.3.5, 11.3.6, 11.4.8, 11.6.4.3), its dirty area charged once more for a buffer that took in its backdrop, and as blended for a blend mode other than Normal; a soft mask's buffer is reduced to the mask's bytes and kept with the soft masks, charged first as composited and KEPT_MASK_CHARGE_BYTES for the mask kept; the buffer's reservation is released whether or not that throws. Nothing is popped below the page.
   */
  pop(): void {
    const level = this.levels.pop();
    if (level === undefined) {
      return;
    }
    const { entry } = level;
    if (entry.kind === 'discard') {
      this.discards--;
      return;
    }
    if (entry.kind === 'direct') {
      return;
    }
    const { frame } = entry;
    try {
      if (frame.kind === 'group') {
        this.compositeBack(frame);
      } else if (frame.build !== undefined) {
        this.keep(frame.raster, frame.dirty, frame.build);
      }
    } finally {
      this.memory.release(frame.reserved + groupAlphaBytes(frame));
      this.colours.mode = this.frame.colourMode;
      this.colours.paintColorants = this.frame.colorants;
    }
  }

  /** Pops every entry without compositing it, releasing every reservation, so that the frames hold nothing once a call ends or throws. */
  release(): void {
    for (let level = this.levels.pop(); level !== undefined; level = this.levels.pop()) {
      if (level.entry.kind === 'buffer') {
        this.memory.release(level.entry.frame.reserved + groupAlphaBytes(level.entry.frame));
      }
    }
    this.discards = 0;
    this.paintMask = undefined;
    this.paintBlend = 'Normal';
    this.colours.mode = this.page.colourMode;
    this.colours.paintColorants = this.page.colorants;
    this.masks.release();
  }

  private compositeBack(frame: BufferFrame): void {
    const { dirty } = frame;
    if (dirty === undefined) {
      return;
    }
    const parent = this.frame;
    const { mask } = frame;
    const area = compositeArea(parent.raster.box, dirty, mask);
    const pixels = bandPixels(area);
    if (pixels === 0) {
      return;
    }
    this.charges.cells(pixels);
    if (mask !== undefined) {
      this.charges.cells(pixels);
    }
    if (frame.blendMode !== 'Normal') {
      this.charges.blended(pixels);
    }
    const blending: Blending = { mode: frame.blendMode, groupAlpha: parent.groupAlpha };
    if (frame.groupAlpha !== undefined) {
      this.charges.cells(pixels);
      compositeNonIsolated(parent.raster, frame.raster, frame.groupAlpha, area, frame.alpha, mask, blending);
    } else if (frame.blendMode !== 'Normal' || parent.groupAlpha !== undefined) {
      blendLayer(parent.raster, frame.raster, area, frame.alpha, mask, blending);
    } else {
      compositeLayer(parent.raster, frame.raster, area, frame.alpha, mask);
    }
    parent.dirty = union(parent.dirty, area);
  }

  /**
   * Makes the innermost frame hold its backdrop when it is the buffer of a non-isolated group that does not yet (ISO 32000-1:2008, 11.4.8), so that what is blended into it is blended with all that lies below the group: the enclosing frames are readied first, outermost first, and each such buffer is composited onto the frame below it as underlayBackdrop composites it, its group alpha reserved on the render memory at GROUP_ALPHA_BYTES a pixel before it is allocated, granted only with FILL_HEADROOM_BYTES a pixel and FILL_RECORD_BYTES still free beside it so that a fill over the group's whole box still fits, and its pixels charged as composited.
   * A frame that already holds its backdrop, an isolated group's, a soft mask's and the page's are left as they are. Where the render memory refuses a group alpha, that frame and those inside it keep blending with their own content alone, never asking again, with one `transparency-approximated` warning for the page under the subject `backdrop` whose reason is `max-render-bytes`, or `max-held-bytes` where `maxHeldBytes` refuses it.
   */
  readyBackdrop(): void {
    const frames = [this.page, ...this.levels.flatMap(level => (level.entry.kind === 'buffer' ? [level.entry.frame] : []))];
    let first = frames.length - 1;
    while (first > 0 && needsBackdrop(frames[first])) {
      first--;
    }
    for (let index = first + 1; index < frames.length; index++) {
      const frame = frames[index];
      const below = frames[index - 1];
      if (frame === undefined || below === undefined) {
        return;
      }
      const pixels = bandPixels(frame.raster.box);
      try {
        this.memory.ensure((GROUP_ALPHA_BYTES + FILL_HEADROOM_BYTES) * pixels + FILL_RECORD_BYTES);
      } catch (error: unknown) {
        if (!(error instanceof ResourceLimitError)) {
          throw error;
        }
        for (const inside of frames.slice(index)) {
          inside.backdropRefused = true;
        }
        this.warn(
          'transparency-approximated',
          'backdrop',
          `the paints in a non-isolated transparency group are blended with the group's own content alone, not with what lies below the group, since its buffer would pass ${bufferLimitName(error.reason)} with the group alpha it takes in its backdrop with`,
          error.reason,
        );
        return;
      }
      this.memory.reserve(GROUP_ALPHA_BYTES * pixels);
      try {
        this.charges.cells(pixels);
        const groupAlpha = allocate(Float32Array, pixels, "a transparency group's alpha");
        underlayBackdrop(frame.raster, below.raster, groupAlpha);
        frame.groupAlpha = groupAlpha;
      } catch (error: unknown) {
        this.memory.release(GROUP_ALPHA_BYTES * pixels);
        throw error;
      }
    }
  }

  private keep({ rgba, box }: Raster, dirty: Bounds | undefined, build: MaskBuild): void {
    const pixels = bandPixels(box);
    this.charges.cells(pixels);
    currentMeter().charge(KEPT_MASK_CHARGE_BYTES);
    const bytes = allocateBytes(pixels, 'a soft mask');
    if (build.outside !== 0) {
      bytes.fill(build.outside);
    }
    if (dirty !== undefined) {
      const area = intersectBounds(box, dirty);
      if (area.left < area.right && area.top < area.bottom) {
        reduceMaskArea(rgba, box, bytes, area, build.table, build.luminosity);
      }
    }
    this.masks.keep(build.begin, { bytes, box, outside: build.outside });
  }

  private targetOf(rgba: Uint8ClampedArray, width: number, height: number, masked: boolean): CompositeTarget {
    const boxOf = (): Bounds => this.box;
    const partialPageOf = (): Bounds | undefined => ((this.levels.at(-1)?.masking ?? false) ? this.pageBox : undefined);
    const route = (
      band: Bounds,
      onPage: () => void,
      inFrame: (raster: Raster, mask: CoverageMask | undefined) => void,
      blended: (raster: Raster, mask: CoverageMask | undefined, blending: Blending) => void,
    ): void => {
      this.route(masked ? this.paintMask : undefined, band, onPage, inFrame, blended);
    };
    return {
      width,
      height,
      get box() {
        return boxOf();
      },
      get partialPage() {
        return partialPageOf();
      },
      composite: (band, coverage, colour) => {
        route(
          band,
          () => {
            compositeBand(rgba, width, band, coverage, colour);
          },
          (raster, mask) => {
            compositeBandIn(raster, band, coverage, colour, mask);
          },
          (raster, mask, blending) => {
            blendBandIn(raster, band, coverage, colour, mask, blending);
          },
        );
      },
      knockout: (fill, stroke) => {
        const band = union(fill.band, stroke.band);
        route(
          band,
          () => {
            compositeKnockout(rgba, width, fill, stroke);
          },
          (raster, mask) => {
            compositeKnockoutIn(raster, fill, stroke, mask);
          },
          (raster, mask, blending) => {
            blendKnockoutIn(raster, fill, stroke, mask, blending);
          },
        );
      },
      compositeColours: (band, coverage, colours, alpha) => {
        route(
          band,
          () => {
            compositeColours(rgba, width, band, coverage, colours, alpha);
          },
          (raster, mask) => {
            compositeColoursIn(raster, band, coverage, colours, alpha, mask);
          },
          (raster, mask, blending) => {
            blendColoursIn(raster, band, coverage, colours, alpha, mask, blending);
          },
        );
      },
    };
  }

  // Composites one band: into the page through the page kernels when the page is the innermost buffer, no mask applies and the paint is Normal, else into the innermost buffer over the band cut to its box, and to the mask's box where the mask is 0 outside it, extending the buffer's dirty area.
  // A paint under a blend mode other than Normal is blended with the buffer, which is first made to hold its backdrop, each pixel charged once more as composited; a Normal paint into a buffer that keeps a group alpha is composited through the blending kernels too, which keep it.
  private route(
    mask: CoverageMask | undefined,
    band: Bounds,
    onPage: () => void,
    inFrame: (raster: Raster, mask: CoverageMask | undefined) => void,
    blended: (raster: Raster, mask: CoverageMask | undefined, blending: Blending) => void,
  ): void {
    const { frame, paintBlend } = this;
    if (frame.kind === 'page' && mask === undefined && paintBlend === 'Normal') {
      onPage();
      return;
    }
    const area = compositeArea(frame.raster.box, band, mask);
    const pixels = bandPixels(area);
    if (pixels === 0) {
      return;
    }
    if (mask !== undefined) {
      this.charges.cells(pixels);
    }
    if (paintBlend !== 'Normal') {
      this.readyBackdrop();
      this.charges.blended(pixels);
    }
    if (paintBlend === 'Normal' && frame.groupAlpha === undefined) {
      inFrame(frame.raster, mask);
    } else {
      blended(frame.raster, mask, { mode: paintBlend, groupAlpha: frame.groupAlpha });
    }
    frame.dirty = union(frame.dirty, area);
  }
}
