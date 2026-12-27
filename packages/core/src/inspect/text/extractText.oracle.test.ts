import type { Plate, TiffData } from '../../../../../scripts/plateOracle.ts';
import type { TestObject } from '../../testing/pdfBuilder.ts';
import type { TestPage } from '../../testing/textPdf.ts';
import type { PageGlyph } from './extractText.ts';

import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { env } from 'node:process';

import { describe, expect, it } from 'vitest';

import { parsePam, parseTiff, readPlate, renderPlates, sampleIndex } from '../../../../../scripts/plateOracle.ts';
import { runChecked, runTool } from '../../../../../scripts/readerOracle.ts';
import { loadDocument } from '../../document/loadDocument.ts';
import { readTrueTypeCmap } from '../../font/trueType/cmapTable.ts';
import { buildPdf, latin1Text, streamBody } from '../../testing/pdfBuilder.ts';
import { syntheticTrueType } from '../../testing/syntheticTrueType.ts';
import { textPdfBytes } from '../../testing/textPdf.ts';

import { extractText } from './extractText.ts';

const CORPUS = path.join(import.meta.dirname, '../../../test/corpus');

// The pages textPdf builds are 600 by 800 points, and both readers report positions from the top-left corner.
const PAGE_HEIGHT = 800;
const PAGE_WIDTH = 600;

// The tolerances of the cross-check: origins agree closely; box edges along the baseline closely; vertical extents loosely, since MuPDF takes them from the font program and poppler from the descriptor.
const ORIGIN_TOLERANCE = 0.01;
const EDGE_TOLERANCE = 0.05;
const EXTENT_FRACTION = 0.25;

// Glyph 1 is a full-width box for U+0041, glyph 2 a half-width box reaching below the baseline for U+0042, glyph 3 another full-width box for U+0043, glyph 4 an empty space.
const full = { advance: 1000, box: [100, 0, 900, 700] } as const;
const half = { advance: 500, box: [50, -100, 450, 600] } as const;
const PROGRAM = syntheticTrueType({
  name: 'Test',
  glyphs: [{ advance: 1000 }, full, half, full, { advance: 250 }],
  characters: [
    [0x41, 1],
    [0x42, 2],
    [0x43, 3],
    [0x20, 4],
  ],
});

const SIMPLE_WIDTHS = [250, ...Array.from({ length: 32 }, () => 0), 1000, 500, 1000].join(' ');

const FONTS: ReadonlyArray<TestObject> = [
  { number: 105, body: '<</Type/Font/Subtype/Type0/BaseFont/AAAAAA+Test/Encoding/Identity-H/DescendantFonts[106 0 R]/ToUnicode 107 0 R>>' },
  { number: 108, body: '<</Type/Font/Subtype/Type0/BaseFont/AAAAAA+Test/Encoding/Identity-V/DescendantFonts[106 0 R]/ToUnicode 107 0 R>>' },
  { number: 109, body: '<</Type/Font/Subtype/Type0/BaseFont/AAAAAA+Test/Encoding/Identity-V/DescendantFonts[110 0 R]/ToUnicode 107 0 R>>' },
  {
    number: 106,
    body: '<</Type/Font/Subtype/CIDFontType2/BaseFont/AAAAAA+Test/CIDSystemInfo<</Registry(Adobe)/Ordering(Identity)/Supplement 0>>/W[1[1000 500 1000]]/FontDescriptor 111 0 R>>',
  },
  {
    number: 110,
    body: '<</Type/Font/Subtype/CIDFontType2/BaseFont/AAAAAA+Test/CIDSystemInfo<</Registry(Adobe)/Ordering(Identity)/Supplement 0>>/W[1[1000 500 1000]]/W2[1[-900 500 700] 2 3 -1200 250 950]/FontDescriptor 111 0 R>>',
  },
  {
    number: 107,
    body: streamBody(
      '',
      'begincmap 1 begincodespacerange <0000> <FFFF> endcodespacerange 3 beginbfchar <0001> <0041> <0002> <0042> <0003> <0043> endbfchar endcmap',
    ),
  },
  {
    number: 111,
    body: '<</Type/FontDescriptor/FontName/AAAAAA+Test/Flags 4/FontBBox[0 -200 1000 800]/ItalicAngle 0/Ascent 800/Descent -200/CapHeight 700/StemV 80/FontFile2 112 0 R>>',
  },
  { number: 112, body: streamBody('', latin1Text(PROGRAM)) },
  {
    number: 113,
    body: `<</Type/Font/Subtype/TrueType/BaseFont/AAAAAA+Test/FirstChar 32/LastChar 67/Widths[${SIMPLE_WIDTHS}]/Encoding/WinAnsiEncoding/FontDescriptor 114 0 R>>`,
  },
  {
    number: 114,
    body: '<</Type/FontDescriptor/FontName/AAAAAA+Test/Flags 32/FontBBox[0 -200 1000 800]/ItalicAngle 0/Ascent 800/Descent -200/CapHeight 700/StemV 80/FontFile2 112 0 R>>',
  },
];

const RESOURCES = '/Font<</H 105 0 R/V 108 0 R/W 109 0 R/S 113 0 R>>';

// One line per BT block, top to bottom, so that both readers keep content order.
const UPRIGHT: TestPage = {
  resources: RESOURCES,
  content: [
    'BT /H 20 Tf 100 750 Td <000100020003> Tj ET',
    'BT /H 20 Tf 2 Tc 50 Tz 100 700 Td [<0001> -300 <0002> 250 <0003>] TJ ET',
    'BT /S 12 Tf 5 Tw 100 650 Td (A BC) Tj ET',
    'BT /H 16 Tf 3 Ts 100 600 Td <00030002> Tj ET',
    'q 1.5 0 0 1.5 20 0 cm BT /H 10 Tf 60 360 Td <00010002> Tj ET Q',
    'BT /S 12 Tf 14 TL 100 500 Td (AB) Tj T* (CA) Tj 1 2 (BC) " ET',
  ].join('\n'),
};

