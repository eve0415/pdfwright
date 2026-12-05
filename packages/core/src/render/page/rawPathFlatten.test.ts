import type { RawPath } from '../../content/rawPath.ts';
import type { GeometryWork } from '../path.ts';
import type { RenderedPage } from '../renderPage.ts';

import { describe, expect, it } from 'vitest';

import { PATH_CLOSE, PATH_CURVE, PATH_LINE, PATH_MOVE } from '../../content/rawPath.ts';
import { loadDocument } from '../../document/loadDocument.ts';
import { textPdfBytes } from '../../testing/textPdf.ts';
import { flattenPath } from '../flatten.ts';
import { geometryWork } from '../path.ts';
import { renderPage } from '../renderPage.ts';

import { flattenRawPath, mapRawPath } from './drawPath.ts';

// A line before any move, which no subpath holds; a closed subpath of a line and a cubic that bends far enough to be split; an open subpath of one point; and an open subpath of a line and a cubic.
const recorded: RawPath = {
  matrix: [1, 0, 0, 1, 0, 0],
  verbs: Uint8Array.of(PATH_LINE, PATH_MOVE, PATH_LINE, PATH_CURVE, PATH_CLOSE, PATH_MOVE, PATH_MOVE, PATH_LINE, PATH_CURVE),
  points: Float64Array.of(9, 9, 1, 1, 30, 2, 40, 40, 0, 50, 5, 9, 7, 7, 3, 3, 6, 3, 9, 8, 2, 8, 4, 1),
};

// A geometry work that takes its records into `taken`, so that the order and size of every reservation is seen.
const taking = (taken: Array<number>): GeometryWork =>
  geometryWork({
    reserve: bytes => {
      taken.push(bytes);
    },
    release: () => undefined,
  });

describe('a recorded path flattened from its arrays', () => {
  it('gives the flat path, the segment count and the records flattening the mapped subpaths gives', () => {
    // A matrix with every entry distinct, so that a mapping that swaps two of them is seen.
    const matrix = [2, 0.5, -0.25, 3, 7, 11] as const;
    const arraysTaken: Array<number> = [];
    const subpathsTaken: Array<number> = [];
    const arraysWork = taking(arraysTaken);
    const subpathsWork = taking(subpathsTaken);
    const fromArrays = flattenRawPath(recorded, matrix, 'even-odd', arraysWork);
    const fromSubpaths = flattenPath({ fillRule: 'even-odd', subpaths: mapRawPath(recorded, matrix) }, {}, subpathsWork);
    expect({ path: fromArrays, segments: arraysWork.segments, taken: arraysTaken }).toStrictEqual({
      path: fromSubpaths,
      segments: subpathsWork.segments,
      taken: subpathsTaken,
    });
    // The line before any move and the lone move make no subpath, and each cubic is split into more than one segment.
    expect(fromArrays.subpaths.map(({ closed, points }) => ({ closed, split: points.length > 2 }))).toStrictEqual([
      { closed: true, split: true },
      { closed: false, split: true },
    ]);
  });
});

// A zigzag of `lines` lines between y 0 and y 4 across a 4 by 4 page, with y down, each line a nonhorizontal edge, ending on y 0 so that its closing line is horizontal.
const zigzag = (lines: number): string =>
  `1 0 0 -1 0 4 cm 0 0 m ${Array.from({ length: lines }, (_, index) => `${String(((index + 1) * 4) / 1101)} ${index % 2 === 0 ? '4' : '0'} l`).join(' ')} f`;

const render = (content: string, maxRenderBytes: number, cropBox = '0 0 4 4'): RenderedPage =>
  renderPage(loadDocument(textPdfBytes({ pages: [{ content, entries: `/CropBox[${cropBox}]` }] })), 0, {
    size: { kind: 'resolution', pixelsPerInch: 72 },
    maxRenderBytes,
  });

// The one warning of a paint skipped by the render byte gauge.
const notDrawn = (): Array<{ readonly kind: string; readonly detail: unknown; readonly reason: string }> => {
  const detail: unknown = expect.stringMatching(/^paint 0 is not drawn: /);
  return [{ kind: 'paint-not-drawn', detail, reason: 'max-render-bytes' }];
};

describe('the records of a fill of more than 1,024 segments inside the guard box', () => {
  // 1,100 lines and a closing line are more than the 1,024 segments the coverage mode test reads, so the path is flattened from its arrays with no mapped subpaths: its flat subpath, 320 + 1,100 × 96 = 105,920 bytes.
  // Its coverage, 16 bytes, and the overlapping scan's 8 bytes for each of 4 columns, 1,036 to order crossings and 128 for each of the 1,100 edges, 140,800, are held beside it: 247,804 bytes.
  // Mapped subpaths, 1,101 points × 80 + 1,101 verbs × 72 = 167,352 bytes, held beside the flat path while it is flattened, would need 273,272.
  const PEAK = 105_920 + 16 + 32 + 1036 + 140_800;

  it('draws the fill at the bytes its flat path and scan hold, and skips it one byte under', () => {
    const content = zigzag(1100);
    const whole = render(content, PEAK);
    expect(whole.warnings).toStrictEqual([]);
    expect(whole.rgba).toStrictEqual(render(content, 1 << 30).rgba);
    expect(render(content, PEAK - 1).warnings).toStrictEqual(notDrawn());
  });
});

describe('the records of a fill beyond the guard box', () => {
  // The triangle (-30, 0), (40, 0), (5, 8) on a 10 by 8 page reaches past the guard box, x -1 to 11, on both sides.
  // While it is flattened it holds its mapped subpath, 3 points × 80 + 4 verbs × 72 = 528 bytes, the guard band's copy, 152 for the subpath and for each of the 5 lines it makes, 912, and its flattened subpath, 320 + 5 points × 96 = 800: 2,240 bytes.
  // The mapped subpath and the copy are then given back, and the flat path is cut to the page's rectangle, 320 + 7 points × 96 = 992, beside an 80-byte coverage buffer and the accumulate scan's 8 bytes a cell, 640: 800 + 992 + 720 = 2,512 bytes.
  const PEAK = 800 + 992 + 80 + 640;

  it('gives back its mapped subpath and the guard band copy once it is flattened, and is drawn at the bytes it holds while it is scanned', () => {
    const content = '-30 0 m 40 0 l 5 8 l h f';
    const whole = render(content, PEAK, '0 0 10 8');
    expect(whole.warnings).toStrictEqual([]);
    expect(whole.rgba).toStrictEqual(render(content, 1 << 30, '0 0 10 8').rgba);
    expect(render(content, PEAK - 1, '0 0 10 8').warnings).toStrictEqual(notDrawn());
  });
});
