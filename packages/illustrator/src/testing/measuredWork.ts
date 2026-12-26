import { NativeWork } from '../read/nativeWork.ts';
import { readNative } from '../read/readNative.ts';

import { date } from './nativeFixtures.ts';

const HELD_ROOM = 1_000_000_000;

// Tells the most bytes held at once and what is held now, which the limits only bound.
class MeasuredWork extends NativeWork {
  peak = 0;

  constructor() {
    super({ maxProcessedBytes: Number.POSITIVE_INFINITY, maxHeldBytes: HELD_ROOM, stop: undefined });
  }

  get heldNow(): number {
    return HELD_ROOM - this.room().bytes;
  }

  override hold(bytes: number): void {
    super.hold(bytes);
    this.peak = Math.max(this.peak, this.heldNow);
  }
}

export const heldBy = (bytes: Uint8Array): { readonly peak: number; readonly end: number } => {
  const work = new MeasuredWork();
  readNative(bytes, date, 'skip', work);
  return { peak: work.peak, end: work.heldNow };
};
