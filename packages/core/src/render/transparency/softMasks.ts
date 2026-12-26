import type { SoftMask } from '../../content/interpreter.ts';
import type { CoverageMask } from '../composite.ts';
import type { RenderWarningReason } from '../page/renderWarnings.ts';
import type { Bounds } from '../path.ts';
import type { RenderMemory } from '../renderMemory.ts';

/** The processed bytes charged for each soft mask kept: its entry in the registry, found again at each paint under it, and its release when it is dropped. */
export const KEPT_MASK_CHARGE_BYTES = 256;

/** The bytes a soft mask kept is reserved at beside its byte a pixel: its registry entry and state, its coverage, its box, the wrapper of its byte array without the bytes, and its entries in the registry's two maps and in the content interpreter's map by mask. Measured at 450 to 550 bytes of heap on Node, and 790 to 940 in a render that holds 3,969 masks at once, which also holds each mask's own object. */
export const KEPT_MASK_RECORD_BYTES = 1024;

/** How the paints under a soft mask are drawn: through the mask once it is built, or unmasked because it failed, with the reason of the error or limit behind it where there is one. */
export type MaskState =
  | { readonly kind: 'building' }
  | { readonly kind: 'built'; readonly coverage: CoverageMask }
  | { readonly kind: 'failed'; readonly reason: RenderWarningReason | undefined };

interface Kept {
  readonly mask: SoftMask;
  state: MaskState;
  readonly reserved: number;
}

const isIdentityTable = (table: Uint8Array): boolean => {
  if (table.length < 256) {
    return false;
  }
  for (let i = 0; i < 256; i++) {
    if (table[i] !== i) {
      return false;
    }
  }
  return true;
};

// Exact integer form of ⌊(30 R + 59 G + 11 B + 50) / 100⌋ for all byte-valued RGB channels.
const fastLuminosity = (red: number, green: number, blue: number): number => ((30 * red + 59 * green + 11 * blue + 50) * 5243) >> 19;

const reduceSpan = (
  rgba: Uint8ClampedArray,
  rgbaStart: number,
  bytes: Uint8Array,
  byteStart: number,
  count: number,
  table: Uint8Array,
  luminosity: boolean,
  identity: boolean,
): void => {
  let at = rgbaStart;
  const end = byteStart + count;
  if (!luminosity) {
    if (identity) {
      for (let index = byteStart; index < end; index++, at += 4) {
        bytes[index] = rgba[at + 3] ?? 0;
      }
    } else {
      for (let index = byteStart; index < end; index++, at += 4) {
        bytes[index] = table[rgba[at + 3] ?? 0] ?? 0;
      }
    }
    return;
  }
  if (identity) {
    for (let index = byteStart; index < end; index++, at += 4) {
      bytes[index] = fastLuminosity(rgba[at] ?? 0, rgba[at + 1] ?? 0, rgba[at + 2] ?? 0);
    }
  } else {
    for (let index = byteStart; index < end; index++, at += 4) {
      bytes[index] = table[fastLuminosity(rgba[at] ?? 0, rgba[at + 1] ?? 0, rgba[at + 2] ?? 0)] ?? 0;
    }
  }
};

/**
 * Reduces a soft mask's group, drawn into `rgba` over a box of `bytes.length` pixels, to one byte a pixel in `bytes` (ISO 32000-1:2008, 11.6.5.2): the alpha for S Alpha, the luminosity for S Luminosity, ⌊(30 R + 59 G + 11 B + 50) / 100⌋ of its sRGB bytes (11.5.3, the weights of its NOTE 3), each then mapped through the transfer table `table`.
 */
export const reduceMask = (rgba: Uint8ClampedArray, bytes: Uint8Array, table: Uint8Array, luminosity: boolean): void => {
  reduceSpan(rgba, 0, bytes, 0, bytes.length, table, luminosity, isIdentityTable(table));
};

/** Reduces only the `area` sub-rectangle of `box` from `rgba` into `bytes`, leaving pixels outside `area` at their existing values. */
export const reduceMaskArea = (rgba: Uint8ClampedArray, box: Bounds, bytes: Uint8Array, area: Bounds, table: Uint8Array, luminosity: boolean): void => {
  if (area.left === box.left && area.right === box.right && area.top === box.top && area.bottom === box.bottom) {
    reduceMask(rgba, bytes, table, luminosity);
    return;
  }
  const identity = isIdentityTable(table);
  const boxWidth = box.right - box.left;
  const spanWidth = area.right - area.left;
  const colOffset = area.left - box.left;
  for (let y = area.top; y < area.bottom; y++) {
    const rowStart = (y - box.top) * boxWidth + colOffset;
    reduceSpan(rgba, rowStart * 4, bytes, rowStart, spanWidth, table, luminosity, identity);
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

  /** The masks held. Read by tests alone. */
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
  fail(begin: number, mask: SoftMask, reason: RenderWarningReason | undefined): void {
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