// Rotated and flipped text, whose origins alone are compared.
const TURNED: TestPage = {
  resources: RESOURCES,
  content: 'BT /H 12 Tf 0 1 -1 0 300 300 Tm <00010002> Tj ET 1 0 0 -1 0 800 cm BT /H 12 Tf 1 0 0 -1 100 100 Tm <00030001> Tj ET',
};

interface Char {
  readonly x: number;
  readonly y: number;
  /** The quad's left and right edges. */
  readonly left: number;
  readonly right: number;
  readonly c: string;
}

const attribute = (element: string, name: string): string => new RegExp(`\\s${name}="([^"]*)"`, 'u').exec(element)?.[1] ?? '';

const ENTITIES: ReadonlyMap<string, string> = new Map([
  ['amp', '&'],
  ['lt', '<'],
  ['gt', '>'],
  ['quot', '"'],
  ['apos', "'"],
]);

// XML character references and the five predefined entities.
const unescapeXml = (text: string): string =>
  text.replaceAll(/&(#x[\da-f]+|#\d+|amp|lt|gt|quot|apos);/giu, (_, reference: string) => {
    if (reference.startsWith('#x') || reference.startsWith('#X')) {
      return String.fromCodePoint(Number.parseInt(reference.slice(2), 16));
    }
    if (reference.startsWith('#')) {
      return String.fromCodePoint(Number(reference.slice(1)));
    }
    return ENTITIES.get(reference) ?? '';
  });

// mutool draw -F stext: one char element per glyph, with its origin as x and y and its quad; chars MuPDF adds between words carry flag 4 and are skipped.
const mupdfChars = (xml: string, page: number): Array<Char> => {
  const pages = xml.split('<page ').slice(1);
  return (pages[page] ?? '')
    .matchAll(/<char [^>]*\/>/gu)
    .map(([element]) => element)
    .filter(element => Math.floor(Number(attribute(element, 'flags')) / 4) % 2 === 0)
    .map(element => {
      const quad = attribute(element, 'quad').split(' ').map(Number);
      const xs = [quad[0] ?? 0, quad[2] ?? 0, quad[4] ?? 0, quad[6] ?? 0];
      return {
        x: Number(attribute(element, 'x')),
        y: Number(attribute(element, 'y')),
        left: Math.min(...xs),
        right: Math.max(...xs),
        c: unescapeXml(attribute(element, 'c')),
      };
    })
    .toArray();
};

interface Word {
  readonly xMin: number;
  readonly yMin: number;
  readonly xMax: number;
  readonly yMax: number;
  readonly text: string;
}

// pdftotext -bbox: one word element per word with its box.
const popplerWords = (html: string, page: number): Array<Word> => {
  const pages = html.split('<page ').slice(1);
  return [...(pages[page] ?? '').matchAll(/<word ([^>]*)>([^<]*)<\/word>/gu)].map(([, attributes = '', text = '']) => ({
    xMin: Number(attribute(` ${attributes}`, 'xMin')),
    yMin: Number(attribute(` ${attributes}`, 'yMin')),
    xMax: Number(attribute(` ${attributes}`, 'xMax')),
    yMax: Number(attribute(` ${attributes}`, 'yMax')),
    text: unescapeXml(text),
  }));
};

const xs = (glyph: PageGlyph): Array<number> => [glyph.quad[0], glyph.quad[2], glyph.quad[4], glyph.quad[6]];
const ys = (glyph: PageGlyph): Array<number> => [glyph.quad[1], glyph.quad[3], glyph.quad[5], glyph.quad[7]].map(y => PAGE_HEIGHT - y);

const near = (a: number, b: number, tolerance: number): boolean => Math.abs(a - b) <= tolerance;

// Each glyph against the MuPDF char at the same position in content order: its origin, its text, and, for upright text, its box's left and right edges.
const mupdfDifferences = (glyphs: ReadonlyArray<PageGlyph>, chars: ReadonlyArray<Char>, edges: boolean): Array<string> => {
  if (glyphs.length !== chars.length) {
    return [`${String(glyphs.length)} glyphs against ${String(chars.length)} MuPDF chars`];
  }
  return glyphs.flatMap((glyph, index) => {
    const char = chars[index];
    if (char === undefined) {
      return [];
    }
    const [x, y] = [glyph.origin[0], PAGE_HEIGHT - glyph.origin[1]];
    const problems = [
      near(x, char.x, ORIGIN_TOLERANCE) && near(y, char.y, ORIGIN_TOLERANCE)
        ? ''
        : `origin (${String(x)}, ${String(y)}) against (${String(char.x)}, ${String(char.y)})`,
      glyph.text === char.c ? '' : `text ${String(glyph.text)} against ${char.c}`,
      !edges || (near(Math.min(...xs(glyph)), char.left, EDGE_TOLERANCE) && near(Math.max(...xs(glyph)), char.right, EDGE_TOLERANCE))
        ? ''
        : `edges ${String(Math.min(...xs(glyph)))}–${String(Math.max(...xs(glyph)))} against ${String(char.left)}–${String(char.right)}`,
    ];
    return problems
      .values()
      .filter(problem => problem !== '')
      .map(problem => `glyph ${String(index)}: ${problem}`)
      .toArray();
  });
};

