import { ResourceLimitError } from '@pdfwright/core';

// The bytes charged between two runs of the stop check, as core runs it.
const STOP_POLL_BYTES = 65_536;

/** What reading the native data may do. */
export interface NativeWorkLimits {
  readonly maxProcessedBytes: number;
  readonly maxHeldBytes: number;
  /** Throws to stop the read; undefined when the caller gave nothing to ask. */
  readonly stop: (() => void) | undefined;
}

/** The most bytes a decoder may return, the read's option that sets that limit, and the refusal of a longer result. */
export interface OutputLimit {
  readonly bytes: number;
  readonly option: 'maxHeldBytes' | 'maxNativeBytes' | 'maxProcessedBytes';
  readonly refusal: () => ResourceLimitError;
}

/** Counts what decompressing and parsing the native data processes and holds, against limits of its own beside those of each call on the loaded document (CWE-400, CWE-770). */
export class NativeWork {
  private readonly limits: NativeWorkLimits;
  private processed = 0;
  private held = 0;
  private nextStop: number;

  constructor(limits: NativeWorkLimits) {
    this.limits = limits;
    this.nextStop = limits.stop === undefined ? Number.POSITIVE_INFINITY : STOP_POLL_BYTES;
  }

  /** Counts `bytes` of work, asking whether to stop each time the total passes another 65,536. */
  charge(bytes: number): void {
    this.processed += bytes;
    if (this.processed > this.limits.maxProcessedBytes) {
      throw this.processedError();
    }
    if (this.processed >= this.nextStop) {
      this.nextStop = this.processed - (this.processed % STOP_POLL_BYTES) + STOP_POLL_BYTES;
      this.limits.stop?.();
    }
  }

  /** Refuses `bytes` that would not fit beside what is held, without counting them, for memory the read gives back at once. */
  checkRoom(bytes: number): void {
    if (this.held + bytes > this.limits.maxHeldBytes) {
      throw this.heldError();
    }
  }

  /** The most bytes that can still be both processed and held, with the option that sets it and the refusal of more. */
  room(): OutputLimit {
    const processed = this.limits.maxProcessedBytes - this.processed;
    const held = this.limits.maxHeldBytes - this.held;
    return held <= processed
      ? { bytes: held, option: 'maxHeldBytes', refusal: () => this.heldError() }
      : { bytes: processed, option: 'maxProcessedBytes', refusal: () => this.processedError() };
  }

  private processedError(): ResourceLimitError {
    return new ResourceLimitError(
      'max-processed-bytes',
      `reading the native data processes more than maxProcessedBytes (${String(this.limits.maxProcessedBytes)} bytes)`,
    );
  }

  private heldError(): ResourceLimitError {
    return new ResourceLimitError('max-held-bytes', `reading the native data holds more than maxHeldBytes (${String(this.limits.maxHeldBytes)} bytes)`);
  }

  /** Counts `bytes` about to be allocated and kept. */
  hold(bytes: number): void {
    this.checkRoom(bytes);
    this.held += bytes;
  }

  /** Gives back `bytes` counted by `hold`. */
  release(bytes: number): void {
    this.held -= bytes;
  }
}

/** Work without limits, for native data the caller already holds. */
export const unboundedWork = (): NativeWork =>
  new NativeWork({ maxProcessedBytes: Number.POSITIVE_INFINITY, maxHeldBytes: Number.POSITIVE_INFINITY, stop: undefined });
