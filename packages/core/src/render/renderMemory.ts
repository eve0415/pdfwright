import type { HeldAccount } from '../operation/heldBytes.ts';

import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { HeldBytes } from '../operation/heldBytes.ts';

interface RenderLimits {
  /** Maximum area of a pixel buffer, by default 2,097,152 pixels. */
  readonly maxPixels?: number | undefined;
  /** Maximum live scratch and clip buffer bytes, by default 32 MiB. */
  readonly maxRenderBytes?: number | undefined;
}

/** A buffer kept across paints only while nothing else needs its bytes: `drop` tells its owner that it is no longer counted, and must let go of it. */
export interface KeptBuffer {
  readonly bytes: number;
  drop(): void;
}

const checkBytes = (bytes: number): void => {
  if (!Number.isSafeInteger(bytes) || bytes < 0) {
    throw new RangeError('A render byte count must be a nonnegative safe integer.');
  }
};

/** The refusal of render buffers that would pass `maxRenderBytes`, or whose bytes no safe integer holds, which pass any reservation. */
export const pastRenderBytes = (): ResourceLimitError => new ResourceLimitError('max-render-bytes', 'The live render buffers exceed the render byte limit.');

/**
 * Tracks peak buffer bytes independently of the area limit on pixel buffers.
 * `maxRenderBytes` is a sub-limit of the call's HeldBytes ledger: each reservation counts against both, and one that does not fit is refused by the one with less room left, the ledger's room counted once its elastic holders have dropped what they keep, with its own reason, `max-render-bytes` for this one, which also refuses where the two have the same room. The ledger counts these reservations as one paint's own, so that its refusal skips the paint as this one's does. Without a ledger given it reserves through one with no bound, so that `maxRenderBytes` decides alone.
 * A buffer a later paint can use again is counted through `keep` and is dropped, the one kept first before the others, as soon as a reservation does not fit beside it, so that keeping it refuses nothing.
 */
export class RenderMemory {
  private readonly maxPixels: number;
  private readonly maxRenderBytes: number;
  private readonly held: HeldBytes;
  private used = 0;
  private peak = 0;
  // The buffers kept, in the order they were kept, their bytes together, and their count in the ledger, made at the first of them.
  private readonly kept = new Set<KeptBuffer>();
  private keptBytes = 0;
  private keptCount: HeldAccount | undefined;

  constructor({ maxPixels = 2_097_152, maxRenderBytes = 33_554_432 }: RenderLimits = {}, held: HeldBytes = new HeldBytes()) {
    if (!Number.isSafeInteger(maxPixels) || maxPixels < 0 || !Number.isSafeInteger(maxRenderBytes) || maxRenderBytes < 0) {
      throw new RangeError('Invalid render limits.');
    }
    this.maxPixels = maxPixels;
    this.maxRenderBytes = maxRenderBytes;
    this.held = held;
  }

  /** Bytes reserved and not yet released, by callbacks and by reservations alike. Read by tests alone. */
  get usedBytes(): number {
    return this.used;
  }

  /** The most bytes reserved at once so far. Read by tests alone. */
  get peakBytes(): number {
    return this.peak;
  }

  checkPixels(pixels: number): void {
    if (pixels > this.maxPixels) {
      throw new ResourceLimitError('max-render-pixels', 'The pixel buffer exceeds the render pixel limit.');
    }
  }

  /** Throws what `reserve` throws when `bytes` more would not fit beside what is reserved once every kept buffer is dropped, and counts nothing, so that a buffer can be granted only while the scratch work inside it still fits; drops the kept buffers the bytes do not fit beside. */
  ensure(bytes: number): void {
    checkBytes(bytes);
    const room = this.maxRenderBytes - this.used + this.keptBytes;
    if (bytes > room && room <= this.held.roomAfterDropping) {
      throw pastRenderBytes();
    }
    this.held.ensure(bytes, 'The render buffers', 'paint');
    this.dropKept(bytes - (this.maxRenderBytes - this.used));
  }

  /** Whether `bytes` more fit beside what is reserved and kept without anything being dropped, here or by another holder of the ledger. */
  fits(bytes: number): boolean {
    return bytes <= this.maxRenderBytes - this.used && bytes <= this.held.room;
  }

  /** Counts a buffer to keep until `forget` or until a reservation needs its bytes, when it is dropped; returns false, counting nothing, for one that does not fit (`fits`). */
  keep(buffer: KeptBuffer): boolean {
    checkBytes(buffer.bytes);
    if (!this.fits(buffer.bytes)) {
      return false;
    }
    this.keptCount ??= this.held.elastic(
      'The kept render buffers',
      bytes => {
        this.dropKept(bytes);
      },
      'call',
    );
    this.keptCount.reserve(buffer.bytes);
    this.kept.add(buffer);
    this.keptBytes += buffer.bytes;
    this.used += buffer.bytes;
    this.peak = Math.max(this.peak, this.used);
    return true;
  }

  /** Stops counting a buffer `keep` counted, if it is still kept. */
  forget(buffer: KeptBuffer): void {
    if (this.kept.delete(buffer)) {
      this.keptCount?.release(buffer.bytes);
      this.keptBytes -= buffer.bytes;
      this.used -= buffer.bytes;
    }
  }

  // Drops kept buffers, the one kept first before the others, until they gave back at least `bytes` or none is left.
  private dropKept(bytes: number): void {
    let left = bytes;
    for (const buffer of this.kept) {
      if (left <= 0) {
        return;
      }
      this.forget(buffer);
      buffer.drop();
      left -= buffer.bytes;
    }
  }

  /** Counts bytes until a matching release, refusing them before counting anything when they do not fit. */
  reserve(bytes: number): void {
    this.ensure(bytes);
    this.held.reserve(bytes, 'The render buffers', 'paint');
    this.used += bytes;
    this.peak = Math.max(this.peak, this.used);
  }

  /** Gives back bytes an earlier reservation counted. */
  release(bytes: number): void {
    checkBytes(bytes);
    if (bytes > this.used - this.keptBytes) {
      throw new RangeError('A render release exceeds the reserved bytes.');
    }
    this.held.release(bytes);
    this.used -= bytes;
  }

  /** Reserves bytes before allocating and releases them when synchronous use of the buffer ends. */
  withBytes<T>(bytes: number, use: () => T): T {
    this.reserve(bytes);
    try {
      return use();
    } finally {
      this.release(bytes);
    }
  }
}
