import type { RenderedPage } from '../renderPage.ts';

import { describe, expect, it } from 'vitest';

import { loadDocument } from '../../document/loadDocument.ts';
import { latin1Text, streamBody } from '../../testing/pdfBuilder.ts';
import { syntheticTrueType } from '../../testing/syntheticTrueType.ts';
import { textPdfBytes } from '../../testing/textPdf.ts';
import { renderPage } from '../renderPage.ts';

import { clipApproximatedDetail } from './clipChain.ts';

// C's contour runs between (0, 0) and (300, 0) in 12,000 quadratic arches whose off-curve point is (150, 600), each arch drawn back over the one before, so the glyph encloses no area; at 10 points an arch is 3 pixels wide and 3 high, and flattening it to a tenth of a pixel gives 6 segments, 72,000 in all.
const ARCHES = Array.from({ length: 12_000 }, (_, index): ReadonlyArray<readonly [number, number, boolean]> => [
  [index % 2 === 0 ? 0 : 300, 0, true],
  [150, 600, false],
]).flat();

// A is a box 300 by 200 units, 4 flattened segments: its 3 lines and its closing line. B is a contour of 3 points on one line, enclosing no area, 3 flattened segments.
const PROGRAM = syntheticTrueType({
  name: 'Clip',
  unitsPerEm: 1000,
  glyphs: [
    { advance: 500 },
    { advance: 300, box: [0, 0, 300, 200] },
    {
      advance: 300,
      box: [0, 100, 300, 100],
      contours: [
        [
          [0, 100, true],
          [300, 100, true],
          [150, 100, true],
        ],
      ],
    },
    { advance: 300, box: [0, 0, 300, 300], contours: [ARCHES] },
  ],
  characters: [
    [0x41, 1],
    [0x42, 2],
    [0x43, 3],
  ],
});

// `content` on a `width` by `height` page, y up, at `scale` pixels a point, with that program as F1; each glyph is 300 units wide.
const rendered = (
  content: string,
  options: { readonly width?: number; readonly height?: number; readonly scale?: number; readonly maxRenderBytes?: number } = {},
): RenderedPage => {
  const { width = 16, height = 8, scale = 1, maxRenderBytes } = options;
  const document = loadDocument(
    textPdfBytes({
      pages: [{ content, resources: '/Font<</F1 100 0 R>>', entries: `/CropBox[0 0 ${String(width)} ${String(height)}]` }],
      objects: [
        {
          number: 100,
          body: '<</Type/Font/Subtype/TrueType/BaseFont/Clip/Encoding/WinAnsiEncoding/FirstChar 65/LastChar 67/Widths[300 300 300]/FontDescriptor 101 0 R>>',
        },
        { number: 101, body: '<</Type/FontDescriptor/FontName/Clip/Flags 32/Ascent 800/Descent -200/FontFile2 102 0 R>>' },
        { number: 102, body: streamBody('', latin1Text(PROGRAM)) },
      ],
    }),
  );
  const resolution = { kind: 'resolution', pixelsPerInch: 72 * scale } as const;
  return renderPage(document, 0, maxRenderBytes === undefined ? { size: resolution } : { size: resolution, maxRenderBytes });
};

// Blue at coverage c of 255 over paper composites to (255 − c, 255 − c, 255).
const LEGEND: ReadonlyMap<string, string> = new Map([
  ['255,255,255,255', '.'],
  ['0,0,255,255', 'B'],
  // Half a pixel: floor(255 × 0.5 + 0.5) = 128.
  ['127,127,255,255', 'h'],
  // A quarter: floor(255 × 0.25 + 0.5) = 64.
  ['191,191,255,255', 'q'],
  // Two quarters united: 64 + 64 − floor(64 × 64 / 255 + 0.5) = 112.
  ['143,143,255,255', 'u'],
  // Two halves united: 128 + 128 − floor(128 × 128 / 255 + 0.5) = 192.
  ['63,63,255,255', 'v'],
]);

