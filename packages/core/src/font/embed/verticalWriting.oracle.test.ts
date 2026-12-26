import type { LoadedDocument } from '../../document/loadDocument.ts';
import type { PdfObject } from '../../object/pdfObject.ts';
import type { OpenTypeFont } from '../fontFile/parseOpenTypeFont.ts';
import type { GlyphCluster } from './glyphRun.ts';

import { mkdtempDisposable, readFile, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { runChecked, runText, runTool } from '../../../../../scripts/readerOracle.ts';
import { loadDocument } from '../../document/loadDocument.ts';
import { createDocument } from '../../document/pdfDocument.ts';
import { rect } from '../../document/rect.ts';
import { entry, objectText, pageContent, pageResource, resolved } from '../../document/testing/inspectSaved.ts';
import { VerticalTextError } from '../../error/unsupportedFeatureError.ts';
import { extractText } from '../../inspect/text/extractText.ts';
import { pt } from '../../length/length.ts';
import { pdfName } from '../../object/pdfObject.ts';
import { syntheticCff } from '../../testing/syntheticCff.ts';
import { parseOpenTypeFont } from '../fontFile/parseOpenTypeFont.ts';
import { verticalCffOptions } from '../testing/verticalFontFixture.ts';

import { embedFont } from './embedFont.ts';

// The devcontainer and the CI oracle job install fonts-ipafont-gothic, whose IPAGothic has TrueType outlines, and fonts-noto-cjk, whose Noto Sans CJK JP is a CID-keyed CFF face of a collection.
const fontNamed = async (postScriptName: string): Promise<OpenTypeFont> => {
  const files = (await runText('fc-list', [`:postscriptname=${postScriptName}`, 'file'])).split('\n').flatMap(line => {
    const file = /^(.+):\s*$/u.exec(line)?.[1];
    return file === undefined ? [] : [file];
  });
  const file = [...new Set(await Promise.all(files.map(async listed => realpath(listed))))].toSorted()[0];
  if (file === undefined) {
    throw new Error(`fontconfig lists no font named ${postScriptName}; the devcontainer and the CI oracle job install fonts-ipafont-gothic and fonts-noto-cjk`);
  }
  return parseOpenTypeFont(new Uint8Array(await readFile(file)), { face: postScriptName, copyInput: false });
};

// The columns include punctuation with vertical alternates and punctuation drawn with its ordinary glyph, including characters with Vertical_Orientation Tu or Tr.
// Noto Sans CJK JP's column also includes the two-em kana repeat mark 〱 early enough for its different advance to move the glyphs after it.
const FACES = [
  { name: 'IPAGothic', text: '「縦書き」のテスト、ァゃー（PDF2026）。Ｑ２ｇas漢字！？：；“”' },
  { name: 'NotoSansCJKjp-Regular', text: '「縦書き」とき〱テスト、ァゃー（PDF2026）。Ｑ２ｇas漢字！？：；“”' },
] as const;

const fonts = await Promise.all(FACES.map(async face => fontNamed(face.name)));

// Text space is 10 units to the em, so every advance of the columns below is 10 or 20 points, and at 144 dpi a whole 20 or 40 device pixels.
// Without antialiasing a renderer snaps a glyph's origin to a grid of device pixels or fractions of one, so an origin on or next to a grid line can land on either side when the vertical page and the reference compute it in different arithmetic, which moves the glyph by a pixel; the start keeps every origin of these columns at least 1/125 pixel from a multiple of 1/8 pixel, which the raster test checks.
const SIZE = 10;
const START = [100.984, 420.975] as const;
const PAGE_HEIGHT = 440;
const MEDIA_BOX = rect(pt(0), pt(0), pt(200), pt(PAGE_HEIGHT));
const DPI = 144;

type Method = 'show' | 'drawGlyphs';
type Point = readonly [number, number];

// The OpenType script tag of the Unicode Script of each character; a character of the Common script, such as punctuation and digits, takes kana.
const scriptOf = (character: string): string => (/\p{Script=Han}/u.test(character) ? 'hani' : /\p{Script=Latin}/u.test(character) ? 'latn' : 'kana');

// The glyph the font maps the character to, and that glyph's vertical alternate, as the font gives them.
const cmapGlyph = (font: OpenTypeFont, character: string): number => font.glyphId(character.codePointAt(0) ?? 0);
const alternateOf = (font: OpenTypeFont, character: string): number => font.verticalAlternate(cmapGlyph(font, character), { script: scriptOf(character) });

const advanceHeight = (font: OpenTypeFont, glyph: number): number => {
  const metrics = font.verticalMetrics(glyph);
  if (metrics === undefined) {
    throw new Error(`glyph ${String(glyph)} has no vertical metrics`);
  }
  return metrics.advanceHeight;
};

// One cluster for each character, drawing its vertical alternate and advancing down by its advance height.
const clusters = (font: OpenTypeFont, text: string): Array<GlyphCluster> =>
  Array.from(text, character => {
    const glyphId = alternateOf(font, character);
    return { text: character, glyphs: [{ glyphId, xAdvance: 0, yAdvance: -advanceHeight(font, glyphId), xOffset: 0, yOffset: 0 }] };
  });

const verticalPage = (font: OpenTypeFont, text: string, method: Method): Uint8Array => {
  const document = createDocument();
  const handle = embedFont(document, font, { writingMode: 'vertical' });
  document.addPage({ mediaBox: MEDIA_BOX }).draw(content => {
    content.text(writer => {
      if (method === 'show') {
        writer.font(handle, SIZE);
        writer.matrix(1, 0, 0, 1, ...START);
        writer.show(text);
      } else {
        writer.drawGlyphs(handle, clusters(font, text), { size: SIZE, matrix: [1, 0, 0, 1, ...START] });
      }
    });
  });
  return document.save().toBytes();
};

// The same glyphs drawn horizontally, each on its own with its horizontal origin at `origins[index]`.
const referencePage = (font: OpenTypeFont, text: string, origins: ReadonlyArray<Point>): Uint8Array => {
  const document = createDocument();
  const handle = embedFont(document, font);
  document.addPage({ mediaBox: MEDIA_BOX }).draw(content => {
    content.text(writer => {
      for (const [index, character] of Array.from(text).entries()) {
        const [x, y] = origins[index] ?? [0, 0];
        writer.drawGlyphs(
          handle,
          [{ text: character, glyphs: [{ glyphId: alternateOf(font, character), xAdvance: 0, yAdvance: 0, xOffset: 0, yOffset: 0 }] }],
          {
            size: SIZE,
            matrix: [1, 0, 0, 1, x, y],
          },
        );
      }
    });
  });
  return document.save().toBytes();
};

const blankPage = (): Uint8Array => {
  const document = createDocument();
  document.addPage({ mediaBox: MEDIA_BOX });
  return document.save().toBytes();
};

const numberOf = (value: PdfObject | undefined): number => {
  if (value?.kind === 'integer') {
    return value.value;
  }
  if (value?.kind === 'real') {
    return typeof value.value === 'number' ? value.value : Number(value.value.numerator) / Number(value.value.denominator);
  }
  throw new Error(`${value === undefined ? 'nothing' : objectText(value)} is not a number`);
};

const itemsOf = (value: PdfObject): ReadonlyArray<PdfObject> => {
  if (value.kind !== 'array') {
    throw new Error(`${objectText(value)} is not an array`);
  }
  return value.items;
};

const optionalEntry = (document: LoadedDocument, value: PdfObject, key: string): PdfObject | undefined =>
  value.kind === 'dictionary' && value.entries.get(pdfName(key).bytes) !== undefined ? entry(document, value, key) : undefined;

// ISO 32000-1:2008, 9.7.4.3: W lists `c [w1 w2 …]` or `cfirst clast w`, and W2 lists `c [w1y vx vy w1y vx vy …]` or `cfirst clast w1y vx vy`; each value is one number per CID or a run of them.
const perCid = (array: ReadonlyArray<PdfObject>, size: number): Map<number, ReadonlyArray<number>> => {
  const values = new Map<number, ReadonlyArray<number>>();
  let index = 0;
  while (index < array.length) {
    const first = numberOf(array[index]);
    const next = array[index + 1];
    if (next?.kind === 'array') {
      for (let offset = 0; offset < next.items.length / size; offset++) {
        values.set(first + offset, next.items.slice(size * offset, size * offset + size).map(numberOf));
      }
      index += 2;
    } else {
      const last = numberOf(next);
      const value = array.slice(index + 2, index + 2 + size).map(numberOf);
      for (let cid = first; cid <= last; cid++) {
        values.set(cid, value);
      }
      index += 2 + size;
    }
  }
  return values;
};

interface CidMetrics {
  /** The horizontal displacement w0. */
  readonly w0: number;
  /** The vertical displacement w1y. */
  readonly w1: number;
  /** The position vector, from the horizontal origin to the vertical one. */
  readonly v: Point;
}

// The metrics of each CID as a reader of the saved file takes them from the vertical Type 0 font's CIDFont, in glyph space, 1000 units to the em: W and DW give w0; W2 gives w1y, vx and vy, and DW2 gives vy and w1y with vx half of w0 (ISO 32000-1:2008, 9.7.4.3).
const readerMetrics = (document: LoadedDocument): ((cid: number) => CidMetrics) => {
  const type0 = pageResource(document, 0, 'Font', 'F1');
  expect(objectText(entry(document, type0, 'Encoding'))).toBe('/Identity-V');
  const cidFont = resolved(document, itemsOf(entry(document, type0, 'DescendantFonts'))[0]);
  const dw = optionalEntry(document, cidFont, 'DW');
  const w = optionalEntry(document, cidFont, 'W');
  const dw2 = optionalEntry(document, cidFont, 'DW2');
  const w2 = optionalEntry(document, cidFont, 'W2');
  const defaultWidth = dw === undefined ? 1000 : numberOf(dw);
  const [defaultVy, defaultW1] = dw2 === undefined ? [880, -1000] : itemsOf(dw2).map(numberOf);
  const widths = w === undefined ? new Map<number, ReadonlyArray<number>>() : perCid(itemsOf(w), 1);
  const verticals = w2 === undefined ? new Map<number, ReadonlyArray<number>>() : perCid(itemsOf(w2), 3);
  return (cid: number): CidMetrics => {
    const w0 = widths.get(cid)?.[0] ?? defaultWidth;
    const [w1 = defaultW1 ?? -1000, vx = w0 / 2, vy = defaultVy ?? 880] = verticals.get(cid) ?? [];
    return { w0, w1, v: [vx, vy] };
  };
};

interface Placement {
  /** Where a reader puts the glyph's vertical origin: the current point. */
  readonly vertical: Point;
  /** Where it puts the glyph's horizontal origin: the vertical origin less the position vector. */
  readonly horizontal: Point;
}

// The placement of each glyph of the page as a reader of the saved file computes it from its content and its CIDFont's metrics, for the content these pages hold: Tf, translation-only Tm, two-byte Tj strings and a Tc of 0.
// ISO 32000-1:2008, 9.4.4: in writing mode 1 a glyph displaces the current point by w1y times the font size; 9.7.4.3: the glyph's horizontal origin is the vertical origin less its position vector.
const readerPlacements = (bytes: Uint8Array): Array<Placement> => {
  const document = loadDocument(bytes);
  const metrics = readerMetrics(document);
  const placements: Array<Placement> = [];
  let size = 0;
  let point: Point = [0, 0];
  for (const match of pageContent(document, 0).matchAll(/\/F1 (\S+) Tf|(\S+) (\S+) (\S+) (\S+) (\S+) (\S+) Tm|<([0-9A-F]*)> Tj|(\S+) Tc/gu)) {
    const [, fontSize, a, b, c, d, e, f, codes, spacing] = match;
    if (fontSize !== undefined) {
      size = Number(fontSize);
    } else if (codes !== undefined) {
      for (let offset = 0; offset < codes.length; offset += 4) {
        const { w1, v } = metrics(Number.parseInt(codes.slice(offset, offset + 4), 16));
        placements.push({ vertical: point, horizontal: [point[0] - (v[0] * size) / 1000, point[1] - (v[1] * size) / 1000] });
        point = [point[0], point[1] + (w1 * size) / 1000];
      }
    } else if (spacing !== undefined) {
      expect(Number(spacing)).toBe(0);
    } else {
      expect([a, b, c, d].map(Number)).toStrictEqual([1, 0, 0, 1]);
      point = [Number(e), Number(f)];
    }
  }
  return placements;
};

// The horizontal origins the font's own metrics give each glyph: for drawGlyphs the positions the caller passed, the start plus the advances before the glyph; for show the vertical origin, the start less the advance heights before the glyph, less the position vector of half the advance width across and the vmtx vertical origin up.
const fontOrigins = (font: OpenTypeFont, text: string, method: Method): Array<Point> => {
  const scale = SIZE / font.unitsPerEm;
  let y: number = START[1];
  return Array.from(text, character => {
    const glyph = alternateOf(font, character);
    const origin: Point =
      method === 'drawGlyphs' ? [START[0], y] : [START[0] - (font.advanceWidth(glyph) / 2) * scale, y - (font.verticalMetrics(glyph)?.originY ?? 0) * scale];
    y -= advanceHeight(font, glyph) * scale;
    return origin;
  });
};

const withFile = async <T>(bytes: Uint8Array, use: (file: string, directory: string) => Promise<T>): Promise<T> => {
  await using directory = await mkdtempDisposable(path.join(tmpdir(), 'pdfwright-vertical-'));
  const file = path.join(directory.path, 'page.pdf');
  await writeFile(file, bytes);
  return await use(file, directory.path);
};

// Ghostscript exits 0 when it rejects an embedded font and draws another in its place; only its messages, which -q would hide, tell.
const GHOSTSCRIPT_PROBLEMS = /substitut|invalid|error|can't find|repair/iu;

type Renderer = 'ghostscript' | 'mupdf' | 'poppler';

// Grayscale rasters with antialiasing off in every renderer, so that a difference in position far below a pixel cannot change an edge pixel's coverage, and the lines of Ghostscript's output that name a problem.
const renders = async (bytes: Uint8Array): Promise<{ readonly rasters: Record<Renderer, Uint8Array>; readonly ghostscriptProblems: Array<string> }> =>
  withFile(bytes, async (file, directory) => {
    const raster = path.join(directory, 'ghostscript.pgm');
    const [ghostscript, mupdf, poppler] = await Promise.all([
      runTool('gs', [
        '-dSAFER',
        '-dNOPAUSE',
        '-dBATCH',
        '-sDEVICE=pgmraw',
        `-r${String(DPI)}`,
        '-dTextAlphaBits=1',
        '-dGraphicsAlphaBits=1',
        `-sOutputFile=${raster}`,
        file,
      ]),
      runChecked('mutool', ['draw', '-q', '-r', String(DPI), '-A', '0', '-c', 'gray', '-F', 'pgm', '-o', '-', file]),
      runChecked('pdftoppm', ['-r', String(DPI), '-gray', '-aa', 'no', '-aaVector', 'no', '-singlefile', file]),
    ]);
    expect(ghostscript.code).toBe(0);
    return {
      rasters: { ghostscript: new Uint8Array(await readFile(raster)), mupdf: mupdf.stdout, poppler: poppler.stdout },
      ghostscriptProblems: ghostscript.output.split('\n').filter(line => GHOSTSCRIPT_PROBLEMS.test(line)),
    };
  });

// The number of bytes in which two rasters of one renderer differ; rasters of different sizes differ everywhere.
const differing = (left: Uint8Array, right: Uint8Array): number =>
  left.length === right.length ? left.reduce((count, byte, index) => count + (byte === right[index] ? 0 : 1), 0) : Math.max(left.length, right.length);

const perRenderer = <T>(compute: (renderer: Renderer) => T): Record<Renderer, T> => ({
  ghostscript: compute('ghostscript'),
  mupdf: compute('mupdf'),
  poppler: compute('poppler'),
});

const unspaced = (text: string): string => text.replaceAll(/\s/gu, '');

const largest = (values: ReadonlyArray<number>): number => values.reduce((most, value) => Math.max(most, value), 0);

// The least distance, in device pixels, from any origin of the placements to a multiple of 1/8 pixel.
const gridMargin = (placements: ReadonlyArray<Placement>): number =>
  placements
    .flatMap(placement => [placement.horizontal, placement.vertical])
    .flatMap(([x, y]) => [(x * DPI) / 72, ((PAGE_HEIGHT - y) * DPI) / 72])
    .reduce((least, pixel) => {
      const eighths = pixel * 8;
      return Math.min(least, Math.abs(eighths - Math.round(eighths)) / 8);
    }, Number.POSITIVE_INFINITY);

const blank = await renders(blankPage());

it('renders CFF glyphs without VORG at the origins given by their top edges and bearings', async () => {
  const font = parseOpenTypeFont(syntheticCff(verticalCffOptions));
  const [vertical, reference] = await Promise.all([
    renders(verticalPage(font, 'AB', 'show')),
    renders(
      referencePage(font, 'AB', [
        [START[0] - 3, START[1] - 6],
        [START[0] - 4, START[1] - 17],
      ]),
    ),
  ]);
  expect([vertical.ghostscriptProblems, reference.ghostscriptProblems]).toStrictEqual([[], []]);
  expect(perRenderer(renderer => differing(vertical.rasters[renderer], reference.rasters[renderer]))).toStrictEqual({
    ghostscript: 0,
    mupdf: 0,
    poppler: 0,
  });
  expect(perRenderer(renderer => differing(vertical.rasters[renderer], blank.rasters[renderer]) > 0)).toStrictEqual({
    ghostscript: true,
    mupdf: true,
    poppler: true,
  });
});

describe.each(FACES.map((face, index) => [face.name, face.text, index] as const))(
  'vertical writing in %s against Ghostscript, MuPDF and Poppler',
  (_, text, index) => {
    const font = fonts[index];
    if (font === undefined) {
      throw new Error('the face was not read');
    }

    describe.each(['show', 'drawGlyphs'] as const)('with %s', method => {
      const bytes = verticalPage(font, text, method);
      const placements = readerPlacements(bytes);
      const horizontal = placements.map(placement => placement.horizontal);

      // Tolerance: 0.0001 pt, since the file writes reals at five fraction digits; the rasters below allow none.
      it("places each glyph's horizontal origin, as a reader computes it from the saved file, where the font's metrics put it", () => {
        const expected = fontOrigins(font, text, method);
        expect(placements).toHaveLength(expected.length);
        expect(
          largest(
            horizontal.flatMap(([x, y], glyph) => [Math.abs(x - (expected[glyph]?.[0] ?? Number.NaN)), Math.abs(y - (expected[glyph]?.[1] ?? Number.NaN))]),
          ),
        ).toBeLessThan(1e-4);
      });

      it('reports each glyph in writing mode 1 at the vertical origin a reader computes, with its source character as text', () => {
        expect(
          extractText(loadDocument(bytes), 0).glyphs.map(glyph => ({
            text: glyph.text,
            writingMode: glyph.writingMode,
            origin: glyph.origin.map(value => Number(value.toFixed(6))),
          })),
        ).toStrictEqual(
          Array.from(text, (character, glyph) => ({
            text: character,
            writingMode: 1,
            origin: (placements[glyph]?.vertical ?? []).map(value => Number(value.toFixed(6))),
          })),
        );
      });

      // Tolerance: none; every raster must equal the reference's byte for byte.
      it('renders the vertical page as the vertical alternates drawn horizontally at the horizontal origins a reader computes for show and the caller passed for drawGlyphs, with no Ghostscript font message', async () => {
        expect(gridMargin(placements)).toBeGreaterThan(1 / 125);
        const [vertical, reference] = await Promise.all([
          renders(bytes),
          renders(referencePage(font, text, method === 'drawGlyphs' ? fontOrigins(font, text, method) : horizontal)),
        ]);
        expect([vertical.ghostscriptProblems, reference.ghostscriptProblems]).toStrictEqual([[], []]);
        expect(perRenderer(renderer => differing(vertical.rasters[renderer], reference.rasters[renderer]))).toStrictEqual({
          ghostscript: 0,
          mupdf: 0,
          poppler: 0,
        });
        // The text paints something in every renderer, so equal rasters are not two blank pages.
        expect(perRenderer(renderer => differing(vertical.rasters[renderer], blank.rasters[renderer]) > 0)).toStrictEqual({
          ghostscript: true,
          mupdf: true,
          poppler: true,
        });
      });

      it('extracts the characters in order with pdftotext and MuPDF', async () => {
        const [poppler, mupdf] = await withFile(bytes, async file =>
          Promise.all([runText('pdftotext', [file, '-']), runText('mutool', ['draw', '-q', '-F', 'txt', '-o', '-', file])]),
        );
        expect([unspaced(poppler), unspaced(mupdf)]).toStrictEqual([text, text]);
      });
    });
  },
);

describe('vertical show in IPAGothic', () => {
  it('substitutes the vertical forms of the brackets, small kana, long vowel mark, 、。, and curly quotes with the default language system', () => {
    const font = fonts[0];
    const text = FACES[0].text;
    if (font === undefined) {
      throw new Error('the face was not read');
    }
    const glyphs = extractText(loadDocument(verticalPage(font, text, 'show')), 0).glyphs.map(glyph => glyph.gid);
    expect(glyphs).toStrictEqual(Array.from(text, character => alternateOf(font, character)));
    expect(Array.from(text).filter((character, glyph) => glyphs[glyph] !== cmapGlyph(font, character))).toStrictEqual([
      '「',
      '」',
      '、',
      'ァ',
      'ゃ',
      'ー',
      '（',
      '）',
      '。',
      '“',
      '”',
    ]);
  });
});

describe('vertical show in WenQuanYi Zen Hei', () => {
  it('refuses 、 and 。, whose Vertical_Orientation is Tu, since the font has vertical metrics and no vert feature', async () => {
    const font = await fontNamed('WenQuanYiZenHei');
    const document = createDocument();
    const vertical = embedFont(document, font, { writingMode: 'vertical' });
    document.addPage({ mediaBox: MEDIA_BOX }).draw(content => {
      content.text(text => {
        text.font(vertical, SIZE);
        for (const [shown, codePoint] of [
          ['縦、', 0x30_01],
          ['縦。', 0x30_02],
        ] as const) {
          expect(() => {
            text.show(shown);
          }).toThrow(VerticalTextError);
          expect(() => {
            text.show(shown);
          }).toThrow(expect.objectContaining({ reason: 'vertical-text-form', codePoint, index: 1 }));
        }
        text.show('縦書');
      });
    });
    expect(extractText(loadDocument(document.save().toBytes()), 0).glyphs.map(glyph => [glyph.text, glyph.writingMode])).toStrictEqual([
      ['縦', 1],
      ['書', 1],
    ]);
  });
});