// Each poppler word against the glyphs whose text makes it up, in order: its left and right edges closely, its top and bottom within a quarter of the font size.
const popplerDifferences = (glyphs: ReadonlyArray<PageGlyph>, words: ReadonlyArray<Word>): Array<string> => {
  const shown = glyphs.filter(glyph => glyph.text !== null && glyph.text.trim() !== '');
  let next = 0;
  return words.flatMap(word => {
    const part: Array<PageGlyph> = [];
    while (part.map(glyph => glyph.text).join('').length < word.text.length && next < shown.length) {
      const glyph = shown[next++];
      if (glyph !== undefined) {
        part.push(glyph);
      }
    }
    const [first] = part;
    const last = part.at(-1);
    if (first === undefined || last === undefined || part.map(glyph => glyph.text).join('') !== word.text) {
      return [`word ${word.text} has no glyphs`];
    }
    const size = first.fontSize * EXTENT_FRACTION;
    const top = Math.min(...part.flatMap(glyph => ys(glyph)));
    const bottom = Math.max(...part.flatMap(glyph => ys(glyph)));
    const edges = near(Math.min(...xs(first)), word.xMin, EDGE_TOLERANCE) && near(Math.max(...xs(last)), word.xMax, EDGE_TOLERANCE);
    const extent = near(top, word.yMin, size) && near(bottom, word.yMax, size);
    return edges && extent
      ? []
      : [`word ${word.text}: box ${JSON.stringify([Math.min(...xs(first)), top, Math.max(...xs(last)), bottom])} against ${JSON.stringify(word)}`];
  });
};