// The page as rows of symbols, each pixel written as the symbol of its colour or as its four bytes.
const rowsOf = (page: RenderedPage): Array<string> =>
  Array.from({ length: page.height }, (_, y) =>
    Array.from({ length: page.width }, (_, x) => {
      const pixel = [...page.rgba.subarray((y * page.width + x) * 4, (y * page.width + x) * 4 + 4)].join();
      return LEGEND.get(pixel) ?? `[${pixel}]`;
    }).join(''),
  );

const drawn = (page: RenderedPage) => ({ warnings: page.warnings.map(({ kind, reason }) => ({ kind, reason })), rows: rowsOf(page) });

const APPROXIMATED = { kind: 'clip-approximated', reason: 'render-path-segments' } as const;
const REFUSED = { kind: 'paint-not-drawn', reason: 'render-path-segments' } as const;

const BLUE_PAGE = '0 0 1 rg 0 0 16 8 re f';

// At 10 points an A is 3 by 2 pixels. A1 at (0.5, 0.5) spans x 0.5 to 3.5 and y 0.5 to 2.5, device rows 5.5 to 7.5, so its edges cut pixels in half and its corners in quarters; A2 at (10.5, 0.5) is the same box 10 pixels right, and A3 at (10.5, 4.5) the same box 4 pixels above A2. The `b` Bs and `a` As stacked at (6, 5), where −3 of character spacing cancels each advance of 3, span x 6 to 9 and y 5 to 7, device rows 1 and 2, on whole pixels, where a union of their coverages fills each pixel as one path does. No glyph outside the stack shares a pixel with another glyph.
const clip = (b: number, a: number, after = ''): string =>
  `BT /F1 10 Tf 7 Tr 1 0 0 1 0.5 0.5 Tm (A) Tj 1 0 0 1 6 5 Tm -3 Tc (${'B'.repeat(b)}${'A'.repeat(a)}) Tj 0 Tc 1 0 0 1 10.5 0.5 Tm (A) Tj${after} ET`;

const A3 = ' 1 0 0 1 10.5 4.5 Tm (A) Tj';

// `clip` with A1 shown twice at one place.
const twiceA1 = (b: number, a: number): string => clip(b, a).replace('(A) Tj', '(A) Tj 1 0 0 1 0.5 0.5 Tm (A) Tj');

const PICTURE = [
  '................',
  '......BBB.......',
  '......BBB.......',
  '................',
  '................',
  'qhhq......qhhq..',
  'hBBh......hBBh..',
  'qhhq......qhhq..',
];

