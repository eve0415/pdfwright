import type { DevicePath, FlatPath } from './path.ts';

import { expect, it } from 'vitest';

import { clipCoverage } from './clip.ts';
import { compositeBand } from './composite.ts';
import { flattenPath } from './flatten.ts';
import { RenderMemory } from './renderMemory.ts';
import { scanCoverage } from './scan.ts';
import { strokePath } from './stroke.ts';

const band = { left: 0, top: 0, right: 8, bottom: 7 };
const path: DevicePath = {
  fillRule: 'nonzero',
  subpaths: [
    {
      start: { x: 1.25, y: 1 },
      segments: [
        { kind: 'cubic', first: { x: 1.25, y: 6.5 }, second: { x: 6.5, y: 6.25 }, end: { x: 6, y: 2.25 } },
        { kind: 'line', end: { x: 5.25, y: 1.5 } },
      ],
      closed: true,
    },
  ],
};
const digest = async (rgba: Uint8ClampedArray<ArrayBuffer>): Promise<string> =>
  [...new Uint8Array(await crypto.subtle.digest('SHA-256', rgba))].map(byte => byte.toString(16).padStart(2, '0')).join('');

it('pins the RGBA bytes of a filled cubic, a clipped dashed stroke and a round dot', async () => {
  const memory = new RenderMemory();
  const coverage = new Uint8Array(56);
  const rgba = new Uint8ClampedArray(224);
  const page = { rgba, box: band };
  scanCoverage(flattenPath(path), band, coverage, memory, 'accumulate');
  compositeBand(page, band, coverage, [47, 111, 211, 255]);
  const filled = await digest(rgba);

  const line: FlatPath = {
    fillRule: 'nonzero',
    subpaths: [{ start: { x: 0.5, y: 4 }, points: [{ x: 7.5, y: 4 }], closed: false }],
  };
  const triangle: FlatPath = {
    fillRule: 'nonzero',
    subpaths: [
      {
        start: { x: 0, y: 0 },
        points: [
          { x: 8, y: 0 },
          { x: 0, y: 8 },
        ],
        closed: true,
      },
    ],
  };
  const rect = { ...band, left: 1 };
  const mask = { bounds: rect, coverage: new Uint8Array(49) };
  scanCoverage(triangle, mask.bounds, mask.coverage, memory, 'accumulate');
  const stroke = strokePath(line, { width: 2, dash: [1.5, 2.5], phase: 0.5 });
  const stroked = new Uint8Array(56);
  scanCoverage(stroke, band, stroked, memory, stroke.coverageMode);
  clipCoverage({ rect, mask }, band, stroked, 'clipped');
  compositeBand(page, band, stroked, [239, 103, 29, 187]);
  const clippedStroke = await digest(rgba);

  const centre = { x: 1, y: 1 };
  const dot: FlatPath = { fillRule: 'nonzero', subpaths: [{ start: centre, points: [], closed: true }] };
  const round = strokePath(dot, { width: 2, cap: 'round' });
  const dotted = new Uint8Array(56);
  scanCoverage(round, band, dotted, memory, round.coverageMode);
  rgba.fill(0);
  compositeBand(page, band, dotted, [47, 111, 211, 255]);
  expect([filled, clippedStroke, await digest(rgba)]).toStrictEqual([
    '2ae133dd062a93c047b4dd06e7de89fe33b295e215e2f6ad873ffe618436a072',
    '50aa7658d1aceff691c14bd873b3bb41d24c09258f61c77161b438af4436160a',
    '9cb7b1363c942dc08e111682230db369fa3ae2a26571a2092abdcd849e465922',
  ]);
});
