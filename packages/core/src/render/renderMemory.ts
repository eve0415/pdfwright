import { ResourceLimitError } from '../error/resourceLimitError.ts';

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

/** Tracks peak buffer bytes independently of the area limit on pixel buffers. */
export class RenderMemory {
  private readonly maxPixels: number;
  private readonly maxRenderBytes: number;
  private used = 0;
  private peak = 0;

  constructor({ maxPixels = 2_097_152, maxRenderBytes = 33_554_432 }: RenderLimits = {}) {
    if (!Number.isSafeInteger(maxPixels) || maxPixels < 0 || !Number.isSafeInteger(maxRenderBytes) || maxRenderBytes < 0) {
      throw new RangeError('Invalid render limits.');
    }
    this.maxPixels = maxPixels;
    this.maxRenderBytes = maxRenderBytes;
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
    if (bytes > this.maxRenderBytes - this.used) {
      throw new ResourceLimitError('max-render-bytes', 'The live render buffers exceed the render byte limit.');
    }
  }

  /** Counts bytes until a matching release, refusing them before counting anything when they do not fit. */
  reserve(bytes: number): void {
    this.ensure(bytes);
    this.used += bytes;
    this.peak = Math.max(this.peak, this.used);
  }

  /** Gives back bytes an earlier reservation counted. */
  release(bytes: number): void {
    checkBytes(bytes);
    if (bytes > this.used) {
      throw new RangeError('A render release exceeds the reserved bytes.');
    }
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
