import type { SoftMask } from '../../content/interpreter.ts';
import type { CoverageMask } from '../composite.ts';
import type { Bounds } from '../path.ts';
import type { RenderMemory } from '../renderMemory.ts';
import type { CoverageMode } from '../scan.ts';

import { luminosityByte } from '../composite.ts';
import { rectangleCoverage, thinRowMidpoint } from '../scan.ts';

/** The processed bytes charged for each soft mask kept: its entry in the registry, found again at each paint under it, and its release when it is dropped. */
export const KEPT_MASK_CHARGE_BYTES = 256;

/** The bytes a soft mask kept is reserved at beside its byte a pixel: its registry entry and state, its coverage, its box, the wrapper of its byte array without the bytes, and its entries in the registry's two maps and in the content interpreter's map by mask. Measured at 450 to 550 bytes of heap on Node, and 790 to 940 in a render that holds 3,969 masks at once, which also holds each mask's own object. */
export const KEPT_MASK_RECORD_BYTES = 1024;

/** How the paints under a soft mask are drawn: through the mask once it is built, or unmasked because it failed, with the reason of the error or limit behind it where there is one. */
export type MaskState =
  | { readonly kind: 'building' }
  | { readonly kind: 'built'; readonly coverage: CoverageMask }
  | { readonly kind: 'failed'; readonly reason: string | undefined };

interface Kept {
  readonly mask: SoftMask;
  state: MaskState;
  readonly reserved: number;
}

/**
 * Reduces a soft mask's group, drawn into `rgba` over a box of `bytes.length` pixels, to one byte a pixel in `bytes` (ISO 32000-1:2008, 11.6.5.2): the alpha for S Alpha, the luminosity for S Luminosity, ⌊(30 R + 59 G + 11 B + 50) / 100⌋ of its sRGB bytes (11.5.3, the weights of its NOTE 3), each then mapped through the transfer table `table`.
 */
export const reduceMask = (rgba: Uint8ClampedArray, bytes: Uint8Array, table: Uint8Array, luminosity: boolean): void => {
  for (let index = 0, at = 0; index < bytes.length; index++, at += 4) {
    const value = luminosity ? luminosityByte(rgba[at] ?? 0, rgba[at + 1] ?? 0, rgba[at + 2] ?? 0) : (rgba[at + 3] ?? 0);
    bytes[index] = table[value] ?? 0;
  }
};

// ⌊(numerator + ⌊denominator / 2⌋) / denominator⌋, clamped to 255.
const shareByte = (numerator: number, denominator: number): number => Math.min(255, Math.floor((numerator + Math.floor(denominator / 2)) / denominator));

/**
 * Rescales in place the coverage, one byte a pixel of `band`, of a paint drawn into a soft mask's group and scanned in `mode` from a path clipped geometrically to a rectangle within the page box `page`, at each pixel of the page's last column or row that the page box covers in part, by c of 255 as a fill of the page box scanned in that mode covers it: to the share of that part the paint covers, ⌊(255 × coverage + ⌊c / 2⌋) / c⌋ clamped to 255, so that a paint covering the whole part gives 255. The paint's coverage there counts the part on the page only, and the mask built from the group holds at that pixel the mask over that part, which each paint the mask applies to then takes at its own coverage of the pixel (ISO 32000-1:2008, 11.6.4.3, 11.6.5.2): the page's partial coverage counts once, at that paint, and two paints of the group overlapping there composite as over a whole pixel. A pixel c is 0 at is left as it is.
 */
