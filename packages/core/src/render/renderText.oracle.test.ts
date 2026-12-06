import type { OpenTypeFont } from '@pdfwright/core';

import { mkdtempDisposable, readFile, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { createDocument, embedFont, loadDocument, parseOpenTypeFont, pt, rect } from '@pdfwright/core';
import { renderPage } from '@pdfwright/core/render';
import { buildPdf, streamBody } from '@pdfwright/core/testing';
import { describe, expect, it } from 'vitest';

import { runChecked, runText } from '../../../../scripts/readerOracle.ts';

// Glyphs drawn at 144 pixels per inch, two pixels to the point.
const PPI = 144;

type Engine = 'gs' | 'mutool' | 'pdftoppm';

/** A rendered page as its red samples, rows from the top: every page here is black text on white. */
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

// Page 1 of `pdf` with each renderer's text and graphics anti-aliasing on and the CropBox as the image, as renderPage.oracle.test.ts renders it. Ghostscript's ppmraw device writes the same samples as png16m without a PNG to decode, and only the exit code is read, since MuPDF warns on standard error on every run that it has no ICC support.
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
      // Ghostscript grid-fits TrueType glyphs through their instructions by default, which moved IPAGothic's ink area by up to 12 percent; renderPage and the other two draw outlines unhinted.
      '-dGridFitTT=0',
      '-dFirstPage=1',
      '-dLastPage=1',
      '-dUseCropBox',
      `-sOutputFile=${output}`,
      input,
    ]);
  } else if (engine === 'mutool') {
    await runChecked('mutool', ['draw', '-q', '-r', String(PPI), '-b', 'CropBox', '-c', 'rgb', '-O', '0', '-A', '8', '-F', 'pnm', '-o', output, input, '1']);
  } else {
    await runChecked('pdftoppm', ['-r', String(PPI), '-f', '1', '-l', '1', '-singlefile', '-cropbox', input, path.join(directory.path, 'page')]);
  }
  return parsePpm(new Uint8Array(await readFile(output)));
};

const rendered = (pdf: Uint8Array): InkImage => {
  const page = renderPage(loadDocument(pdf), 0, { size: { kind: 'resolution', pixelsPerInch: PPI } });
  return { width: page.width, height: page.height, red: Uint8Array.from({ length: page.width * page.height }, (_, pixel) => page.rgba[pixel * 4] ?? 0) };
};

// The devcontainer and the CI oracle job install fonts-noto-cjk, whose Noto Sans CJK JP is a CID-keyed CFF face, and fonts-ipafont-gothic, whose IPAGothic has TrueType outlines.
const installedFont = async (postScriptName: string): Promise<OpenTypeFont> => {
  const faces = (await runText('fc-list', [`:postscriptname=${postScriptName}`, 'file', 'index'])).split('\n').flatMap(line => {
    const match = /^(.+): :index=(\d+)$/u.exec(line.trim());
    return match?.[1] === undefined ? [] : [{ file: match[1], face: Number(match[2]) }];
  });
  const resolved = await Promise.all(faces.map(async ({ file, face }) => ({ file: await realpath(file), face })));
  const [first] = resolved.toSorted((left, right) => left.file.localeCompare(right.file));
  if (first === undefined) {
    throw new Error(`fontconfig lists no font named ${postScriptName}; the devcontainer and the CI oracle job install fonts-ipafont-gothic and fonts-noto-cjk`);
  }
  return parseOpenTypeFont(new Uint8Array(await readFile(first.file)), { face: first.face });
};

const FONTS = new Map(await Promise.all(['NotoSansCJKjp-Regular', 'IPAGothic'].map(async name => [name, await installedFont(name)] as const)));

// Each glyph is shown alone in a cell of 1.5 ems, far enough from its neighbours that no ink crosses into another cell, at 96 points, 192 pixels to the em, so that the edge bias of the renderers stays well inside the area tolerance (see below).
const SIZE = 96;
const CELL = SIZE * 1.5;
const COLUMNS = 6;

/** A rectangle of pixels, right and bottom exclusive. */
interface PixelRect {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
}

/** A page of glyphs and the cell of each. */
interface TextPage {
  readonly pdf: Uint8Array;
  readonly cells: ReadonlyArray<PixelRect>;
}

