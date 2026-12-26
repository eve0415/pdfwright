import type { PdfDifference } from './pdfDifference.ts';

import { ResourceLimitError } from '../error/resourceLimitError.ts';

/** Where a comparison puts the differences it finds. */
export interface Differences {
  push: (difference: PdfDifference) => void;
}

/** The differences of one comparison, at most `limit` of them: pages that share objects report a difference within them once for each page, so their number can grow with the square of the file size (CWE-770). */
export class DifferenceList implements Differences {
  readonly items: Array<PdfDifference> = [];
  private readonly limit: number;

  constructor(limit: number) {
    this.limit = limit;
  }

  push(difference: PdfDifference): void {
    if (this.items.length >= this.limit) {
      throw new ResourceLimitError('max-differences', `the documents differ in more than maxDifferences (${String(this.limit)}) places`);
    }
    this.items.push(difference);
  }
}
