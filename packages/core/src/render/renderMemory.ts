import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { HeldBytes } from '../operation/heldBytes.ts';

interface RenderLimits {
  /** Maximum area of a pixel buffer, by default 2,097,152 pixels. */
  readonly maxPixels?: number | undefined;
  /** Maximum live scratch and clip buffer bytes, by default 32 MiB. */
  readonly maxRenderBytes?: number | undefined;
}

const checkBytes = (bytes: number): void => {
  if (!Number.isSafeInteger(bytes) || bytes < 0) {
    throw new RangeError('A render byte count must be a nonnegative safe integer.');
  }
};

/**
 * Tracks peak buffer bytes independently of the area limit on pixel buffers.
 * `maxRenderBytes` is a sub-limit of the call's HeldBytes ledger: each reservation counts against both, and one that does not fit is refused by the one with less room left, the ledger's room counted once its elastic holders have dropped what they keep, with its own reason, `max-render-bytes` for this one, which also refuses where the two have the same room. The ledger counts these reservations as one paint's own, so that its refusal skips the paint as this one's does. Without a ledger given it reserves through one with no bound, so that `maxRenderBytes` decides alone.
 */
export class RenderMemory {
  private readonly maxPixels: number;
  private readonly maxRenderBytes: number;
  private readonly held: HeldBytes;
  private used = 0;
  private peak = 0;

  constructor({ maxPixels = 2_097_152, maxRenderBytes = 33_554_432 }: RenderLimits = {}, held: HeldBytes = new HeldBytes()) {
    if (!Number.isSafeInteger(maxPixels) || maxPixels < 0 || !Number.isSafeInteger(maxRenderBytes) || maxRenderBytes < 0) {
      throw new RangeError('Invalid render limits.');
    }
    this.maxPixels = maxPixels;
    this.maxRenderBytes = maxRenderBytes;
    this.held = held;
  }

  /** Bytes reserved and not yet released, by callbacks and by reservations alike. */
  get usedBytes(): number {
    return this.used;
  }

  /** The most bytes reserved at once so far. */
  get peakBytes(): number {
    return this.peak;
  }

  checkPixels(pixels: number): void {
    if (pixels > this.maxPixels) {
      throw new ResourceLimitError('max-render-pixels', 'The pixel buffer exceeds the render pixel limit.');
    }
  }

  /** Throws what `reserve` throws when `bytes` more would not fit beside what is reserved, and counts nothing, so that a buffer can be granted only while the scratch work inside it still fits. */
  ensure(bytes: number): void {
    checkBytes(bytes);
    const room = this.maxRenderBytes - this.used;
    if (bytes > room && room <= this.held.roomAfterDropping) {
      throw new ResourceLimitError('max-render-bytes', 'The live render buffers exceed the render byte limit.');
    }
    this.held.ensure(bytes, 'The render buffers', 'paint');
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
    if (bytes > this.used) {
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