const withFile = async <T>(bytes: Uint8Array, use: (file: string) => Promise<T>): Promise<T> => {
  const directory = await mkdtemp(path.join(tmpdir(), 'pdfwright-text-'));
  try {
    const file = path.join(directory, 'text.pdf');
    await writeFile(file, bytes);
    return await use(file);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
};

// Ghostscript's bbox device: the bounds of the page's ink in default user space.
const inkBounds = async (file: string): Promise<ReadonlyArray<number>> => {
  const { output } = await runTool('gs', ['-q', '-dNOPAUSE', '-dBATCH', '-dSAFER', '-sDEVICE=bbox', file]);
  return (/%%HiResBoundingBox: (\S+) (\S+) (\S+) (\S+)/u.exec(output)?.slice(1) ?? []).map(Number);
};

const INK_TOLERANCE = 0.01;

// How far the ink Ghostscript's bbox device reports may lie from the outline's own edge: its high-resolution bounds are rounded outward to its raster.
const RASTER_TOLERANCE = 0.02;

// The gaps between a glyph's box and its ink, as [left, bottom, right, top].
const gapsOf = (ink: ReadonlyArray<number>, box: ReadonlyArray<number>): Array<number> => {
  const [left = Number.NaN, bottom = Number.NaN, right = Number.NaN, top = Number.NaN] = ink;
  const [boxLeft = 0, boxBottom = 0, boxRight = 0, boxTop = 0] = box;
  return [left - boxLeft, bottom - boxBottom, boxRight - right, boxTop - top];
};

// Whether the ink of a page showing one glyph lies inside that glyph's box, with both for the report.
const inkInsideBox = async (
  content: string,
): Promise<{ readonly inside: boolean; readonly ink: ReadonlyArray<number>; readonly box: ReadonlyArray<number> }> => {
  const bytes = textPdfBytes({ pages: [{ resources: RESOURCES, content }], objects: FONTS });
  const [glyph] = extractText(loadDocument(bytes), 0).glyphs;
  if (glyph === undefined) {
    return { inside: false, ink: [], box: [] };
  }
  const box = [
    Math.min(...xs(glyph)),
    Math.min(glyph.quad[1], glyph.quad[3], glyph.quad[5], glyph.quad[7]),
    Math.max(...xs(glyph)),
    Math.max(glyph.quad[1], glyph.quad[3], glyph.quad[5], glyph.quad[7]),
  ];
  const ink = await withFile(bytes, inkBounds);
  const [left = Number.NaN, bottom = Number.NaN, right = Number.NaN, top = Number.NaN] = ink;
  const [boxLeft = 0, boxBottom = 0, boxRight = 0, boxTop = 0] = box;
  const inside = left >= boxLeft - INK_TOLERANCE && right <= boxRight + INK_TOLERANCE && bottom >= boxBottom - INK_TOLERANCE && top <= boxTop + INK_TOLERANCE;
  return { inside, ink, box };
};

const hexCid = (value: number): string => value.toString(16).padStart(4, '0').toUpperCase();

const realVerticalCids = (program: Uint8Array): readonly [number, number] => {
  const reading = readTrueTypeCmap(program);
  if (reading.kind !== 'cmap') {
    throw new Error('IPAGothic has no readable Unicode cmap');
  }
  const first = reading.cmap.glyph(0x4e_00);
  const second = reading.cmap.glyph(0x4e_8c);
  if (first === undefined || second === undefined) {
    throw new Error('IPAGothic lacks the test glyphs');
  }
  return [first, second];
};

const realVerticalPdf = (program: Uint8Array, cids: readonly [number, number], content: string): Uint8Array => {
  const [first, second] = cids;
  const unicode = `begincmap 1 begincodespacerange <0000> <FFFF> endcodespacerange 2 beginbfchar <${hexCid(first)}> <4E00> <${hexCid(second)}> <4E8C> endbfchar endcmap`;
  return buildPdf([
    {
      xref: 'classic',
      objects: [
        { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
        { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
        { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 600 800]/Resources<</Font<</V 5 0 R>>>>/Contents 4 0 R>>' },
        { number: 4, body: streamBody('', content) },
        { number: 5, body: '<</Type/Font/Subtype/Type0/BaseFont/IPAGothic/Encoding/Identity-V/DescendantFonts[6 0 R]/ToUnicode 7 0 R>>' },
        {
          number: 6,
          body: `<</Type/Font/Subtype/CIDFontType2/BaseFont/IPAGothic/CIDSystemInfo<</Registry(Adobe)/Ordering(Identity)/Supplement 0>>/CIDToGIDMap/Identity/DW 1000/DW2[880 -1000]/W2[${String(first)}[-900 500 900]]/FontDescriptor 8 0 R>>`,
        },
        { number: 7, body: streamBody('', unicode) },
        {
          number: 8,
          body: '<</Type/FontDescriptor/FontName/IPAGothic/Flags 4/FontBBox[-1000 -1000 2000 2000]/ItalicAngle 0/Ascent 880/Descent -120/CapHeight 700/StemV 80/FontFile2 9 0 R>>',
        },
        { number: 9, body: streamBody('', latin1Text(program)) },
      ],
      trailer: '/Root 1 0 R',
    },
  ]).bytes;
};

const realVerticalInk = async (
  program: Uint8Array,
  cids: readonly [number, number],
  cid: number,
): Promise<{ readonly text: string | null; readonly inside: boolean }> => {
  const single = realVerticalPdf(program, cids, `BT /V 20 Tf 300 400 Td <${hexCid(cid)}> Tj ET`);
  const [glyph] = extractText(loadDocument(single), 0).glyphs;
  if (glyph === undefined) {
    throw new Error('vertical glyph was not extracted');
  }
  const ink = await withFile(single, inkBounds);
  const box = [
    Math.min(...xs(glyph)),
    Math.min(glyph.quad[1], glyph.quad[3], glyph.quad[5], glyph.quad[7]),
    Math.max(...xs(glyph)),
    Math.max(glyph.quad[1], glyph.quad[3], glyph.quad[5], glyph.quad[7]),
  ];
  const [left = Number.NaN, bottom = Number.NaN, right = Number.NaN, top = Number.NaN] = ink;
  const [boxLeft = 0, boxBottom = 0, boxRight = 0, boxTop = 0] = box;
  return {
    text: glyph.text,
    inside: left >= boxLeft - INK_TOLERANCE && right <= boxRight + INK_TOLERANCE && bottom >= boxBottom - INK_TOLERANCE && top <= boxTop + INK_TOLERANCE,
  };
};

/** Corpus files expected to fail loading, as `set/name`. */
const expectedErrors = async (): Promise<ReadonlySet<string>> => {
  const parsed: unknown = JSON.parse(await readFile(path.join(CORPUS, 'expected-failures.json'), 'utf8'));
  const failing = new Set<string>();
  if (typeof parsed !== 'object' || parsed === null) {
    return failing;
  }
  for (const [file, entry] of Object.entries(parsed)) {
    if (typeof entry === 'object' && entry !== null && 'error' in entry) {
      failing.add(file);
    }
  }
  return failing;
};

// Extracts the text of every page of a file, and says why when that throws.
const extractionFailure = async (file: string): Promise<string | undefined> => {
  try {
    const bytes = await readFile(file);
    const document = loadDocument(new Uint8Array(bytes));
    for (let page = 0; page < document.pageCount; page++) {
      extractText(document, page);
    }
    return undefined;
  } catch (error: unknown) {
    return error instanceof Error ? error.message : String(error);
  }
};

// Extracts the text of every page of every file of a corpus set that loads, one file after another, and lists the files where extraction throws.
const extractionFailures = async (set: string, directory: string): Promise<Array<string>> => {
  const failing = await expectedErrors();
  const names = await readdir(directory).catch((): Array<string> => []);
  const files = names.filter(name => name.endsWith('.pdf') && !failing.has(`${set}/${name}`)).toSorted();
  if (set === 'govdocs1' && env['CI'] !== undefined && files.length === 0) {
    throw new Error('govdocs1 corpus is missing');
  }
  const thrown: Array<string> = [];
  const next = async (index: number): Promise<Array<string>> => {
    const name = files[index];
    if (name === undefined) {
      return thrown;
    }
    const failure = await extractionFailure(path.join(directory, name));
    if (failure !== undefined) {
      thrown.push(`${set}/${name}: ${failure}`);
    }
    return next(index + 1);
  };
  return next(0);
};

describe('glyph positions against MuPDF and poppler', () => {
  it('places Identity-V glyphs from an embedded IPAGothic TrueType font with W2 and DW2', async () => {
    const program = new Uint8Array(await readFile('/usr/share/fonts/opentype/ipafont-gothic/ipag.ttf'));
    const cids = realVerticalCids(program);
    const bytes = realVerticalPdf(program, cids, `BT /V 20 Tf 300 400 Td <${cids.map(cid => hexCid(cid)).join('')}> Tj ET`);
    const { glyphs } = extractText(loadDocument(bytes), 0);
    expect(glyphs.map(glyph => [glyph.text, glyph.writingMode, glyph.origin, glyph.advance])).toStrictEqual([
      ['一', 1, [300, 400], [0, -18]],
      ['二', 1, [300, 382], [0, -20]],
    ]);
    const ink = await Promise.all(cids.map(async cid => realVerticalInk(program, cids, cid)));
    expect(ink).toStrictEqual([
      { text: '一', inside: true },
      { text: '二', inside: true },
    ]);
  });

  it('places glyphs of upright horizontal text where MuPDF and poppler do', async () => {
    const bytes = textPdfBytes({ pages: [UPRIGHT], objects: FONTS });
    const { glyphs } = extractText(loadDocument(bytes), 0);
    const [stext, bbox] = await withFile(bytes, async file =>
      Promise.all([runTool('mutool', ['draw', '-F', 'stext', '-o', '-', file]), runTool('pdftotext', ['-bbox', file, '-'])]),
    );
    expect([stext.code, bbox.code]).toStrictEqual([0, 0]);
    expect(mupdfDifferences(glyphs, mupdfChars(stext.output, 0), true)).toStrictEqual([]);
    expect(popplerDifferences(glyphs, popplerWords(bbox.output, 0))).toStrictEqual([]);
  });

  it('places glyphs of rotated and flipped text at MuPDF’s origins', async () => {
    const bytes = textPdfBytes({ pages: [TURNED], objects: FONTS });
    const { glyphs } = extractText(loadDocument(bytes), 0);
    const stext = await withFile(bytes, async file => runTool('mutool', ['draw', '-F', 'stext', '-o', '-', file]));
    expect(mupdfDifferences(glyphs, mupdfChars(stext.output, 0), false)).toStrictEqual([]);
  });

  // MuPDF and poppler disagree with each other and with ISO 32000-1:2008, 9.2.4 and 9.7.4.3 in writing mode 1, so vertical boxes are checked against the ink Ghostscript renders for each glyph alone.
  // The box spans −vx to w0 − vx across the text position and w1 to 0 along it, and the ink is the outline moved by −v, so the gaps between them are, in ems, the outline's left edge, w0 less its right edge, its bottom less vy less w1, and vy less its top.
  // Glyphs 1 and 3 have ink 100–900 across and 0–700 up in a 1000-unit em, glyph 2 ink 50–450 across and −100–600 up; at 20 points one thousandth of an em is 0.02 points.
  it.each([
    // DW2 [880 −1000], w0 1: gaps 0.1, 0.12, 0.1 and 0.18 em.
    ['the default DW2', 'BT /V 20 Tf 300 400 Td <0001> Tj ET', [2, 2.4, 2, 3.6]],
    // w0 0.5: gaps 0.05, 0.02, 0.05 and 0.28 em.
    ['the default DW2 and a glyph below the baseline', 'BT /V 20 Tf 300 400 Td <0002> Tj ET', [1, 0.4, 1, 5.6]],
    // W2 w1 −900, v (500, 700): gaps 0.1, 0.2, 0.1 and 0 em.
    ['a W2 position vector', 'BT /W 20 Tf 300 400 Td <0001> Tj ET', [2, 4, 2, 0]],
    // W2 w1 −1200, v (250, 950): gaps 0.1, 0.25, 0.1 and 0.25 em.
    ['a W2 range', 'BT /W 20 Tf 300 400 Td <0003> Tj ET', [2, 5, 2, 5]],
    // 9.3.4: Tz 50 halves the gaps across the column.
    ['horizontal scaling', 'BT /V 20 Tf 50 Tz 300 400 Td <0002> Tj ET', [0.5, 0.4, 0.5, 5.6]],
    // A quarter turn counterclockwise puts the glyph's top on the page's left, its left at the bottom, its bottom on the right and its right at the top.
    ['a rotated CTM', '0 1 -1 0 500 100 cm BT /V 20 Tf 300 400 Td <0001> Tj ET', [3.6, 2, 2.4, 2]],
  ])('boxes a vertical glyph around the ink Ghostscript renders, with %s', async (_, content, gaps) => {
    const { inside, ink, box } = await inkInsideBox(content);
    const off = gapsOf(ink, box).map((gap, side) => Math.abs(gap - (gaps[side] ?? Number.NaN)) <= INK_TOLERANCE + RASTER_TOLERANCE);
    expect([inside, off]).toStrictEqual([true, [true, true, true, true]]);
  });

  it.each(['qpdf', 'cabinet', 'safedocs'])('extracts the text of every page of the %s set without throwing', { timeout: 120_000 }, async set => {
    await expect(extractionFailures(set, path.join(CORPUS, set))).resolves.toStrictEqual([]);
  });

  it('extracts the text of every page of the fetched govdocs1 files without throwing', { timeout: 600_000 }, async () => {
    await expect(extractionFailures('govdocs1', path.join(CORPUS, 'govdocs1/.cache/files'))).resolves.toStrictEqual([]);
  });
});

// The plates of overprinting paint, each case a cell of 40 by 40 points: ink below the text or none, the text, and a fill over both.
const PLATE_CELL = 40;
const PLATE_COLUMNS = PAGE_WIDTH / PLATE_CELL;
const BELOW = { nothing: '', cyan: '0.6 0 0 0 k', varnish: '/Varnish cs 0.6 sc' } as const;
const KNOWN_TEXTS = {
  'black that knocks out': '0 0 0 1 k',
  'black that overprints': '/M1 gs 0 0 0 1 k',
  'black under overprint mode 0': '/M0 gs 0 0 0 1 k',
  'DeviceGray that overprints': '/M1 gs 0 g',
  'a Separation space of Black': '/M1 gs /Black cs 1 sc',
  'cyan and black': '/M1 gs 0.9 0 0 1 k',
  'a DeviceN space of a varnish and Black': '/M1 gs /VarnishBlack cs 0.9 0 sc',
  'varnish that knocks out': '/Varnish cs 1 sc',
  'black with a varnish outline': '/M1 gs 0 0 0 1 k /Varnish CS 1 SC 2 Tr',
  'a d1 glyph in black': '/M1 gs 0 0 0 1 k /T 20 Tf',
} as const;
const UNKNOWN_TEXTS = {
  RGB: '0 0 0 rg',
  white: '0 0 0 0 k',
  'the ICCBased space of four components': '/M1 gs /Icc cs 0 0 0 1 sc',
  'an Indexed space over DeviceCMYK': '/M1 gs /Indexed cs 0 sc',
  'All colorants': '/All cs 1 sc',
  'a d0 glyph': '0 0 0 1 k /U 20 Tf',
} as const;
// Poppler 25.03 leaves plates under an overprinting paint of All that Ghostscript replaces.
const ALL_COLORANTS = 'All colorants';
const FILLS = {
  'a tint of black': '0 0 0 0.35 k',
  cyan: '1 0 0 0 k',
  'cyan and black': '0.2 0 0 0.35 k',
  'no ink': '0 0 0 0 k',
  'no ink under overprint mode 0': '/M0 gs 0 0 0 0 k',
  'no tint of Black': '/Black cs 0 sc',
  'a varnish': '/Varnish cs 0.35 sc',
  'a varnish and black': '/VarnishBlack cs 0.35 0.35 sc',
  gray: '0.5 g',
  'the ICCBased space of four components': '/Icc cs 0 0 0 0.35 sc',
  'an Indexed space over DeviceCMYK': '/Indexed cs 0 sc',
  [ALL_COLORANTS]: '/All cs 0.35 sc',
  'every plate': '/Off gs 0 0 0 0.35 k',
} as const;

interface PlateCase {
  readonly name: string;
  readonly known: boolean;
  readonly below: string;
  readonly text: string;
  readonly fill: string;
}

const PLATE_CASES: ReadonlyArray<PlateCase> = Object.entries(BELOW).flatMap(([below, ink]) =>
  [KNOWN_TEXTS, UNKNOWN_TEXTS].flatMap(texts =>
    Object.entries(texts).flatMap(([text, colour]) =>
      Object.entries(FILLS).map(([fill, over]) => ({
        name: `${text} over ${below} under ${fill}`,
        known: texts === KNOWN_TEXTS && fill !== ALL_COLORANTS,
        below: ink === '' ? '' : `${ink} 0 0 40 40 re f`,
        text: `BT /F 20 Tf ${colour} 12 12 Td (A) Tj ET`,
        fill: `/M1 gs ${over} 4 2 32 34 re f`,
      })),
    ),
  ),
);

const plateCell = (index: number): readonly [number, number] => [(index % PLATE_COLUMNS) * PLATE_CELL, Math.floor(index / PLATE_COLUMNS) * PLATE_CELL];

// A tint transform from no ink to the DeviceCMYK colour.
const tint = (ink: string): string => `<</FunctionType 2/Domain[0 1]/C0[0 0 0 0]/C1[${ink}]/N 1>>`;
// A Type 3 font whose glyph A is the procedure in object `number`.
const square = (number: number): string =>
  `<</Type/Font/Subtype/Type3/FontBBox[0 0 1000 1000]/FontMatrix[0.001 0 0 0.001 0 0]/CharProcs<</A ${String(number)} 0 R>>/Encoding<</Differences[65/A]>>/FirstChar 65/LastChar 65/Widths[700]>>`;

const platesPage = (withText: boolean): Uint8Array => {
  return textPdfBytes({
    pages: [
      {
        mediaBox: `0 0 ${String(PAGE_WIDTH)} ${String(Math.ceil(PLATE_CASES.length / PLATE_COLUMNS) * PLATE_CELL)}`,
        resources: [
          '/Font<</F<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>/T 120 0 R/U 121 0 R>>',
          '/ExtGState<</M0<</OP true/op true/OPM 0>>/M1<</OP true/op true/OPM 1>>/Off<</OP false/op false>>>>',
          `/ColorSpace<</Varnish[/Separation/Varnish/DeviceCMYK${tint('0 1 0 0')}]/Black[/Separation/Black/DeviceCMYK${tint('0 0 0 1')}]/All[/Separation/All/DeviceCMYK${tint('1 1 1 1')}]`,
          '/VarnishBlack[/DeviceN[/Varnish/Black]/DeviceCMYK 124 0 R]/Icc[/ICCBased 125 0 R]/Indexed[/Indexed/DeviceCMYK 0<00000059>]>>',
        ].join(''),
        content: PLATE_CASES.map(({ below, text, fill }, index) => {
          const [x, y] = plateCell(index);
          return `q 1 0 0 1 ${String(x)} ${String(y)} cm q ${below} Q ${withText ? `q ${text} Q` : ''} ${fill} Q`;
        }).join('\n'),
      },
    ],
    objects: [
      { number: 120, body: square(122) },
      { number: 121, body: square(123) },
      { number: 122, body: streamBody('', '700 0 0 0 700 700 d1 0 0 700 700 re f') },
      { number: 123, body: streamBody('', '700 0 d0 0 0 700 700 re f') },
      { number: 124, body: streamBody('/FunctionType 4/Domain[0 1 0 1]/Range[0 1 0 1 0 1 0 1]', '{exch 0 exch 0 4 -1 roll}') },
      // With no usable profile, Ghostscript reads the space as its Alternate.
      { number: 125, body: streamBody('/N 4/Alternate/DeviceCMYK', '') },
    ],
  });
};

// Every plate Ghostscript's tiffsep device makes of the page, at 72 dpi, so that a point is a pixel.
const separated = (bytes: Uint8Array): Promise<ReadonlyArray<Plate>> =>
  withFile(bytes, async file => {
    const files = await renderPlates(file, path.join(path.dirname(file), 'plates'), true);
    return Promise.all(files.map(({ name }) => readPlate(files, name)));
  });

describe('text under overprinting fills', () => {
  it('is covered where the plates Ghostscript separates are those of the page without it', async () => {
    const [printed, without] = await Promise.all([separated(platesPage(true)), separated(platesPage(false))]);
    expect(printed.map(({ name }) => latin1Text(name)).toSorted()).toStrictEqual(['Black', 'Cyan', 'Magenta', 'Varnish', 'Yellow']);
    const { glyphs } = extractText(loadDocument(platesPage(true)), 0);
    expect(glyphs).toHaveLength(PLATE_CASES.length);
    const pixels = Array.from({ length: PLATE_CELL * PLATE_CELL }, (_, at) => [at % PLATE_CELL, Math.floor(at / PLATE_CELL)] as const);
    const gone = PLATE_CASES.map((_, index) => {
      const [left, bottom] = plateCell(index);
      return printed.every(plate => {
        const other = without.find(({ name }) => latin1Text(name) === latin1Text(plate.name));
        return pixels.every(([x, y]) => {
          const at = [left + x, plate.height - 1 - bottom - y] as const;
          return plate.inkAt(...at) === other?.inkAt(...at);
        });
      });
    });
    const wrong = PLATE_CASES.filter(({ known }, index) => {
      const covered = glyphs[index]?.covered === true;
      return known ? covered !== gone[index] : covered && gone[index] === false;
    });
    expect(wrong.map(({ name }) => name)).toStrictEqual([]);
    // Both answers are met, so that neither side is always one.
    expect([gone.filter(Boolean).length > 100, gone.filter(value => !value).length > 100]).toStrictEqual([true, true]);
  });
});

// How a page or its groups draw what lies below the text ({below}), the text and the fill over it ({fill}): the content of the page, and the attributes and content of the groups {A} and {B}, the second drawn in the first.
interface GroupLayout {
  /** Whether text is reported covered wherever every renderer prints the page as without it, and not only nowhere else. */
  readonly known: boolean;
  readonly page: string;
  readonly groups?: ReadonlyArray<readonly [attributes: string, content: string]>;
}

const ISOLATED = '/I true/CS/DeviceCMYK';
const GROUP_LAYOUTS: Readonly<Record<string, GroupLayout>> = {
  'text in Multiply': { known: true, page: '{below} q /Multiply gs {text} Q {fill}' },
  'text in Darken': { known: true, page: '{below} q /Darken gs {text} Q {fill}' },
  'text in Screen': { known: false, page: '{below} q /Screen gs {text} Q {fill}' },
  'text in Difference': { known: false, page: '{below} q /Difference gs {text} Q {fill}' },
  'text in Luminosity': { known: false, page: '{below} q /Luminosity gs {text} Q {fill}' },
  'the fill in a group': { known: true, page: '{below} {text} {A}', groups: [['/CS/DeviceCMYK', '{fill}']] },
  'the fill in an isolated group': { known: true, page: '{below} {text} {A}', groups: [[ISOLATED, '{fill}']] },
  'the fill in an isolated group of DeviceRGB': { known: true, page: '{below} {text} {A}', groups: [['/I true/CS/DeviceRGB', '{fill}']] },
  'the fill in a group of an isolated group': {
    known: true,
    page: '{below} {text} {A}',
    groups: [
      [ISOLATED, '{B}'],
      ['', '{fill}'],
    ],
  },
  'the fill in an isolated group of a group': {
    known: true,
    page: '{below} {text} {A}',
    groups: [
      ['', '{B}'],
      [ISOLATED, '{fill}'],
    ],
  },
  'the text in a group': { known: true, page: '{below} {A} {fill}', groups: [['/CS/DeviceCMYK', '{text}']] },
  'the text in an isolated group': { known: true, page: '{below} {A} {fill}', groups: [[ISOLATED, '{text}']] },
  'the text in an isolated group without a space': { known: true, page: '{below} {A} {fill}', groups: [['/I true', '{text}']] },
  'the text in an isolated group of DeviceRGB': { known: false, page: '{below} {A} {fill}', groups: [['/I true/CS/DeviceRGB', '{text}']] },
  'the text in a group of an isolated group': {
    known: true,
    page: '{below} {A} {fill}',
    groups: [
      [ISOLATED, '{B}'],
      ['', '{text}'],
    ],
  },
  'the text and what is below it in an isolated group': { known: true, page: '{A} {fill}', groups: [[ISOLATED, '{below} {text}']] },
  'the text and the fill in an isolated group': { known: true, page: '{below} {A}', groups: [[ISOLATED, '{text} {fill}']] },
  'all in an isolated group': { known: true, page: '{A}', groups: [[ISOLATED, '{below} {text} {fill}']] },
  'all in an isolated group of DeviceRGB': { known: false, page: '{A}', groups: [['/I true/CS/DeviceRGB', '{below} {text} {fill}']] },
  'the text in an isolated group, and the fill in one around it': {
    known: true,
    page: '{below} {A}',
    groups: [
      [ISOLATED, '{B} {fill}'],
      [ISOLATED, '{text}'],
    ],
  },
  'the text in an isolated group, in one with what is below it': {
    known: true,
    page: '{A} {fill}',
    groups: [
      [ISOLATED, '{below} {B}'],
      [ISOLATED, '{text}'],
    ],
  },
  'the text in an isolated group in Multiply': { known: true, page: '{below} q /Multiply gs {A} Q {fill}', groups: [[ISOLATED, '{text}']] },
  'the text in a group in Multiply': { known: true, page: '{below} q /Multiply gs {A} Q {fill}', groups: [['', '{text}']] },
  'the text in an isolated group in Difference': { known: false, page: '{below} q /Difference gs {A} Q {fill}', groups: [[ISOLATED, '{text}']] },
  'the text in a knockout group': { known: false, page: '{below} {A} {fill}', groups: [['/K true', '{text}']] },
};

const GROUPED_TEXTS = {
  'black that knocks out': '0 0 0 1 k',
  'black that overprints': '/M1 gs 0 0 0 1 k',
  'cyan and black': '/M1 gs 0.9 0 0 1 k',
  varnish: '/M1 gs /Varnish cs 1 sc',
} as const;

const GROUPED_FILLS = {
  'a tint of black': '0 0 0 0.35 k',
  cyan: '0.35 0 0 0 k',
  'cyan and black': '0.2 0 0 0.35 k',
  'a varnish': '/Varnish cs 0.35 sc',
  gray: '0.5 g',
} as const;

interface GroupCase {
  readonly name: string;
  readonly layout: GroupLayout;
  readonly parts: Readonly<Record<'below' | 'text' | 'fill', string>>;
}

const GROUP_CASES: ReadonlyArray<GroupCase> = Object.entries(GROUP_LAYOUTS).flatMap(([title, layout]) =>
  Object.entries(BELOW).flatMap(([below, ink]) =>
    Object.entries(GROUPED_TEXTS).flatMap(([text, colour]) =>
      Object.entries(GROUPED_FILLS).map(([fill, over]) => ({
        name: `${title}: ${text} over ${below} under ${fill}`,
        layout,
        parts: {
          below: ink === '' ? '' : `q ${ink} 0 0 40 40 re f Q`,
          text: `q ${colour} BT /F 20 Tf 12 12 Td (A) Tj ET Q`,
          fill: `q /M1 gs ${over} 4 2 32 34 re f Q`,
        },
      })),
    ),
  ),
);

const GROUP_PAGE_HEIGHT = Math.ceil(GROUP_CASES.length / PLATE_COLUMNS) * PLATE_CELL;

// The page of every case, a cell each, with or without the text.
const groupedPage = (withText: boolean): Uint8Array => {
  const resources = [
    '/Font<</F<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>>>',
    '/ExtGState<</M1<</OP true/op true/OPM 1>>',
    ...['Multiply', 'Darken', 'Screen', 'Difference', 'Luminosity'].map(mode => `/${mode}<</BM/${mode}>>`),
    `>>/ColorSpace<</Varnish[/Separation/Varnish/DeviceCMYK${tint('0 1 0 0')}]>>`,
  ].join('');
  const objects: Array<TestObject> = [];
  const content = GROUP_CASES.map(({ layout, parts: { below, text, fill } }, index) => {
    // The page's streams and dictionary take the numbers below 100.
    const first = 100 + index * 2;
    const nested = first + 1;
    const drawn = (template: string): string =>
      template
        .replace('{below}', below)
        .replace('{text}', withText ? text : '')
        .replace('{fill}', fill)
        .replace('{A}', `/X${String(first)} Do`)
        .replace('{B}', `/X${String(nested)} Do`);
    for (const [group, [attributes, inside]] of (layout.groups ?? []).entries()) {
      const inner = group === 0 && layout.groups?.[1] !== undefined ? `/XObject<</X${String(nested)} ${String(nested)} 0 R>>` : '';
      objects.push({
        number: first + group,
        body: streamBody(`/Type/XObject/Subtype/Form/BBox[0 0 40 40]/Resources<<${resources}${inner}>>/Group<</S/Transparency${attributes}>>`, drawn(inside)),
      });
    }
    const [x, y] = plateCell(index);
    return `q 1 0 0 1 ${String(x)} ${String(y)} cm ${drawn(layout.page)} Q`;
  }).join('\n');
  const xObjects = objects.map(({ number }) => `/X${String(number)} ${String(number)} 0 R`).join('');
  return textPdfBytes({
    pages: [{ mediaBox: `0 0 ${String(PAGE_WIDTH)} ${String(GROUP_PAGE_HEIGHT)}`, resources: `${resources}/XObject<<${xObjects}>>`, content }],
    objects,
  });
};

// A page at 72 dpi as MuPDF and Poppler print it in DeviceCMYK, simulating overprint.
const simulated = (bytes: Uint8Array): Promise<ReadonlyArray<TiffData>> =>
  withFile(bytes, async file => {
    const directory = path.dirname(file);
    await runChecked('mutool', ['draw', '-q', '-r', '72', '-c', 'cmyk', '-O', '1', '-F', 'pam', '-o', path.join(directory, 'mupdf.pam'), file, '1']);
    await runChecked('pdftoppm', ['-r', '72', '-overprint', '-tiff', '-tiffcompression', 'none', '-singlefile', file, path.join(directory, 'poppler')]);
    return [parsePam(await readFile(path.join(directory, 'mupdf.pam'))), parseTiff(await readFile(path.join(directory, 'poppler.tif')))];
  });

// Whether two samples are the same ink: MuPDF 1.25.1 rounds the edge of a glyph in Multiply to one level less than the ink below it.
const sameInk = (one: number | undefined, other: number | undefined): boolean => one !== undefined && other !== undefined && Math.abs(one - other) <= 1;

describe('text and overprinting fills in groups and blend modes', () => {
  it('is covered where Ghostscript, MuPDF and Poppler all print the page as without it', async () => {
    const [plates, platesWithout, images, imagesWithout] = await Promise.all([
      separated(groupedPage(true)),
      separated(groupedPage(false)),
      simulated(groupedPage(true)),
      simulated(groupedPage(false)),
    ]);
    const { glyphs } = extractText(loadDocument(groupedPage(true)), 0);
    expect(glyphs).toHaveLength(GROUP_CASES.length);
    const pixels = Array.from({ length: PLATE_CELL * PLATE_CELL }, (_, at) => [at % PLATE_CELL, Math.floor(at / PLATE_CELL)] as const);
    const gone = GROUP_CASES.map((_, index) => {
      const [left, bottom] = plateCell(index);
      return pixels.every(([x, y]) => {
        const at = [left + x, GROUP_PAGE_HEIGHT - 1 - bottom - y] as const;
        return (
          plates.every(plate => sameInk(plate.inkAt(...at), platesWithout.find(({ name }) => latin1Text(name) === latin1Text(plate.name))?.inkAt(...at))) &&
          images.every((image, renderer) => {
            const other = imagesWithout[renderer];
            const pixel = sampleIndex(image, ...at);
            return Array.from({ length: image.samplesPerPixel }, (__, sample) => pixel + sample).every(sample =>
              sameInk(image.data[sample], other?.data[sample]),
            );
          })
        );
      });
    });
    const wrong = GROUP_CASES.filter(({ layout }, index) => {
      const covered = glyphs[index]?.covered === true;
      return layout.known ? covered !== gone[index] : covered && gone[index] === false;
    });
    expect(wrong.map(({ name }) => name)).toStrictEqual([]);
    expect([gone.filter(Boolean).length > 300, gone.filter(value => !value).length > 300]).toStrictEqual([true, true]);
  });
});
