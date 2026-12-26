import type { PdfDifference } from './pdfDifference.ts';

import { ResourceLimitError } from '../error/resourceLimitError.ts';

/** Where a comparison puts the differences it finds. */
export interface Differences {
  push: (difference: PdfDifference) => void;
}

/** The differences of one comparison, at most `limit` of them: pages that share objects report a difference within them once for each page, so their number can grow with the square of the file size (CWE-770). */
export class DifferenceList implements Differences {
  readonly items: Array<PdfDifference> = [];
  private held: Array<PdfDifference> = [];
  private readonly limit: number;

  constructor(limit: number) {
    this.limit = limit;
  }

  private count(): void {
    if (this.items.length + this.held.length >= this.limit) {
      throw new ResourceLimitError('max-differences', `the documents differ in more than maxDifferences (${String(this.limit)}) places`);
    }
  }

  push(difference: PdfDifference): void {
    this.count();
    this.items.push(difference);
  }

  /** Counts a difference now that takes its place among the items at the next `release`. */
  hold(difference: PdfDifference): void {
    this.count();
    this.held.push(difference);
  }

  /** Puts the held differences after the items. */
  release(): void {
    for (const difference of this.held) {
      this.items.push(difference);
    }
    this.held = [];
  }
}