const textPage = (font: OpenTypeFont, writingMode: 'horizontal' | 'vertical', text: string): TextPage => {
  const characters = Array.from(text);
  const rows = Math.ceil(characters.length / COLUMNS);
  const width = COLUMNS * CELL;
  const height = rows * CELL;
  const document = createDocument();
  const handle = embedFont(document, font, writingMode === 'vertical' ? { writingMode: 'vertical' } : {});
  const scale = PPI / 72;
  const cells = characters.map((_, index) => {
    const column = index % COLUMNS;
    const row = Math.floor(index / COLUMNS);
    return { left: column * CELL * scale, top: row * CELL * scale, right: (column + 1) * CELL * scale, bottom: (row + 1) * CELL * scale };
  });
  document.addPage({ mediaBox: rect(pt(0), pt(0), pt(width), pt(height)) }).draw(content => {
    content.text(writer => {
      writer.font(handle, SIZE);
      for (const [index, character] of characters.entries()) {
        const column = index % COLUMNS;
        const row = Math.floor(index / COLUMNS);
        const left = column * CELL;
        const top = height - row * CELL;
        // A horizontal glyph's origin is on its baseline at its left, here on a pixel boundary; a vertical glyph's is at the top centre of its em, displaced by the font's vertical metrics (ISO 32000-1:2008, 9.7.4.3).
        const [x, y] = writingMode === 'vertical' ? [left + CELL / 2, top - SIZE / 4] : [left + SIZE / 4, top - SIZE * 1.125];
        writer.matrix(1, 0, 0, 1, x, y);
        writer.show(character);
      }
    });
  });
  return { pdf: document.save().toBytes(), cells };
};

interface Ink {
  /** The summed coverage of the glyph's pixels, in pixels. */
  readonly area: number;
  /** The smallest rectangle holding every inked pixel. */
  readonly box: PixelRect;
}

// Coverage read from the red sample of black text on white.
const inkIn = (image: InkImage, cell: PixelRect): Ink => {
  let area = 0;
  let left = Infinity;
  let top = Infinity;
  let right = -Infinity;
  let bottom = -Infinity;
  for (let y = cell.top; y < cell.bottom; y++) {
    for (let x = cell.left; x < cell.right; x++) {
      const coverage = (255 - (image.red[y * image.width + x] ?? Number.NaN)) / 255;
      area += coverage;
      if (coverage > 0) {
        left = Math.min(left, x);
        top = Math.min(top, y);
        right = Math.max(right, x + 1);
        bottom = Math.max(bottom, y + 1);
      }
    }
  }
  return { area, box: { left, top, right, bottom } };
};

// The measured differences past `tolerance`, so that a failing assertion that none are names every comparison that missed and by how much.
const beyond = (measured: Readonly<Record<string, number>>, tolerance: number): Array<[string, number]> =>
  Object.entries(measured).filter(([, value]) => !(value <= tolerance));

// Distinct characters drawn by distinct glyphs, Latin and kana as well as kanji; the vertical strings hold punctuation drawn by its vertical alternate.
const PAGES = [
  { name: 'NotoSansCJKjp-Regular', program: 'CFF', writingMode: 'horizontal', text: '縦書きのテスト、ABgy&?' },
  { name: 'NotoSansCJKjp-Regular', program: 'CFF', writingMode: 'vertical', text: '「縦書き」テスト、ァー（Ｑ）。' },
  { name: 'IPAGothic', program: 'TrueType', writingMode: 'horizontal', text: '縦書きのテスト、ABgy&?' },
  { name: 'IPAGothic', program: 'TrueType', writingMode: 'vertical', text: '「縦書き」テスト、ァー（Ｑ）。' },
] as const;

