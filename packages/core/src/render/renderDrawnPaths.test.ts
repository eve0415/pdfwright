import type { RenderedPage, RenderPageOptions } from './renderPage.ts';

import { describe, expect, it } from 'vitest';

import { loadDocument } from '../document/loadDocument.ts';
import { textPdfBytes } from '../testing/textPdf.ts';

import { MAX_PATH_SEGMENTS } from './path.ts';
import { renderPageInterpreted } from './renderPage.ts';

const SMALL: RenderPageOptions = { size: { kind: 'fit', width: 64, height: 64 } };

// The interpretation limits of the two renders compared: the same clip bound, and with or without a bound on the points a painted path keeps; built apart from the call, so that a limit the render's own type does not list yet reaches the interpretation through it.
const WITHOUT = { maxDrawnClipSegments: MAX_PATH_SEGMENTS };
const WITH = { maxDrawnClipSegments: MAX_PATH_SEGMENTS, maxDrawnPathSegments: MAX_PATH_SEGMENTS };

// A red square, then a blue path of a move, `lines` lines zigzagging across the page and a closing line, painted by `operator`, then a green square, on a freshly loaded document.
const rendered = (lines: number, operator: string, interpretation: typeof WITHOUT): RenderedPage => {
  const zigzag = Array.from({ length: lines }, (_, index) => `${String((index % 2) * 600)} ${String((index * 7) % 790)} l`).join(' ');
  const content = `1 0 0 rg 10 10 200 200 re f 0 0 1 rg 0 0 1 RG 5 w 0 0 m ${zigzag} h ${operator} 0 1 0 rg 300 300 200 200 re f`;
  return renderPageInterpreted(loadDocument(textPdfBytes({ pages: [{ content }] })), 0, SMALL, () => undefined, interpretation);
};

// How many pixels of the page are mostly red, green and blue.
const colours = ({ rgba }: RenderedPage): readonly [number, number, number] => {
  const counts: [number, number, number] = [0, 0, 0];
  for (let index = 0; index < rgba.length; index += 4) {
    const [red, green, blue] = [rgba[index] ?? 0, rgba[index + 1] ?? 0, rgba[index + 2] ?? 0];
    if (red > 128 && green < 128 && blue < 128) {
      counts[0]++;
    } else if (green > 128 && red < 128 && blue < 128) {
      counts[1]++;
    } else if (blue > 128 && red < 128 && green < 128) {
      counts[2]++;
    }
  }
  return counts;
};

describe('a painted path given to the renderer without its points', () => {
  // MAX_PATH_SEGMENTS lines and the closing line are one segment past the renderer's limit.
  for (const operator of ['f', 'S', 'B']) {
    it(`refuses a ${operator} of ${String(MAX_PATH_SEGMENTS + 1)} segments with render-path-segments as it refuses it with its points, drawing the same pixels`, () => {
      const without = rendered(MAX_PATH_SEGMENTS, operator, WITHOUT);
      const withBound = rendered(MAX_PATH_SEGMENTS, operator, WITH);
      expect(withBound).toStrictEqual(without);
      expect(without.warnings.map(({ kind, reason }) => [kind, reason])).toStrictEqual([['paint-not-drawn', 'render-path-segments']]);
      const [red, green, blue] = colours(without);
      expect([red > 0, green > 0, blue]).toStrictEqual([true, true, 0]);
    });
  }

  it('draws a fill of MAX_PATH_SEGMENTS segments with its points under the bound', () => {
    const without = rendered(MAX_PATH_SEGMENTS - 1, 'f', WITHOUT);
    expect(rendered(MAX_PATH_SEGMENTS - 1, 'f', WITH)).toStrictEqual(without);
    expect(without.warnings).toStrictEqual([]);
    expect(colours(without)[2]).toBeGreaterThan(0);
  });
});
