import type { LoadedDocument } from '../../document/loadDocument.ts';

import { expect, it } from 'vitest';

import { createBudget } from '../../document/budget.ts';
import { loadDocument } from '../../document/loadDocument.ts';
import { ResourceLimitError } from '../../error/resourceLimitError.ts';
import { textPdfBytes } from '../../testing/textPdf.ts';
import { renderPage } from '../renderPage.ts';

const PPI_72 = { kind: 'resolution', pixelsPerInch: 72 } as const;

// A comb of ten vertical edges from y = 10 to 20, visited at x = 10 + each digit in turn and joined by horizontal edges, filled in the overlapping mode.
// All ten edges begin on the same sample, so the overlapping scan takes them in the order visited and insertion moves each pair the digits invert.
const combDocument = (digits: ReadonlyArray<number>): LoadedDocument => {
  const xs = digits.map(digit => 10 + digit);
  const points = xs.flatMap((x, i) => (i % 2 === 0 ? [`${String(x)} 10`, `${String(x)} 20`] : [`${String(x)} 20`, `${String(x)} 10`]));
  const content = `0 0 1 rg ${points.map((point, i) => `${point} ${i === 0 ? 'm' : 'l'}`).join(' ')} h f`;
  return loadDocument(textPdfBytes({ pages: [{ content, entries: '/CropBox[0 0 40 30]' }] }));
};

// 40 inversions: four moves for each of the ten crossings, which uses up insertion and sorts them in full.
const SORTED_IN_FULL = [4, 9, 8, 7, 6, 5, 3, 2, 1, 0];
// The same digits with 3 and 2 swapped, 39 inversions: insertion orders them with one move to spare.
const ORDERED_BY_INSERTION = [4, 9, 8, 7, 6, 5, 2, 3, 1, 0];

const processedBytes = (digits: ReadonlyArray<number>): number => {
  const document = combDocument(digits);
  const budget = createBudget([document]);
  budget.run(() => renderPage(document, 0, { size: PPI_72 }));
  return budget.processedBytes.spent;
};

// The width of the page that sorts, drawn on a fresh document under `maxProcessedBytes`.
const renderSorted = (maxProcessedBytes: number): number => renderPage(combDocument(SORTED_IN_FULL), 0, { size: PPI_72, maxProcessedBytes }).width;

it('charges a full sort of the active crossings 10 × (8 + 3) bytes, and nothing while insertion keeps them in order', () => {
  // The two pages have the same content length, edges, samples, band and coverage mode test steps, so only the sort tells their charges apart.
  expect(processedBytes(SORTED_IN_FULL) - processedBytes(ORDERED_BY_INSERTION)).toBe(110);
});

it('draws the page that sorts at the charge of the page that does not plus 110 bytes, and stops it one byte under', () => {
  const unsorted = processedBytes(ORDERED_BY_INSERTION);
  expect(renderSorted(unsorted + 110)).toBe(40);
  const under = (): number => renderSorted(unsorted + 109);
  expect(under).toThrow(ResourceLimitError);
  expect(under).toThrow(expect.objectContaining({ reason: 'max-processed-bytes' }));
});
