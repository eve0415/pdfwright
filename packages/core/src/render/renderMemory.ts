import { ResourceLimitError } from '../error/resourceLimitError.ts';

export const DEFAULT_MAX_RENDER_PIXELS = 2_097_152;

interface RenderLimits {
  /** Maximum area of a pixel buffer, by default 2,097,152 pixels. */
  readonly maxPixels?: number;
  /** Maximum live scratch and clip buffer bytes, by default 32 MiB. */
  readonly maxRenderBytes?: number;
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

  constructor({ maxPixels = DEFAULT_MAX_RENDER_PIXELS, maxRenderBytes = 33_554_432 }: RenderLimits = {}) {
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

  checkPixels(pixels: number): void {
    if (pixels > this.maxPixels) {
      throw new ResourceLimitError('max-render-pixels', 'The pixel buffer exceeds the render pixel limit.');
    }
  }

  /** Counts bytes until a matching release, refusing them before counting anything when they do not fit. */
  reserve(bytes: number): void {
    checkBytes(bytes);
    if (bytes > this.maxRenderBytes - this.used) {
      throw new ResourceLimitError('max-render-bytes', 'The live render buffers exceed the render byte limit.');
    }
    this.used += bytes;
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