export const stretchPageEdge = (
  band: Bounds,
  coverage: Uint8Array,
  page: Bounds,
  mode: CoverageMode,
  reference: typeof rectangleCoverage = rectangleCoverage,
): void => {
  const column = Math.floor(page.right);
  const row = Math.floor(page.bottom);
  const right = column < page.right && column >= band.left && column < band.right;
  const bottom = row < page.bottom && row >= band.top && row < band.bottom;
  const thinSample = bottom && mode === 'overlapping' ? thinRowMidpoint(page.bottom) : undefined;
  const stride = band.right - band.left;
  const stretch = (index: number, share: number): void => {
    coverage[index] = shareByte(255 * (coverage[index] ?? 0), share);
  };

  // Every pixel of a straight edge within the band has the same reference coverage apart from the corner.
  const endY = Math.min(row, band.bottom);
  if (right && band.top < endY) {
    const share = reference(page.right, page.bottom, column, band.top, mode);
    if (share > 0 && share < 255) {
      for (let y = band.top; y < endY; y++) {
        stretch((y - band.top) * stride + column - band.left, share);
      }
    }
  }
  const endX = Math.min(column, band.right);
  if (bottom && band.left < endX) {
    const share = reference(page.right, page.bottom, band.left, row, mode, thinSample);
    if (share > 0 && share < 255) {
      const start = (row - band.top) * stride;
      for (let index = start; index < start + endX - band.left; index++) {
        stretch(index, share);
      }
    }
  }
  if (right && bottom) {
    const share = reference(page.right, page.bottom, column, row, mode, thinSample);
    if (share > 0 && share < 255) {
      stretch((row - band.top) * stride + column - band.left, share);
    }
  }
};

/**
 * The soft masks of one renderPage call, each by the `SoftMask` object the content interpreter makes at the gs that sets it, which every state holding the mask holds, and by the sequence of its `begin-soft-mask` event.
 * A mask is held from its begin event until its `drop-soft-mask` event or `release`: its byte buffer and its record, reserved on the render memory when it is held, are released then, so that the masks kept are bounded by the memory, and by the graphics states that can still hold them, which the content interpreter's drops follow. A mask that failed reserves nothing but holds its record, with its state and reason, about 185 bytes of heap on Node, until it is dropped or the call ends: only a graphics state can hold it, so no more than 4,225 are held at once, one for each of the 65 graphics states of each of the 65 content streams that can be interpreted at once, the page's included, about 0.75 MiB.
 */
export class SoftMasks {
  private readonly memory: RenderMemory;
  private readonly byMask = new Map<SoftMask, Kept>();
  private readonly byBegin = new Map<number, Kept>();

  constructor(memory: RenderMemory) {
    this.memory = memory;
  }

  /** The masks held. */
  get size(): number {
    return this.byBegin.size;
  }

  /** How the paints under `mask` are drawn, or undefined for a mask that was never begun, such as one whose group is not a stream, or one begun inside content that is discarded. */
  stateOf(mask: SoftMask): MaskState | undefined {
    return this.byMask.get(mask)?.state;
  }

  /** Reserves `bytes` for the mask begun at `begin` and holds them, building, until it is dropped; throws what the memory throws when they do not fit, holding nothing. */
  hold(begin: number, mask: SoftMask, bytes: number): void {
    this.memory.reserve(bytes);
    this.add(begin, { mask, state: { kind: 'building' }, reserved: bytes });
  }

  /** Marks the mask begun at `begin` built, with its values. */
  keep(begin: number, coverage: CoverageMask): void {
    const kept = this.byBegin.get(begin);
    if (kept !== undefined) {
      kept.state = { kind: 'built', coverage };
    }
  }

  /** Marks `mask`, begun at `begin`, failed, releasing what it holds and keeping its record unreserved. */
  fail(begin: number, mask: SoftMask, reason: string | undefined): void {
    this.drop(begin);
    this.add(begin, { mask, state: { kind: 'failed', reason }, reserved: 0 });
  }

  /** Releases and forgets the mask begun at `begin`; a sequence that begins no mask held does nothing. */
  drop(begin: number): void {
    const kept = this.byBegin.get(begin);
    if (kept === undefined) {
      return;
    }
    this.byBegin.delete(begin);
    if (this.byMask.get(kept.mask) === kept) {
      this.byMask.delete(kept.mask);
    }
    this.memory.release(kept.reserved);
  }

  /** Releases and forgets every mask, so that nothing stays reserved once a call ends or throws. */
  release(): void {
    for (const begin of this.byBegin.keys()) {
      this.drop(begin);
    }
  }

  private add(begin: number, kept: Kept): void {
    this.byBegin.set(begin, kept);
    this.byMask.set(kept.mask, kept);
  }
}
