import type { SoftMask } from '../../content/interpreter.ts';
import type { CoverageMask, Raster } from '../composite.ts';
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

// The byte v of a mask's pixel that the page box covers by c of 255, c above 0, taken as the group's content over the part on the page alone: that part holds the content, clipped to the page box as every paint is, and the rest the backdrop byte b, so v is the content's byte weighted by c and b weighted by 255 - c, and the content's is ⌊(255 v - (255 - c) b + ⌊c / 2⌋) / c⌋, clamped to a byte.
const onPage = (value: number, coverage: number, backdrop: number): number =>
  Math.min(255, Math.max(0, Math.floor((255 * value - (255 - coverage) * backdrop + Math.floor(coverage / 2)) / coverage)));

/**
 * Reduces a soft mask's group, drawn into `raster`, to one byte a pixel of its box in `bytes` (ISO 32000-1:2008, 11.6.5.2): the alpha for S Alpha, the luminosity for S Luminosity, ⌊(30 R + 59 G + 11 B + 50) / 100⌋ of its sRGB bytes (11.5.3, the weights of its NOTE 3), each then mapped through the transfer table `table`.
 * A pixel of the page's last column or row that the page box `page` covers in part, by c of 255, as a fill of the page box covers it, is reduced before `table` to the byte of the content over the part on the page alone, with `backdrop`, the luminosity of the backdrop colour for S Luminosity and 0 for S Alpha, taken out of the part off it, so that the part covers the pixel once, at each paint the mask applies to (11.6.4.3), and not in the mask as well. A pixel the page box covers by 0 is left as it is.
 */
export const reduceMask = ({ rgba, box }: Raster, bytes: Uint8Array, table: Uint8Array, luminosity: boolean, backdrop: number, page: Bounds): void => {
  let index = 0;
  for (let y = box.top; y < box.bottom; y++) {
    const edgeRow = y + 1 > page.bottom;
    for (let x = box.left; x < box.right; x++, index++) {
      const at = 4 * index;
      const value = luminosity ? luminosityByte(rgba[at] ?? 0, rgba[at + 1] ?? 0, rgba[at + 2] ?? 0) : (rgba[at + 3] ?? 0);
      const coverage = edgeRow || x + 1 > page.right ? rectangleCoverage(page.right, page.bottom, x, y) : 255;
      bytes[index] = table[coverage === 255 || coverage === 0 ? value : onPage(value, coverage, backdrop)] ?? 0;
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
