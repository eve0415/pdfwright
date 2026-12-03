import type { PdfFont } from './fontRecord.ts';

import { mkdtempDisposable, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { runChecked, runText } from '../../../../scripts/readerOracle.ts';
import { embedFont } from '../font/embed/embedFont.ts';
import { parseTrueTypeFont } from '../font/fontFile/parseTrueTypeFont.ts';
import { md5 } from '../hash/md5.ts';
import { pt } from '../length/length.ts';

import { createDocument } from './pdfDocument.ts';
import { rect } from './rect.ts';

// The devcontainer and the CI oracle job install fonts-ipafont-gothic.
const FONT = parseTrueTypeFont(new Uint8Array(await readFile('/usr/share/fonts/opentype/ipafont-gothic/ipag.ttf')));

// Proportional ASCII, kana, kanji and fullwidth forms, and a line with character spacing and horizontal scaling.
const LINES = [
  { text: 'Proof 校正 OK', y: 60, spacing: 0, scaling: 100 },
  { text: 'テスト ＡＢＣ 校', y: 30, spacing: 1.5, scaling: 90 },
] as const;

const SIZE = 18;

const digest = (bytes: Uint8Array): string => [...md5(bytes)].map(byte => byte.toString(16).padStart(2, '0')).join('');

// The lines shown with one show each, or each character in a text object of its own at the position textWidth, Tc and Tz give it (ISO 32000-1:2008, 9.4.4).
const linesPdf = (placement: 'show' | 'one-by-one' | 'blank'): Uint8Array => {
  const document = createDocument();
  const font: PdfFont = embedFont(document, FONT, { embeddingRights: 'granted' });
  document.addPage({ mediaBox: rect(pt(0), pt(0), pt(260), pt(80)) }).draw(content => {
    for (const line of placement === 'blank' ? [] : LINES) {
      if (placement === 'show') {
        content.text(text => {
          text.font(font, SIZE);
          text.characterSpacing(line.spacing);
          text.horizontalScaling(line.scaling);
          text.matrix(1, 0, 0, 1, 10, line.y);
          text.show(line.text);
        });
        continue;
      }
      let x = 10;
      for (const character of line.text) {
        const origin = x;
        content.text(text => {
          text.font(font, SIZE);
          text.characterSpacing(line.spacing);
          text.horizontalScaling(line.scaling);
          text.matrix(1, 0, 0, 1, origin, line.y);
          text.show(character);
        });
        x += (FONT.textWidth(character, SIZE) + line.spacing) * (line.scaling / 100);
      }
    }
  });
  return document.save().toBytes();
};

const withFile = async <T>(bytes: Uint8Array, use: (file: string) => Promise<T>): Promise<T> => {
  await using directory = await mkdtempDisposable(path.join(tmpdir(), 'pdfwright-text-'));
  const file = path.join(directory.path, 'text.pdf');
  await writeFile(file, bytes);
  return await use(file);
};

// Grayscale rasters without metadata, so that equal pixels give equal bytes.
const renders = async (bytes: Uint8Array): Promise<Record<string, string>> =>
  withFile(bytes, async file => {
    const [ghostscript, mupdf, poppler] = await Promise.all([
      runChecked('gs', ['-q', '-dSAFER', '-dNOPAUSE', '-dBATCH', '-sDEVICE=pgmraw', '-r150', '-sOutputFile=-', file]),
      runChecked('mutool', ['draw', '-q', '-r', '150', '-c', 'gray', '-F', 'pgm', '-o', '-', file]),
      runChecked('pdftoppm', ['-r', '150', '-gray', '-singlefile', file]),
    ]);
    return { ghostscript: digest(ghostscript.stdout), mupdf: digest(mupdf.stdout), poppler: digest(poppler.stdout) };
  });

describe('content.text against Ghostscript, MuPDF, Poppler and pdftotext', () => {
  it('advances each glyph by textWidth with Tc and Tz, as each glyph placed on its own at that position renders', async () => {
    const [shown, placed, blank] = await Promise.all([renders(linesPdf('show')), renders(linesPdf('one-by-one')), renders(linesPdf('blank'))]);
    expect(shown).toStrictEqual(placed);
    // The text paints something in every renderer, so equal rasters are not two blank pages.
    for (const renderer of ['ghostscript', 'mupdf', 'poppler'] as const) {
      expect([renderer, shown[renderer] === blank[renderer]]).toStrictEqual([renderer, false]);
    }
  });

  it('extracts the lines with pdftotext', async () => {
    const text = await withFile(linesPdf('show'), async file => runText('pdftotext', ['-raw', file, '-']));
    expect(text.split(/[\n\f]/u).filter(line => line.length > 0)).toStrictEqual(LINES.map(line => line.text));
  });
});

const rasterWidth = 210;
const rasterHeight = 130;
const accentSize = 96;
const accentX = 20;

it('extracts exact text for each mark mode at the start of a line and within a word', async () => {
  const fonts = [
    ['DejaVu Sans', '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf', 'a Q\u0301a'],
    ['Liberation Sans', '/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf', 'a Q\u0301a'],
    ['FreeSerif', '/usr/share/fonts/truetype/freefont/FreeSerif.ttf', 'a Q\u0301a'],
    ['IPAGothic', '/usr/share/fonts/opentype/ipafont-gothic/ipag.ttf', 'aQ\u0301a'],
  ] as const;
  await Promise.all(
    fonts.map(async ([name, file, placedMidWord]) => {
      const face = parseTrueTypeFont(new Uint8Array(await readFile(file)));
      expect([name, face.hasGlyph(0x51), face.hasGlyph(0x3_01), face.hasGlyph(0x61)]).toStrictEqual([name, true, true, true]);
      const cases = [
        { calls: ['aQ\u0301a'], place: placedMidWord, leave: 'aQ\u0301a' },
        { calls: ['a', 'Q\u0301a'], place: placedMidWord, leave: 'aQ\u0301a' },
        { calls: ['Q\u0301a', 'a'], place: 'Q\u0301aa', leave: 'Q\u0301aa' },
      ];
      for (const { calls, place, leave } of cases) {
        for (const [marks, expected] of [
          ['place', place],
          ['leave', leave],
        ] as const) {
          const document = createDocument();
          const font = embedFont(document, face, { embeddingRights: 'granted' });
          document.addPage({ mediaBox: rect(pt(0), pt(0), pt(200), pt(200)) }).draw(content => {
            content.text(text => {
              text.font(font, 24);
              text.matrix(1, 0, 0, 1, 20, 140);
              for (const input of calls) {
                text.show(input, { marks });
              }
            });
          });
          const extracted = await withFile(document.save().toBytes(), async pdf =>
            Promise.all([runText('mutool', ['draw', '-q', '-F', 'txt', pdf]), runText('pdftotext', [pdf, '-']), runText('pdftotext', ['-raw', pdf, '-'])]),
          );
          expect([name, calls, marks, ...extracted]).toStrictEqual([name, calls, marks, `${expected}\n\n\f\n`, `${expected}\n\n\f`, `${expected}\n\f`]);
        }
      }
    }),
  );
});

const accentRaster = async (input: string, face = FONT): Promise<Uint8Array> => {
  const document = createDocument();
  const font = embedFont(document, face, { embeddingRights: 'granted' });
  document.addPage({ mediaBox: rect(pt(0), pt(0), pt(rasterWidth), pt(rasterHeight)) }).draw(content => {
    content.text(text => {
      text.font(font, accentSize);
      text.matrix(1, 0, 0, 1, accentX, 30);
      text.show(input);
    });
  });
  return withFile(document.save().toBytes(), async file => {
    const { stdout } = await runChecked('mutool', ['draw', '-q', '-r', '72', '-c', 'gray', '-F', 'pgm', '-o', '-', file]);
    const header = /^P5\s+210\s+130\s+255\s/u.exec(new TextDecoder().decode(stdout.subarray(0, 32)))?.[0];
    if (header === undefined || stdout.length !== header.length + rasterWidth * rasterHeight) {
      throw new Error('unexpected grayscale raster dimensions');
    }
    return stdout.subarray(header.length);
  });
};

it('draws acute ink within the base’s horizontal extent and keeps the following letter in place', async () => {
  for (const base of ['S', 'Q']) {
    const [alone, plain, accented] = await Promise.all([accentRaster(base), accentRaster(base + 'a'), accentRaster(base + '\u0301a')]);
    const inkColumns = Array.from(alone.entries())
      .filter(([, value]) => value < 200)
      .map(([index]) => index % rasterWidth);
    const left = Math.min(...inkColumns);
    const right = Math.max(...inkColumns);
    const extra = Array.from(accented.entries()).filter(([index, value]) => value < 200 && plain[index] === 255);
    expect(extra.length).toBeGreaterThan(0);
    expect(extra.map(([index]) => index % rasterWidth).every(x => x >= left && x <= right)).toBe(true);
    expect(Array.from(accented).filter((_, index) => index % rasterWidth >= 68)).toStrictEqual(
      Array.from(plain).filter((_, index) => index % rasterWidth >= 68),
    );
  }
});

it.each(['\u3099', '\u309a'])('draws the ink of %j at the upper right of the kana', async mark => {
  const [base, accented] = await Promise.all([accentRaster('ア'), accentRaster('ア' + mark)]);
  const baseInk = Array.from(base.entries()).filter(([, value]) => value < 200);
  const columns = baseInk.map(([index]) => index % rasterWidth);
  const rows = baseInk.map(([index]) => Math.floor(index / rasterWidth));
  const left = Math.min(...columns);
  const rightThird = left + (2 / 3) * (Math.max(...columns) - left);
  const centreY = (Math.min(...rows) + Math.max(...rows)) / 2;
  const cellEnd = accentX + FONT.textWidth('ア', accentSize);
  const addedInk = Array.from(accented.entries()).filter(([index, value]) => value < 200 && base[index] === 255);
  expect(addedInk.length).toBeGreaterThan(0);
  expect(addedInk.every(([index]) => index % rasterWidth >= rightThird && index % rasterWidth < cellEnd && Math.floor(index / rasterWidth) < centreY)).toBe(
    true,
  );
});

it('keeps the ink of a voicing mark out of the following IPAPGothic kana cell', async () => {
  const face = parseTrueTypeFont(new Uint8Array(await readFile('/usr/share/fonts/opentype/ipafont-gothic/ipagp.ttf')));
  const [plain, accented] = await Promise.all([accentRaster('アア', face), accentRaster('ア\u3099ア', face)]);
  const cellEnd = Math.ceil(accentX + face.textWidth('ア', accentSize));
  const following = (_: number, index: number): boolean => index % rasterWidth >= cellEnd;
  expect(accented.some((value, index) => value < 200 && plain[index] === 255 && index % rasterWidth < cellEnd)).toBe(true);
  expect(accented.filter(following)).toStrictEqual(plain.filter(following));
});
