import type { SoftMask } from '../../content/interpreter.ts';
import type { CoverageMask } from '../composite.ts';
import type { Bounds } from '../path.ts';
import type { RenderMemory } from '../renderMemory.ts';

import { luminosityByte } from '../composite.ts';
import { rectangleCoverage } from '../scan.ts';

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

// Visits each pixel of `band` in the page's last column or row that the page box `page` covers in part, with that part c of 255 as a fill of the page box covers it, the corner once.
const visitPageEdge = (band: Bounds, page: Bounds, visit: (x: number, y: number, share: number) => void): void => {
  const visitIfPartial = (x: number, y: number): void => {
    const share = rectangleCoverage(page.right, page.bottom, x, y);
    if (share > 0 && share < 255) {
      visit(x, y, share);
    }
  };
  const column = Math.floor(page.right);
  const row = Math.floor(page.bottom);
  if (column < page.right && column >= band.left && column < band.right) {
    for (let y = band.top; y < band.bottom; y++) {
      visitIfPartial(column, y);
    }
  }
  if (row < page.bottom && row >= band.top && row < band.bottom) {
    for (let x = band.left; x < band.right; x++) {
      if (x !== column) {
        visitIfPartial(x, row);
      }
    }
  }
};

// ⌊(numerator + ⌊denominator / 2⌋) / denominator⌋, clamped to 255.
const shareByte = (numerator: number, denominator: number): number => Math.min(255, Math.floor((numerator + Math.floor(denominator / 2)) / denominator));

// The index of pixel (x, y) in the coverage of `band`, or -1 outside it.
const indexIn = (band: Bounds, x: number, y: number): number =>
  x < band.left || x >= band.right || y < band.top || y >= band.bottom ? -1 : (y - band.top) * (band.right - band.left) + x - band.left;

/**
 * Rescales in place the coverage, one byte a pixel of `band`, of a paint drawn into a soft mask's group, at each pixel of the page's last column or row that the page box `page` covers in part, by c of 255 as a fill of the page box covers it: to the share of that part the paint covers, ⌊(255 × coverage + ⌊c / 2⌋) / c⌋ clamped to 255. Every paint is clipped to the page box, so its coverage there counts the part on the page only, and the mask built from the group holds at that pixel the mask over that part, which each paint the mask applies to then takes at its own coverage of the pixel (ISO 32000-1:2008, 11.6.4.3, 11.6.5.2): the page's partial coverage counts once, at that paint, and two paints of the group overlapping there composite as over a whole pixel. A pixel the page box covers by 0 is left as it is.
 * Returns the bytes it replaced, as pairs of an index into `coverage` and the byte, for restoreCoverage to put back.
 */
export const stretchPageEdge = (band: Bounds, coverage: Uint8Array, page: Bounds): Array<number> => {
  const replaced: Array<number> = [];
  visitPageEdge(band, page, (x, y, share) => {
    const index = indexIn(band, x, y);
    const value = coverage[index] ?? 0;
    if (value > 0) {
      replaced.push(index, value);
      coverage[index] = shareByte(255 * value, share);
    }
  });
  return replaced;
};

/**
 * Rescales in place, as stretchPageEdge does, the coverages of a fill and a stroke composited as one knockout (ISO 32000-1:2008, 11.7.4.4), whose fill was cut by the stroke and the clip together: the stroke's coverage fs to its share fs′ of the part on the page, and the fill's ff to ⌊(255 ff (255 − fs) + ⌊d / 2⌋) / d⌋, d = c (255 − fs′), clamped to 255, so that the fill keeps beside the stroke its share of the part, ff (255 − fs) / c of 255, as it does over a whole pixel.
 * Returns the bytes it replaced in the fill's coverage and in the stroke's, for restoreCoverage to put back.
 */
export const stretchKnockoutEdge = (
  fill: { readonly band: Bounds; readonly coverage: Uint8Array },
  stroke: { readonly band: Bounds; readonly coverage: Uint8Array },
  page: Bounds,
): readonly [fill: Array<number>, stroke: Array<number>] => {
  const fillReplaced: Array<number> = [];
  const strokeReplaced: Array<number> = [];
  const union = {
    left: Math.min(fill.band.left, stroke.band.left),
    top: Math.min(fill.band.top, stroke.band.top),
    right: Math.max(fill.band.right, stroke.band.right),
    bottom: Math.max(fill.band.bottom, stroke.band.bottom),
  };
  visitPageEdge(union, page, (x, y, share) => {
    const at = indexIn(stroke.band, x, y);
    const fs = at < 0 ? 0 : (stroke.coverage[at] ?? 0);
    const stretched = shareByte(255 * fs, share);
    if (fs > 0) {
      strokeReplaced.push(at, fs);
      stroke.coverage[at] = stretched;
    }
    const index = indexIn(fill.band, x, y);
    const ff = index < 0 ? 0 : (fill.coverage[index] ?? 0);
    if (ff > 0) {
      fillReplaced.push(index, ff);
      fill.coverage[index] = stretched === 255 ? 255 : shareByte(255 * ff * (255 - fs), share * (255 - stretched));
    }
  });
  return [fillReplaced, strokeReplaced];
};

/** Puts back the bytes stretchPageEdge or stretchKnockoutEdge replaced in `coverage`. */
export const restoreCoverage = (coverage: Uint8Array, replaced: ReadonlyArray<number>): void => {
  for (let at = 0; at < replaced.length; at += 2) {
    coverage[replaced[at] ?? 0] = replaced[at + 1] ?? 0;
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