describe('a text clip past the segments one path holds', () => {
  // A1, 4 Bs and 16,379 As stacked, and A2 flatten to 4 + 12 + 65,516 + 4 = 65,536 segments, the most one path holds, and are clipped to as one path; with 3 Bs and 16,380 As, 4 + 9 + 65,520 + 4 = 65,537, the clip is built glyph by glyph once A2 passes the limit, and since only the stack on whole pixels shares pixels the pictures are the same.
  it('builds the clip glyph by glyph one segment past the limit, with the picture of one path where glyphs share only whole pixels', () => {
    expect([drawn(rendered(`${clip(4, 16_379)} ${BLUE_PAGE}`)), drawn(rendered(`${clip(3, 16_380)} ${BLUE_PAGE}`))]).toStrictEqual([
      { warnings: [], rows: PICTURE },
      { warnings: [APPROXIMATED], rows: PICTURE },
    ]);
  });

  // A1 twice, 4 Bs and 16,378 As stacked, and A2 flatten to 8 + 12 + 65,512 + 4 = 65,536 segments: as one path the two copies of A1 wind twice inside and cover each pixel as one copy does. With 3 Bs and 16,379 As, 8 + 9 + 65,516 + 4 = 65,537, each copy is united on its own, so a pixel each covers by half is covered 192 and a corner 112, more than the area they cover.
  it('unites glyphs that overlap inside a pixel as independent coverages', () => {
    const rows = [...PICTURE];
    rows[5] = 'uvvu......qhhq..';
    rows[6] = 'vBBv......hBBh..';
    rows[7] = 'uvvu......qhhq..';
    expect([drawn(rendered(`${twiceA1(4, 16_378)} ${BLUE_PAGE}`)), drawn(rendered(`${twiceA1(3, 16_379)} ${BLUE_PAGE}`))]).toStrictEqual([
      { warnings: [], rows: PICTURE },
      { warnings: [APPROXIMATED], rows },
    ]);
  });

  // A2 passes the limit, so A1, the stacked glyphs and A2 are united first and A3 after them, on its own.
  it('unites the glyphs after the one that passes the limit', () => {
    const rows = [...PICTURE];
    rows[1] = '......BBB.qhhq..';
    rows[2] = '......BBB.hBBh..';
    rows[3] = '..........qhhq..';
    expect(drawn(rendered(`${clip(3, 16_380, A3)} ${BLUE_PAGE}`))).toStrictEqual({ warnings: [APPROXIMATED], rows });
  });

  // The clip is built once for both fills under it and reported once; a second clip past the limit, after Q has restored the clip, is reported again.
  it('reports each clip built glyph by glyph once, however many paints it clips', () => {
    const page = rendered(`q ${clip(3, 16_380)} 0 0 1 rg 0 0 8 8 re f 8 0 8 8 re f Q q ${clip(3, 16_380, A3)} ${BLUE_PAGE} Q`);
    expect(page.warnings).toStrictEqual([
      {
        ...APPROXIMATED,
        detail:
          'text clip number 1 built glyph by glyph on the page: its 16385 glyphs flatten to more than 65536 segments together, so glyphs sharing a pixel can leave a seam or cover it more than their area, and opposite windings do not cancel',
      },
      {
        ...APPROXIMATED,
        detail:
          'text clip number 2 built glyph by glyph on the page: its 16386 glyphs flatten to more than 65536 segments together, so glyphs sharing a pixel can leave a seam or cover it more than their area, and opposite windings do not cancel',
      },
    ]);
  });
});

describe('the detail of a text clip built glyph by glyph', () => {
  // A warning keeps the first 256 characters of its detail. Each number is written in full, and a safe integer has at most 16 digits.
  it('fits whole within the 256 characters a warning keeps for the largest clip number and glyph count', () => {
    const largest = clipApproximatedDetail(Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER);
    expect([clipApproximatedDetail(131_072, 28_771), largest, largest.length]).toStrictEqual([
      'text clip number 131072 built glyph by glyph on the page: its 28771 glyphs flatten to more than 65536 segments together, so glyphs sharing a pixel can leave a seam or cover it more than their area, and opposite windings do not cancel',
      'text clip number 9007199254740991 built glyph by glyph on the page: its 9007199254740991 glyphs flatten to more than 65536 segments together, so glyphs sharing a pixel can leave a seam or cover it more than their area, and opposite windings do not cancel',
      254,
    ]);
  });

  // C alone flattens past 65,536 segments, so the clip is refused whole and nothing is drawn under it, A1 included.
  it('refuses a clip with a glyph that alone passes the limit', () => {
    expect(drawn(rendered(`BT /F1 10 Tf 7 Tr 1 0 0 1 0.5 0.5 Tm (A) Tj 1 0 0 1 6 1 Tm (C) Tj ET ${BLUE_PAGE}`))).toStrictEqual({
      warnings: [REFUSED],
      rows: Array.from({ length: 8 }, () => '................'),
    });
  });
});

// A page of 600 by 600 points at 2 pixels a point, 1,200 by 1,200 pixels, clipped to an A scaled to cover it, then 16,384 As stacked at (6, 5), which bring the glyphs to 65,540 segments, so the last of them passes the limit, then `after` more stacked As; a unit square at (1, 1), the device pixels 2 and 3 of rows 1,196 and 1,197, is filled under the clip.
const coveringClip = (after: number, maxRenderBytes: number): RenderedPage =>
  rendered(`BT /F1 10 Tf 7 Tr 200 0 0 300 0 0 Tm (A) Tj 1 0 0 1 6 5 Tm -3 Tc (${'A'.repeat(16_384 + after)}) Tj ET 0 0 1 rg 1 1 1 1 re f`, {
    width: 600,
    height: 600,
    scale: 2,
    maxRenderBytes,
  });