describe('glyph ink', () => {
  it.each(PAGES)(
    'draws each glyph of $name embedded as $program for $writingMode writing with the ink area and box of every renderer',
    async ({ name, writingMode, text }) => {
      const font = FONTS.get(name);
      if (font === undefined) {
        throw new Error(`${name} is not installed`);
      }
      const { pdf, cells } = textPage(font, writingMode, text);
      const ours = rendered(pdf);
      const engines = await Promise.all((['gs', 'mutool', 'pdftoppm'] as const).map(async engine => [engine, await renderWith(engine, pdf)] as const));
      const area: Record<string, number> = {};
      const box: Record<string, number> = {};
      const characters = Array.from(text);
      for (const [index, cell] of cells.entries()) {
        const mine = inkIn(ours, cell);
        for (const [engine, image] of engines) {
          expect([image.width, image.height]).toStrictEqual([ours.width, ours.height]);
          const theirs = inkIn(image, cell);
          const key = `${characters[index] ?? ''} ${engine}`;
          area[key] = Math.abs(mine.area - theirs.area) / theirs.area;
          box[key] = Math.max(
            Math.abs(mine.box.left - theirs.box.left),
            Math.abs(mine.box.top - theirs.box.top),
            Math.abs(mine.box.right - theirs.box.right),
            Math.abs(mine.box.bottom - theirs.box.bottom),
          );
        }
      }
      // 2 percent: Ghostscript's 16-level coverage inks about 0.16 pixel beyond each edge, which on the thin strokes of a glyph came to 2.6 percent at 48 points and comes to about 1 percent here; MuPDF and Poppler come within 0.25 percent. A glyph drawn at the wrong size or from the wrong outline moves its area by more.
      expect(beyond(area, 0.02)).toStrictEqual([]);
      // 1 pixel: Ghostscript's 16 coverage levels round an edge's faintest pixels to paper or ink, and Poppler puts each glyph on a whole pixel row, which moves a vertical glyph, whose origin falls inside a pixel, up by one; MuPDF and Poppler match every horizontal box exactly. A glyph placed two pixels off, at the wrong origin or advance, or with the wrong vertical displacement misses by more.
      expect(beyond(box, 1)).toStrictEqual([]);
    },
  );
});

// A 60 by 40 point page whose content shows code 97 of a Type 3 font, object 100, whose glyph procedure is `procedure`; ExtGState GS sets ca 0.5 and CA 1.
const type3Page = (content: string, procedure: string): Uint8Array =>
  buildPdf([
    {
      xref: 'classic',
      trailer: '/Root 1 0 R',
      objects: [
        { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
        { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
        {
          number: 3,
          body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 60 40]/Contents 4 0 R/Resources<</Font<</T3 100 0 R>>/ExtGState<</GS<</ca 0.5/CA 1>>>>>>>>',
        },
        { number: 4, body: streamBody('', content) },
        {
          number: 100,
          body: '<</Type/Font/Subtype/Type3/FontBBox[0 0 1000 1000]/FontMatrix[0.001 0 0 0.001 0 0]/CharProcs<</a 101 0 R>>/Encoding<</Type/Encoding/Differences[97/a]>>/FirstChar 97/LastChar 97/Widths[1000]>>',
        },
        { number: 101, body: streamBody('', procedure) },
      ],
    },
  ]).bytes;

describe('Type 3 glyphs', () => {
  it('paints what a d1 glyph procedure strokes in the fill colour at the fill alpha, as every renderer does in render mode 0', async () => {
    // ISO 32000-1:2008, 9.6.5, Table 113: a d1 glyph's colour "shall be determined by the graphics state in effect each time this glyph is painted by a text-showing operator".
    // The text fills in black at ca 0.5 and strokes in white at CA 1, so inside the stroke the red sample is 127 or 128 in the fill colour at the fill alpha, 0 at the stroke alpha and 255 in the stroke colour.
    // The line, 200 units wide at y 500 from x 0 to 1000, is at 40 points from (10, 10) x 10 to 50 and y 26 to 34 points, columns 20 to 100 and rows 12 to 28 of the 80 pixel high page; its inside is read two pixels in from each edge.
    const pdf = type3Page('0 g 1 1 1 RG /GS gs BT /T3 40 Tf 10 10 Td (a) Tj ET', '1000 0 0 0 1000 1000 d1 200 w 0 500 m 1000 500 l S');
    const ours = rendered(pdf);
    const engines = await Promise.all((['gs', 'mutool', 'pdftoppm'] as const).map(async engine => [engine, await renderWith(engine, pdf)] as const));
    const difference: Record<string, number> = {};
    for (const [engine, image] of engines) {
      expect([image.width, image.height]).toStrictEqual([ours.width, ours.height]);
      let largest = 0;
      for (let y = 14; y < 26; y++) {
        for (let x = 22; x < 98; x++) {
          largest = Math.max(largest, Math.abs((ours.red[y * ours.width + x] ?? Number.NaN) - (image.red[y * image.width + x] ?? Number.NaN)));
        }
      }
      difference[engine] = largest;
    }
    // 1 level: Ghostscript and Poppler round black at alpha 0.5 over paper, 127.5, to the nearest level and MuPDF truncates it, each within a level of the others on flat colour.
    expect(beyond(difference, 1)).toStrictEqual([]);
  });
});
