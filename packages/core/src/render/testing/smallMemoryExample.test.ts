import { describe, expect, it } from 'vitest';

import { loadDocument } from '../../document/loadDocument.ts';
import { ResourceLimitError } from '../../error/resourceLimitError.ts';
import { textPdfBytes } from '../../testing/textPdf.ts';
import { renderPage } from '../renderPage.ts';

import { renderInLittleMemory } from './smallMemoryExample.ts';

const PAPER = [255, 255, 255, 255];
const BLUE = [0, 51, 255, 255];
const RED = [255, 0, 0, 255];

// One row of the page below: 512 blue pixels, then 512 of `right`.
const row = (right: ReadonlyArray<number>): Array<number> => [...Array.from({ length: 512 }, () => BLUE), ...Array.from({ length: 512 }, () => right)].flat();

// A page of `count` operations: `q` and `Q` in pairs, then `n` when the count is odd.
const operationsPage = (count: number): Uint8Array =>
  textPdfBytes({ pages: [{ entries: '/CropBox[0 0 2 1]', content: `${'q Q '.repeat(Math.floor(count / 2))}${count % 2 === 1 ? 'n' : ''}` }] });

describe('readme small-memory example', () => {
  it('draws a page as the default options do', () => {
    // A 2 by 1 point page fits 1,024 by 512 pixels at the default size: blue fills the left point, red the upper half of the right one.
    const input = textPdfBytes({ pages: [{ entries: '/CropBox[0 0 2 1]', content: '0 0.2 1 rg 0 0 1 1 re f 1 0 0 rg 1 0.5 1 0.5 re f' }] });
    const page = renderInLittleMemory(input, 0);
    const defaults = renderPage(loadDocument(input), 0);
    expect([page.width, page.height]).toStrictEqual([1024, 512]);
    const expected = [...Array.from({ length: 256 }, () => row(RED)), ...Array.from({ length: 256 }, () => row(PAPER))].flat();
    expect([...page.rgba]).toStrictEqual(expected);
    expect([...defaults.rgba]).toStrictEqual(expected);
    expect(page.warnings).toStrictEqual(defaults.warnings);
    expect(page.warnings).toStrictEqual([]);
  });

  it('ends a page past the 65,536 operations of the set, which the default options draw', () => {
    expect(renderInLittleMemory(operationsPage(65_536), 0).warnings).toStrictEqual([]);
    expect(() => renderInLittleMemory(operationsPage(65_537), 0)).toThrow(ResourceLimitError);
    expect(() => renderInLittleMemory(operationsPage(65_537), 0)).toThrow(expect.objectContaining({ reason: 'max-operations' }));
    expect(renderPage(loadDocument(operationsPage(65_537)), 0).warnings).toStrictEqual([]);
  });
});
