import type { RenderedPage } from '../renderPage.ts';

import { describe, expect, it } from 'vitest';

import { loadDocument } from '../../document/loadDocument.ts';
import { InvalidArgumentError } from '../../error/invalidArgumentError.ts';
import { buildPdf, streamBody } from '../../testing/pdfBuilder.ts';
import { renderPage } from '../renderPage.ts';

import { renderFromFile } from './randomAccessExample.ts';

// A 20 by 10 point page, blue on the left half and red on the right, whose content runs past the first MiB of the file.
const { bytes } = buildPdf([
  {
    xref: 'classic',
    trailer: '/Root 1 0 R',
    objects: [
      { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
      { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
      { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 20 10]/Contents 4 0 R>>' },
      { number: 4, body: streamBody('', `0 0 1 rg 0 0 10 10 re f\n%${'p'.repeat(1_100_000)}\n1 0 0 rg 10 0 10 10 re f`) },
    ],
  },
]);

// A render through reads that each return one byte fewer than they were asked for.
const short = (): RenderedPage => renderFromFile(bytes.length, target => target.length - 1, 0);

describe('readme random-access example', () => {
  it('renders a page through positional reads as from the bytes in memory, reading no range longer than a page', () => {
    const lengths: Array<number> = [];
    const page = renderFromFile(
      bytes.length,
      (target, offset) => {
        lengths.push(target.length);
        target.set(bytes.subarray(offset, offset + target.length));
        return target.length;
      },
      0,
    );
    const expected = renderPage(loadDocument(bytes), 0, { size: { kind: 'resolution', pixelsPerInch: 72 } });
    expect([page.width, page.height, [...page.rgba.subarray(0, 4)], [...page.rgba.subarray(76, 80)]]).toStrictEqual([
      20,
      10,
      [0, 0, 255, 255],
      [255, 0, 0, 255],
    ]);
    expect([[...page.rgba], page.warnings]).toStrictEqual([[...expected.rgba], expected.warnings]);
    expect(Math.max(...lengths)).toBe(1_048_576);
  });

  it('refuses a read that returns fewer bytes than it was asked for', () => {
    expect(short).toThrow(InvalidArgumentError);
    expect(short).toThrow(expect.objectContaining({ reason: 'source-read-result' }));
  });
});
