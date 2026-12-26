import type { DecodedStreams } from '../../document/objectStore.ts';
import type { HeldAccount, HeldBytes } from '../../operation/heldBytes.ts';
import type { DecodedObjectStream } from '../../xref/objectStream.ts';

/**
 * The object streams decoded again to read how the objects of a walk are written (`ObjectStore.spelling`), kept for the objects that share them.
 * Under a held-bytes ledger with a bound, each counts what the store counts a decoded stream as holding until `releaseHeld`: the streams read least recently are dropped to make room for another or for another holder, and decoded and charged again when an object in them is next read. One that does not fit alone is refused (CWE-770).
 */
export class SpellingStreams implements DecodedStreams {
  private readonly kept = new Map<number, { readonly stream: DecodedObjectStream; readonly cost: number }>();
  private readonly count: HeldAccount | undefined;

  constructor(holding: HeldBytes | undefined) {
    this.count = holding?.elastic(
      'The object streams read again',
      bytes => {
        this.drop(bytes);
      },
      'call',
    );
  }

  get(streamNumber: number): DecodedObjectStream | undefined {
    const kept = this.kept.get(streamNumber);
    if (kept === undefined) {
      return undefined;
    }
    this.kept.delete(streamNumber);
    this.kept.set(streamNumber, kept);
    return kept.stream;
  }

  set(streamNumber: number, stream: DecodedObjectStream, cost: number): void {
    if (this.count !== undefined) {
      while (this.kept.size > 0 && !this.count.fitsAfterDropping(cost)) {
        this.drop(1);
      }
      this.count.reserve(cost);
    }
    this.kept.set(streamNumber, { stream, cost });
  }

  // Drops the streams read least recently until `bytes` are given back or none is kept.
  private drop(bytes: number): void {
    let given = 0;
    for (const [streamNumber, { cost }] of this.kept) {
      if (given >= bytes) {
        return;
      }
      this.kept.delete(streamNumber);
      this.count?.release(cost);
      given += cost;
    }
  }

  releaseHeld(): void {
    this.drop(Number.POSITIVE_INFINITY);
  }
}
