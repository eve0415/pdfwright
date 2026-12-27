import type { PdfDifference } from './pdfDifference.ts';

import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { chargeItems } from '../operation/itemWork.ts';

/** Where a comparison puts the differences it finds. */
export interface Differences {
  /** Adds a difference, or with `unlessRead` one that stands only as long as no page read that pair of contents. */
  push: (difference: PdfDifference, unlessRead?: string) => void;
}

/** The differences of one comparison, at most `limit` of them: pages that share objects report a difference within them once for each page, so their number can grow with the square of the file size (CWE-770). */
export class DifferenceList implements Differences {
  private items: Array<PdfDifference> = [];
  private held: Array<PdfDifference> = [];
  private readonly resting = new Map<PdfDifference, string>();
  private readonly limit: number;
  private readonly readPairs: ReadonlySet<string>;

  /** `readPairs` holds the pairs of contents that a page has read, and grows as the comparison goes on. */
  constructor(limit: number, readPairs: ReadonlySet<string>) {
    this.limit = limit;
    this.readPairs = readPairs;
  }

  // Whether to add a difference, which is counted now.
  private count(difference: PdfDifference, unlessRead: string | undefined): boolean {
    if (unlessRead !== undefined && this.readPairs.has(unlessRead)) {
      return false;
    }
    if (this.items.length + this.held.length >= this.limit) {
      this.settle();
    }
    if (this.items.length + this.held.length >= this.limit) {
      throw new ResourceLimitError('max-differences', `the documents differ in more than maxDifferences (${String(this.limit)}) places`);
    }
    if (unlessRead !== undefined) {
      this.resting.set(difference, unlessRead);
    }
    return true;
  }

  push(difference: PdfDifference, unlessRead?: string): void {
    if (this.count(difference, unlessRead)) {
      this.items.push(difference);
    }
  }

  /** Counts a difference now that takes its place among the items at the next `release`. */
  hold(difference: PdfDifference, unlessRead?: string): void {
    if (this.count(difference, unlessRead)) {
      this.held.push(difference);
    }
  }

  /** Puts the held differences after the items. */
  release(): void {
    for (const difference of this.held) {
      this.items.push(difference);
    }
    this.held = [];
  }

  // Leaves out the differences that rested on a pair no page had read, where one has read it since.
  private settle(): void {
    const read = Array.from(this.resting).flatMap(([difference, pair]) => (this.readPairs.has(pair) ? [difference] : []));
    if (read.length === 0) {
      return;
    }
    chargeItems(this.items.length + this.held.length);
    for (const difference of read) {
      this.resting.delete(difference);
    }
    const gone = new Set(read);
    const kept = (difference: PdfDifference): boolean => !gone.has(difference);
    this.items = this.items.filter(kept);
    this.held = this.held.filter(kept);
  }

  /** The differences, in order, once every page has been compared. */
  settled(): ReadonlyArray<PdfDifference> {
    this.settle();
    return this.items;
  }
}
