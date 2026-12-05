import { mkdtempDisposable, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { loadDocument } from '@pdfwright/core';
import { renderPage } from '@pdfwright/core/render';
import { latin1Text, streamBody } from '@pdfwright/core/testing';
import { describe, expect, it } from 'vitest';

import { runChecked } from '../../../../scripts/readerOracle.ts';
import { syntheticCffTable } from '../testing/syntheticCff.ts';
import { syntheticTrueType } from '../testing/syntheticTrueType.ts';
import { textPdfBytes } from '../testing/textPdf.ts';

// Two pixels to the point.
const PPI = 144;
const SCALE = PPI / 72;

// MuPDF 1.25.1 is left out: it unites each glyph of a text clip into the clip on its own, so two glyphs meeting inside a pixel leave a seam of paper and two glyphs of opposite winding keep their overlap.
type Engine = 'gs' | 'pdftoppm';

/** A rendered page as its red samples, rows from the top: every page here is black on white. */
interface InkImage {
  readonly width: number;
  readonly height: number;
  readonly red: Uint8Array;
}

// A binary PPM with 8-bit samples; Ghostscript writes a comment line after the magic number, and exactly one whitespace byte follows the maxval.
const parsePpm = (bytes: Uint8Array): InkImage => {
  const header = /^P6\s+(?:#[^\n]*\n\s*)*(\d+)\s+(\d+)\s+255\s/u.exec(new TextDecoder('latin1').decode(bytes.subarray(0, 256)));
  if (header === null) {
    throw new Error('the renderer wrote no 8-bit binary PPM');
  }
  const [width, height] = [Number(header[1]), Number(header[2])];
  const samples = bytes.subarray(header[0].length);
  if (samples.length !== width * height * 3) {
    throw new Error(`a ${String(width)} by ${String(height)} PPM holds ${String(samples.length)} sample bytes`);
  }
  return { width, height, red: Uint8Array.from({ length: width * height }, (_, pixel) => samples[pixel * 3] ?? 0) };
};

// Page 1 of `pdf` with each renderer's anti-aliasing on and the CropBox as the image, as renderText.oracle.test.ts renders it; only the exit code is read.
const renderWith = async (engine: Engine, pdf: Uint8Array): Promise<InkImage> => {
  await using directory = await mkdtempDisposable(path.join(tmpdir(), 'pdfwright-render-'));
  const input = path.join(directory.path, 'page.pdf');
  const output = path.join(directory.path, 'page.ppm');
  await writeFile(input, pdf);
  if (engine === 'gs') {
    await runChecked('gs', [
      '-q',
      '-dSAFER',
      '-dBATCH',
      '-dNOPAUSE',
      '-sDEVICE=ppmraw',
      `-r${String(PPI)}`,
      '-dGraphicsAlphaBits=4',
      '-dTextAlphaBits=4',
      '-dOverprint=/disable',
      '-dGridFitTT=0',
      '-dFirstPage=1',
      '-dLastPage=1',
      '-dUseCropBox',
      `-sOutputFile=${output}`,
      input,
    ]);
  } else {
    await runChecked('pdftoppm', ['-r', String(PPI), '-f', '1', '-l', '1', '-singlefile', '-cropbox', input, path.join(directory.path, 'page')]);
  }
  return parsePpm(new Uint8Array(await readFile(output)));
};

const rendered = (pdf: Uint8Array): InkImage => {
  const page = renderPage(loadDocument(pdf), 0, { size: { kind: 'resolution', pixelsPerInch: PPI } });
  return { width: page.width, height: page.height, red: Uint8Array.from({ length: page.width * page.height }, (_, pixel) => page.rgba[pixel * 4] ?? 0) };
};

// Glyph A of each font is the box 0 0 400 700, traced clockwise in the TrueType program, as glyf contours run, and counterclockwise in the CFF program, as Type 2 charstrings run.
const TRUE_TYPE = syntheticTrueType({
  name: 'ClipTrueType',
  unitsPerEm: 1000,
  glyphs: [{ advance: 500 }, { advance: 400, box: [0, 0, 400, 700] }],
  characters: [[0x41, 1]],
});
const CFF = syntheticCffTable({ name: 'ClipCff', characters: [], glyphs: [{ advance: 0 }, { advance: 400, box: [0, 0, 400, 700], sid: 34 }] }).bytes;

const WIDTH = 40;
const HEIGHT = 20;

// A 40 by 20 point page with the TrueType font as T and the CFF font as C, both embedded, whose content is `content`.
const clipPage = (content: string): Uint8Array =>
  textPdfBytes({
    pages: [{ content, resources: '/Font<</T 100 0 R/C 103 0 R>>', entries: `/CropBox[0 0 ${String(WIDTH)} ${String(HEIGHT)}]` }],
    objects: [
      {
        number: 100,
        body: '<</Type/Font/Subtype/TrueType/BaseFont/ClipTrueType/Encoding/WinAnsiEncoding/FirstChar 65/LastChar 65/Widths[400]/FontDescriptor 101 0 R>>',
      },
      {
        number: 101,
        body: '<</Type/FontDescriptor/FontName/ClipTrueType/Flags 32/FontBBox[0 0 400 700]/ItalicAngle 0/CapHeight 700/StemV 80/Ascent 800/Descent -200/FontFile2 102 0 R>>',
      },
      { number: 102, body: streamBody('', latin1Text(TRUE_TYPE)) },
      {
        number: 103,
        body: '<</Type/Font/Subtype/Type1/BaseFont/ClipCff/Encoding/WinAnsiEncoding/FirstChar 65/LastChar 65/Widths[400]/FontDescriptor 104 0 R>>',
      },
      {
        number: 104,
        body: '<</Type/FontDescriptor/FontName/ClipCff/Flags 32/FontBBox[0 0 400 700]/ItalicAngle 0/CapHeight 700/StemV 80/Ascent 800/Descent -200/FontFile3 105 0 R>>',
      },
      { number: 105, body: streamBody('/Subtype/Type1C', latin1Text(CFF)) },
    ],
  });

/** A rectangle in points, y up, as left, bottom, right and top. */
type Box = readonly [left: number, bottom: number, right: number, top: number];

// Every glyph spans y 3 to 17, so its bottom and top lie on pixel rows 34 and 6.
const GLYPH_ROWS = [(HEIGHT - 3) * SCALE, (HEIGHT - 17) * SCALE];

// A pixel is compared when no side of a box of the expected clip, and no glyph's bottom or top, comes within a pixel of it, so that every pixel such an edge crosses or touches is left out.
const nearEdge = (x: number, y: number, boxes: ReadonlyArray<Box>): boolean =>
  GLYPH_ROWS.some(row => row >= y - 1 && row <= y + 2) ||
  boxes.some(([left, bottom, right, top]) => {
    const [l, r, t, b] = [left * SCALE, right * SCALE, (HEIGHT - top) * SCALE, (HEIGHT - bottom) * SCALE];
    const crossesX = (side: number): boolean => side >= x - 1 && side <= x + 2 && t <= y + 2 && b >= y - 1;
    const crossesY = (side: number): boolean => side >= y - 1 && side <= y + 2 && l <= x + 2 && r >= x - 1;
    return crossesX(l) || crossesX(r) || crossesY(t) || crossesY(b);
  });

// Each glyph is 8 by 14 points at 20 points from a baseline at y 3, and the second is placed by a Td from the first. `expected` lists the boxes the nonzero rule keeps, none sharing a side, and `probe` a pixel in the region where a union of each glyph's coverage goes wrong: the column where the glyphs meet or overlap inside a pixel, or the middle of the overlap that cancels.
const CASES = [
  {
    name: 'a TrueType and a CFF glyph that meet at x 13.25, inside pixel 26',
    content: 'BT 7 Tr /T 20 Tf 5.25 3 Td (A) Tj /C 20 Tf 8 0 Td (A) Tj ET 0 g 0 0 40 20 re f',
    expected: [[5.25, 3, 21.25, 17]],
    probe: [26, 20],
  },
  {
    name: 'two TrueType glyphs that overlap from x 13.2 to 13.3, inside pixel 26, with the same winding',
    content: 'BT 7 Tr /T 20 Tf 5.3 3 Td (A) Tj 7.9 0 Td (A) Tj ET 0 g 0 0 40 20 re f',
    expected: [[5.3, 3, 21.2, 17]],
    probe: [26, 20],
  },
  {
    name: 'a TrueType and a CFF glyph of opposite winding that overlap from x 9.25 to 13',
    content: 'BT 7 Tr /T 20 Tf 5 3 Td (A) Tj /C 20 Tf 4.25 0 Td (A) Tj ET 0 g 0 0 40 20 re f',
    expected: [
      [5, 3, 9.25, 17],
      [13, 3, 17.25, 17],
    ],
    probe: [22, 20],
  },
] as const satisfies ReadonlyArray<{ name: string; content: string; expected: ReadonlyArray<Box>; probe: readonly [number, number] }>;

describe('text clips', () => {
  it.each(CASES)('clips a fill to $name as Ghostscript and Poppler do', async ({ content, expected, probe }) => {
    const pdf = clipPage(content);
    const ours = rendered(pdf);
    const engines = await Promise.all((['gs', 'pdftoppm'] as const).map(async engine => [engine, await renderWith(engine, pdf)] as const));
    const difference: Record<string, number> = {};
    let probed = false;
    for (const [engine, image] of engines) {
      expect([image.width, image.height]).toStrictEqual([ours.width, ours.height]);
      let largest = 0;
      for (let y = 0; y < ours.height; y++) {
        for (let x = 0; x < ours.width; x++) {
          if (nearEdge(x, y, expected)) {
            continue;
          }
          probed ||= x === probe[0] && y === probe[1];
          largest = Math.max(largest, Math.abs((ours.red[y * ours.width + x] ?? Number.NaN) - (image.red[y * image.width + x] ?? Number.NaN)));
        }
      }
      difference[engine] = largest;
    }
    expect(probed).toBe(true);
    // 1 level: away from the clip's edges every pixel is black or paper, which the engines write exactly. Pixels within a pixel of an edge are left out, since Ghostscript 10.05.1 clips to whole pixels without anti-aliasing, and Poppler 25.03 shades a clip's edge pixels by up to about 40 levels from their area and darkens the pixels beside a glyph's top and bottom on a pixel boundary by 32 levels, even across an overlap that cancels.
    expect(Object.entries(difference).filter(([, value]) => !(value <= 1))).toStrictEqual([]);
  });
});