// The covering A is united first, once the glyph that passes the limit is flattened. The clip then holds its mask, 1,440,000 bytes, the A's outline, 512 + 69, the shapes of the 4,000 glyphs not yet flattened, 136 each, the flat paths of the 16,385 glyphs flattened, 320 + 3 points × 96 = 608 each, and for the covering A a coverage buffer of 1,440,000 bytes and the overlapping scan's 8 bytes for each of 1,200 columns, 1,036 and 128 for each of its 2 vertical edges: 13,397,553 bytes, the most the page holds at once.
// Measuring the glyphs holds less, at most the outline, 16,385 shapes and as many device paths of 608 bytes, 12,191,021. Each glyph's flat path is given back once it is united, so the 4,000 glyphs after the one that passes the limit need no more; held to the end, their flat paths would bring the last of them to 13,835,983.
const COVERING_PEAK = 1_440_000 + 581 + 4000 * 136 + 16_385 * 608 + 1_440_000 + 1200 * 8 + 1036 + 2 * 128;

describe('the bytes a text clip built glyph by glyph holds', () => {
  it('builds the clip at the bytes it holds as its first glyph is united, and refuses it one byte under', () => {
    const at = coveringClip(4000, COVERING_PEAK);
    const under = coveringClip(4000, COVERING_PEAK - 1);
    const blue = [...at.rgba.subarray((1197 * 1200 + 3) * 4, (1197 * 1200 + 3) * 4 + 4)];
    expect({ warnings: at.warnings.map(({ kind, reason }) => ({ kind, reason })), blue }).toStrictEqual({ warnings: [APPROXIMATED], blue: [0, 0, 255, 255] });
    expect({ warnings: under.warnings.map(({ kind, reason }) => ({ kind, reason })), paper: under.rgba.every(value => value === 255) }).toStrictEqual({
      warnings: [{ kind: 'paint-not-drawn', reason: 'max-render-bytes' }],
      paper: true,
    });
  });
});

// The same page with the covering A shown after the 16,384 stacked As, so that it passes the limit last and is united after them. Measuring holds the most, the A's outline, 512 + 69, and 16,385 shapes, 136 each, and as many device paths, 608 each: 12,191,021 bytes. Each stacked A's flat path is given back once it is united, so the covering A then needs only the mask, the outline, its own flat path, its coverage buffer and the overlapping scan's 10,892 bytes, 2,892,081; held to the end of the batch, the stacked As' flat paths would bring it to 12,853,553.
const MEASURING_PEAK = 581 + 16_385 * 136 + 16_385 * 608;

const coveringLast = (maxRenderBytes: number): RenderedPage =>
  rendered(`BT /F1 10 Tf 7 Tr 1 0 0 1 6 5 Tm -3 Tc (${'A'.repeat(16_384)}) Tj 0 Tc 200 0 0 300 0 0 Tm (A) Tj ET 0 0 1 rg 1 1 1 1 re f`, {
    width: 600,
    height: 600,
    scale: 2,
    maxRenderBytes,
  });

describe('the bytes a text clip built glyph by glyph holds when its largest glyph comes last', () => {
  it('builds the clip at the bytes measuring its glyphs holds, each glyph united before the last given back, and refuses it one byte under', () => {
    const at = coveringLast(MEASURING_PEAK);
    const under = coveringLast(MEASURING_PEAK - 1);
    const blue = [...at.rgba.subarray((1197 * 1200 + 3) * 4, (1197 * 1200 + 3) * 4 + 4)];
    expect({ warnings: at.warnings.map(({ kind, reason }) => ({ kind, reason })), blue }).toStrictEqual({ warnings: [APPROXIMATED], blue: [0, 0, 255, 255] });
    expect({ warnings: under.warnings.map(({ kind, reason }) => ({ kind, reason })), paper: under.rgba.every(value => value === 255) }).toStrictEqual({
      warnings: [{ kind: 'paint-not-drawn', reason: 'max-render-bytes' }],
      paper: true,
    });
  });
});
