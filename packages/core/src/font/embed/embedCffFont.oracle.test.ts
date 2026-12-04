import type { LoadedDocument } from '../../document/loadDocument.ts';
import type { PdfDirectObject, PdfObject, PdfReference } from '../../object/pdfObject.ts';
import type { OpenTypeFont } from '../fontFile/parseOpenTypeFont.ts';
import type { GlyphCluster } from './glyphRun.ts';

import { mkdtempDisposable, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { installedCffFaces, isRequiredFamily } from '../../../../../scripts/installedCffFaces.ts';
import { runChecked, runText, runTool } from '../../../../../scripts/readerOracle.ts';
import { loadDocument } from '../../document/loadDocument.ts';
import { createDocument } from '../../document/pdfDocument.ts';
import { rect } from '../../document/rect.ts';
import { inflateZlib } from '../../flate/inflate.ts';
import { md5 } from '../../hash/md5.ts';
import { pt } from '../../length/length.ts';
import { PdfDictionaryEntries } from '../../object/pdfDictionaryEntries.ts';
import { pdfArray, pdfInteger, pdfName, pdfReal, pdfReference } from '../../object/pdfObject.ts';
import { contiguousStreamBytes } from '../../object/streamBytes.ts';
import { syntheticCff } from '../../testing/syntheticCff.ts';
import { openTypeInternalsOf } from '../fontFile/openTypeInternals.ts';
import { parseOpenTypeFont } from '../fontFile/parseOpenTypeFont.ts';

import { embedFont } from './embedFont.ts';

// The devcontainer and the CI oracle job install fonts-noto-cjk, collections of CID-keyed CFF faces, and Ghostscript, whose libgs10-common depends on fonts-urw-base35, whose CFF fonts are name-keyed.
const NOTO_SANS_CJK = '/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc';
const NOTO_SERIF_CJK_BOLD = '/usr/share/fonts/opentype/noto/NotoSerifCJK-Bold.ttc';

// Kanji, kana and punctuation: the first line through show, the second through drawGlyphs, whose last cluster draws the glyph of 校 under the text Ｘ, so that the program holds that glyph for two CIDs.
const SHOWN = '校正テスト、日本語の組版。';
const DRAWN = '漢字かな交じり文';
const LINES = [SHOWN, `${DRAWN}Ｘ`] as const;

const FACES = [
  ['Noto Sans CJK JP Regular', NOTO_SANS_CJK],
  ['Noto Serif CJK JP Bold', NOTO_SERIF_CJK_BOLD],
] as const;

// Face 0 of each collection is the JP face.
const fonts = await Promise.all(FACES.map(async ([, file]) => parseOpenTypeFont(new Uint8Array(await readFile(file)), { face: 0, copyInput: false })));

const digest = (bytes: Uint8Array): string => [...md5(bytes)].map(byte => byte.toString(16).padStart(2, '0')).join('');

const glyphOf = (font: (typeof fonts)[number], character: string): number => font.glyphId(character.codePointAt(0) ?? 0);

const clusters = (font: (typeof fonts)[number]): Array<GlyphCluster> =>
  [...Array.from(DRAWN).map(text => [text, glyphOf(font, text)] as const), ['Ｘ', glyphOf(font, '校')] as const].map(([text, glyphId]) => ({
    text,
    glyphs: [{ glyphId, xAdvance: font.advanceWidth(glyphId), yAdvance: 0, xOffset: 0, yOffset: 0 }],
  }));

// The glyph each CID shows, in the order the font record assigns CIDs: one for each distinct pair of glyph and text, in first use.
const glyphsByCid = (font: (typeof fonts)[number]): Array<number> => {
  const pairs = new Map<string, number>();
  for (const [text, glyph] of [
    ...Array.from(SHOWN).map(text => [text, glyphOf(font, text)] as const),
    ...clusters(font).map(cluster => [cluster.text, cluster.glyphs[0]?.glyphId ?? 0] as const),
  ]) {
    if (!pairs.has(`${String(glyph)}:${text}`)) {
      pairs.set(`${String(glyph)}:${text}`, glyph);
    }
  }
  return [...pairs.values()];
};

// A page of the two lines in the font, or of nothing.
const textPdf = (font: (typeof fonts)[number] | undefined): Uint8Array => {
  const document = createDocument();
  const page = document.addPage({ mediaBox: rect(pt(0), pt(0), pt(300), pt(80)) });
  if (font !== undefined) {
    const handle = embedFont(document, font);
    page.draw(content => {
      content.text(writer => {
        writer.font(handle, 18);
        writer.matrix(1, 0, 0, 1, 10, 50);
        writer.show(SHOWN);
        writer.drawGlyphs(handle, clusters(font), { size: 18, matrix: [1, 0, 0, 1, 10, 20] });
      });
    });
  }
  return document.save().toBytes();
};

const entry = (object: PdfObject, key: string): PdfObject | undefined => (object.kind === 'dictionary' ? object.entries.get(pdfName(key).bytes) : undefined);

const referenceIn = (object: PdfObject | undefined, key: string): PdfReference => {
  const value = object === undefined ? undefined : entry(object, key);
  if (value?.kind !== 'reference') {
    throw new Error(`${key} is not a reference`);
  }
  return value;
};

/** The references of the page's content stream, its font's CIDFont and its program. */
const parts = (document: LoadedDocument) => {
  const page = document.get(pdfReference(3, 0));
  const resources = entry(page, 'Resources');
  const type0 = document.get(referenceIn(resources === undefined ? undefined : entry(resources, 'Font'), 'F1'));
  const descendants = entry(type0, 'DescendantFonts');
  const cidFont = descendants?.kind === 'array' ? descendants.items[0] : undefined;
  if (cidFont?.kind !== 'reference') {
    throw new Error('the font has no descendant');
  }
  const descriptor = referenceIn(document.get(cidFont), 'FontDescriptor');
  return { contents: referenceIn(page, 'Contents'), cidFont, program: referenceIn(document.get(descriptor), 'FontFile3') };
};

const decoded = (object: PdfObject): Uint8Array => {
  if (object.kind !== 'stream') {
    throw new Error('the object is not a stream');
  }
  return inflateZlib(contiguousStreamBytes(object.data)).data;
};

/**
 * The same page with the font's whole `CFF ` table, unfiltered, as its program, and each code in the content changed from the CID the subset gave it to the glyph ID that CID shows. The faces read are CID-keyed with CID c on glyph c, so the codes are the font's own CIDs, and `W` gives each the same width as the subset.
 */
const withWholeFont = (bytes: Uint8Array, font: (typeof fonts)[number]): Uint8Array => {
  const document = loadDocument(bytes);
  const { contents, cidFont, program } = parts(document);
  const glyphs = glyphsByCid(font);
  const content = new TextDecoder('latin1').decode(decoded(document.get(contents)));
  // Every glyph is a one-glyph cluster or a character with a glyph of its own, so the content has no ActualText and its only hexadecimal strings are codes.
  expect(content).not.toContain('BDC');
  const rewritten = content.replaceAll(/<([0-9A-F]+)>/gu, (_, hex: string) => {
    const codes = Array.from({ length: hex.length / 4 }, (__, index) => Number.parseInt(hex.slice(4 * index, 4 * index + 4), 16));
    return `<${codes.map(code => (glyphs[code - 1] ?? 0).toString(16).padStart(4, '0')).join('')}>`;
  });
  document.replaceStreamData(
    contents,
    Uint8Array.from(rewritten, character => character.charCodeAt(0)),
    { filter: 'FlateDecode' },
  );
  const dictionary = document.get(cidFont);
  if (dictionary.kind !== 'dictionary') {
    throw new Error('the CIDFont is not a dictionary');
  }
  const widths: Array<PdfDirectObject> = [...new Set(glyphs)]
    .toSorted((left, right) => left - right)
    .flatMap(glyph => [pdfInteger(glyph), pdfArray([pdfInteger((font.advanceWidth(glyph) * 1000) / font.unitsPerEm)])]);
  dictionary.entries.set(pdfName('W').bytes, pdfArray(widths));
  document.set(cidFont, dictionary);
  document.set(program, {
    kind: 'stream',
    dictionary: new PdfDictionaryEntries([[pdfName('Subtype').bytes, pdfName('CIDFontType0C')]]),
    data: font.table('CFF ') ?? new Uint8Array(),
  });
  return document.save({ mode: 'full' }).toBytes();
};

// A page whose program is cut to its first 200 bytes, which every renderer must refuse.
const withBrokenFont = (bytes: Uint8Array): Uint8Array => {
  const document = loadDocument(bytes);
  const { program } = parts(document);
  document.replaceStreamData(program, decoded(document.get(program)).slice(0, 200), { filter: 'FlateDecode' });
  return document.save({ mode: 'full' }).toBytes();
};

const withFile = async <T>(bytes: Uint8Array, name: string, use: (file: string, directory: string) => Promise<T>): Promise<T> => {
  await using directory = await mkdtempDisposable(path.join(tmpdir(), 'pdfwright-cff-'));
  const file = path.join(directory.path, name);
  await writeFile(file, bytes);
  return await use(file, directory.path);
};

// Ghostscript exits 0 when it rejects an embedded font and draws another in its place; only its messages, which -q would hide, tell. These are the lines that report a font it could not use or a file it had to repair.
const GHOSTSCRIPT_PROBLEMS = /embedded font is invalid|\(or substitute\)|can't find|errors were encountered|repaired or ignored/iu;

/** Grayscale rasters without metadata, so that equal pixels give equal bytes, and the lines of Ghostscript's report that name a problem. */
const renders = async (bytes: Uint8Array, dpi: number): Promise<{ readonly rasters: Record<string, string>; readonly ghostscriptProblems: Array<string> }> =>
  withFile(bytes, 'page.pdf', async (file, directory) => {
    const raster = path.join(directory, 'ghostscript.pgm');
    const [ghostscript, mupdf, poppler] = await Promise.all([
      runTool('gs', ['-dSAFER', '-dNOPAUSE', '-dBATCH', '-sDEVICE=pgmraw', `-r${String(dpi)}`, `-sOutputFile=${raster}`, file]),
      runChecked('mutool', ['draw', '-q', '-r', String(dpi), '-c', 'gray', '-F', 'pgm', '-o', '-', file]),
      runChecked('pdftoppm', ['-r', String(dpi), '-gray', '-singlefile', file]),
    ]);
    expect(ghostscript.code).toBe(0);
    return {
      rasters: { ghostscript: digest(await readFile(raster)), mupdf: digest(mupdf.stdout), poppler: digest(poppler.stdout) },
      ghostscriptProblems: ghostscript.output.split('\n').filter(line => GHOSTSCRIPT_PROBLEMS.test(line)),
    };
  });

// The lines of extracted text; pdftotext and MuPDF put blank lines or a form feed between blocks and pages.
const lines = (text: string): Array<string> => text.split(/[\n\f]/u).filter(line => line.length > 0);

describe.each(FACES.map(([name], index) => [name, index] as const))('embedFont with %s against qpdf, pdffonts, Ghostscript, MuPDF and Poppler', (_, index) => {
  const font = fonts[index];
  if (font === undefined) {
    throw new Error('the face was not read');
  }
  const subset = textPdf(font);

  it('writes a file qpdf checks without warnings, whose font pdffonts lists as an embedded CID Type 0C subset with ToUnicode', async () => {
    const [check, listed] = await withFile(subset, 'check.pdf', async file => Promise.all([runText('qpdf', ['--check', file]), runText('pdffonts', [file])]));
    expect(check).toContain('No syntax or stream encoding errors found');
    // pdffonts prints a header of two lines, then name, type, encoding, emb, sub, uni and object ID; the name holds no space.
    expect(
      lines(listed)
        .slice(2)
        .map(line => /^\S+ (.+?) +(\S+) +(yes|no) +(yes|no) +(yes|no) +\d+ +\d+$/u.exec(line)?.slice(1)),
    ).toStrictEqual([['CID Type 0C', 'Identity-H', 'yes', 'yes', 'yes']]);
  });

  // Tolerance: none; every raster must equal the reference's byte for byte.
  it("renders the subset as each renderer renders the whole CFF table under the font's own CIDs, with no Ghostscript font message", async () => {
    const [drawn, whole, blank] = await Promise.all([renders(subset, 150), renders(withWholeFont(subset, font), 150), renders(textPdf(undefined), 150)]);
    expect([drawn.ghostscriptProblems, whole.ghostscriptProblems]).toStrictEqual([[], []]);
    expect(drawn.rasters).toStrictEqual(whole.rasters);
    // The text paints something in every renderer, so equal rasters are not two blank pages.
    for (const renderer of ['ghostscript', 'mupdf', 'poppler'] as const) {
      expect([renderer, drawn.rasters[renderer] === blank.rasters[renderer]]).toStrictEqual([renderer, false]);
    }
  });

  it('extracts the text of both lines with pdftotext and MuPDF', async () => {
    const [poppler, mupdf] = await withFile(subset, 'text.pdf', async file =>
      Promise.all([runText('pdftotext', ['-raw', file, '-']), runText('mutool', ['draw', '-F', 'txt', '-o', '-', file])]),
    );
    expect(lines(poppler)).toStrictEqual([...LINES]);
    expect(lines(mupdf)).toStrictEqual([...LINES]);
  });
});

describe('a face other than the first', () => {
  it("takes its name from the face, not from the CFF table the collection's faces share", async () => {
    // Face 1 of Noto Sans CJK is the KR face, whose name ID 6 differs from the NotoSansCJKjp-Regular of the shared CFF table's Name INDEX.
    const font = parseOpenTypeFont(new Uint8Array(await readFile(NOTO_SANS_CJK)), { face: 1, copyInput: false });
    const document = createDocument();
    const handle = embedFont(document, font);
    document.addPage({ mediaBox: rect(pt(0), pt(0), pt(100), pt(40)) }).draw(content => {
      content.text(writer => {
        writer.font(handle, 18);
        writer.matrix(1, 0, 0, 1, 10, 10);
        writer.show('한국');
      });
    });
    const listed = await withFile(document.save().toBytes(), 'face.pdf', async file => runText('pdffonts', [file]));
    expect(
      lines(listed)
        .slice(2)
        .map(line => line.split(' ')[0]?.slice(7)),
    ).toStrictEqual(['NotoSansCJKkr-Regular-Identity-H']);
  });
});

describe('the Ghostscript check', () => {
  it('reports a font Ghostscript cannot use', async () => {
    const font = fonts[0];
    if (font === undefined) {
      throw new Error('the face was not read');
    }
    const { ghostscriptProblems } = await renders(withBrokenFont(textPdf(font)), 72);
    expect(ghostscriptProblems.length).toBeGreaterThan(0);
    expect(ghostscriptProblems.some(line => line.includes('(or substitute)'))).toBe(true);
  });
});

// Every face Fontconfig lists with CFF outlines, the CID-keyed Noto CJK faces and the name-keyed URW base35 faces among them, but those with CFF2 outlines, which parseOpenTypeFont refuses by design and which are skipped below.
const { read: INSTALLED, cff2: CFF2_INSTALLED } = await installedCffFaces();

const LATIN = 'Pack my box with five dozen liquor jugs: 0123456789, ÀÉÎÕÜ çñß.';

const fileBytes = new Map<string, Promise<Uint8Array>>();
const faceOf = async (file: string, face: number): Promise<OpenTypeFont> => {
  let bytes = fileBytes.get(file);
  if (bytes === undefined) {
    bytes = readFile(file).then(data => new Uint8Array(data));
    fileBytes.set(file, bytes);
  }
  return parseOpenTypeFont(await bytes, { face, copyInput: false });
};

/** A page and what it shows: the text, by line, and the glyph of each CID in the order the font record assigns them; and a page of the same size that shows nothing. */
interface FacePage {
  readonly bytes: Uint8Array;
  readonly lines: ReadonlyArray<string>;
  readonly glyphs: ReadonlyArray<number>;
  readonly blank: Uint8Array;
}

const blankPage = (mediaBox: ReturnType<typeof rect>): Uint8Array => {
  const document = createDocument();
  document.addPage({ mediaBox });
  return document.save().toBytes();
};

// A page of `lines` shown with show, one glyph to a character.
const shownPage = (font: OpenTypeFont, lines: ReadonlyArray<string>): FacePage => {
  const document = createDocument();
  const handle = embedFont(document, font);
  const mediaBox = rect(pt(0), pt(0), pt(600), pt(40 + 20 * lines.length));
  document.addPage({ mediaBox }).draw(content => {
    content.text(writer => {
      writer.font(handle, 14);
      for (const [index, line] of lines.entries()) {
        writer.matrix(1, 0, 0, 1, 10, 20 + 20 * (lines.length - index));
        writer.show(line);
      }
    });
  });
  const pairs = new Map<string, number>();
  for (const character of lines.flatMap(line => Array.from(line))) {
    const glyph = font.glyphId(character.codePointAt(0) ?? 0);
    pairs.set(`${String(glyph)}:${character}`, glyph);
  }
  return { bytes: document.save().toBytes(), lines, glyphs: [...pairs.values()], blank: blankPage(mediaBox) };
};

// A page of up to 1,000 distinct glyphs spread over the font from glyph 1, 40 to a line, drawn with drawGlyphs under private-use characters from U+E000.
const glyphPage = (font: OpenTypeFont): FacePage => {
  const count = Math.min(1000, font.glyphCount - 1);
  const glyphs = Array.from({ length: count }, (_, index) => 1 + Math.floor((index * (font.glyphCount - 1)) / count));
  const texts = glyphs.map((_, index) => String.fromCodePoint(0xe0_00 + index));
  const rows = Math.ceil(count / 40);
  const document = createDocument();
  const handle = embedFont(document, font);
  const mediaBox = rect(pt(0), pt(0), pt(420), pt(20 + 10 * rows));
  document.addPage({ mediaBox }).draw(content => {
    content.text(writer => {
      for (let row = 0; row < rows; row++) {
        const clusters = glyphs.slice(40 * row, 40 * row + 40).map((glyphId, index) => ({
          text: texts[40 * row + index] ?? '',
          glyphs: [{ glyphId, xAdvance: font.unitsPerEm, yAdvance: 0, xOffset: 0, yOffset: 0 }],
        }));
        writer.drawGlyphs(handle, clusters, { size: 10, matrix: [1, 0, 0, 1, 10, 10 + 10 * (rows - row)] });
      }
    });
  });
  return {
    bytes: document.save().toBytes(),
    lines: Array.from({ length: rows }, (_, row) => texts.slice(40 * row, 40 * row + 40).join('')),
    glyphs,
    blank: blankPage(mediaBox),
  };
};

// Adobe Technical Note #5176, 13: the CID of each glyph of a CID-keyed font, from its charset; a name-keyed font's codes are its glyph indexes (ISO 32000-1:2008, 9.7.4.2).
const fontCids = (font: OpenTypeFont): Array<number> => {
  const internals = openTypeInternalsOf(font);
  const table = font.table('CFF ') ?? new Uint8Array();
  const identity = Array.from({ length: font.glyphCount }, (_, glyph) => glyph);
  if (internals?.outlines !== 'cff' || internals.cff.keying === 'name') {
    return identity;
  }
  const at = internals.cff.topDict.get(15)?.operands[0] ?? 0;
  const card16 = (offset: number): number => (table[offset] ?? 0) * 256 + (table[offset + 1] ?? 0);
  const cids = [0];
  const format = table[at] ?? 0;
  let field = at + 1;
  while (cids.length < font.glyphCount) {
    if (format === 0) {
      cids.push(card16(field));
      field += 2;
    } else {
      const first = card16(field);
      const left = format === 1 ? (table[field + 2] ?? 0) : card16(field + 2);
      for (let cid = first; cid <= first + left && cids.length < font.glyphCount; cid++) {
        cids.push(cid);
      }
      field += format === 1 ? 3 : 4;
    }
  }
  return cids;
};

// The same page with the font's whole `CFF ` table as its program, each code changed from the CID the subset gave it to the font's own code for the glyph that CID shows, and `W` giving each the width of its glyph.
const wholeFontPage = (page: FacePage, font: OpenTypeFont): Uint8Array => {
  const document = loadDocument(page.bytes);
  const { contents, cidFont, program } = parts(document);
  const cids = fontCids(font);
  const codeOf = (cid: number): number => cids[page.glyphs[cid - 1] ?? 0] ?? 0;
  const content = new TextDecoder('latin1').decode(decoded(document.get(contents)));
  expect(content).not.toContain('BDC');
  const rewritten = content.replaceAll(/<([0-9A-F]+)>/gu, (_, hex: string) => {
    const codes = Array.from({ length: hex.length / 4 }, (__, index) => Number.parseInt(hex.slice(4 * index, 4 * index + 4), 16));
    return `<${codes.map(code => codeOf(code).toString(16).padStart(4, '0')).join('')}>`;
  });
  document.replaceStreamData(
    contents,
    Uint8Array.from(rewritten, character => character.charCodeAt(0)),
    { filter: 'FlateDecode' },
  );
  const dictionary = document.get(cidFont);
  if (dictionary.kind !== 'dictionary') {
    throw new Error('the CIDFont is not a dictionary');
  }
  const widths: Array<PdfDirectObject> = [...new Set(page.glyphs)]
    .map(glyph => [cids[glyph] ?? 0, glyph] as const)
    .toSorted(([left], [right]) => left - right)
    .flatMap(([code, glyph]) => [pdfInteger(code), pdfArray([pdfReal((font.advanceWidth(glyph) * 1000) / font.unitsPerEm)])]);
  dictionary.entries.set(pdfName('W').bytes, pdfArray(widths));
  document.set(cidFont, dictionary);
  document.set(program, {
    kind: 'stream',
    dictionary: new PdfDictionaryEntries([[pdfName('Subtype').bytes, pdfName('CIDFontType0C')]]),
    data: font.table('CFF ') ?? new Uint8Array(),
  });
  return document.save({ mode: 'full' }).toBytes();
};

// Whether each renderer's raster differs from its raster of the blank page, so that equal rasters are not two blank pages.
const paintsIn = (drawn: Record<string, string>, blank: Record<string, string>): Record<string, boolean> =>
  Object.fromEntries(Object.entries(drawn).map(([renderer, digest]) => [renderer, digest !== blank[renderer]]));
const PAINTED = { ghostscript: true, mupdf: true, poppler: true };

const unspaced = (text: string): string => text.replaceAll(/\s/gu, '');

// The keying of each installed face whose file name ends with `suffix`.
const keyings = async (suffix: string): Promise<Array<string | undefined>> =>
  Promise.all(
    INSTALLED.filter(([file]) => file.endsWith(suffix)).map(async ([file, face]) => {
      const internals = openTypeInternalsOf(await faceOf(file, face));
      return internals?.outlines === 'cff' ? internals.cff.keying : undefined;
    }),
  );

describe('every installed CFF face', () => {
  it('includes the CID-keyed Noto CJK faces and the name-keyed URW base35 faces', async () => {
    expect(await keyings('/NotoSansCJK-Regular.ttc')).toStrictEqual(Array.from({ length: 10 }, () => 'cid'));
    expect(await keyings('/NimbusSans-Regular.otf')).toStrictEqual(['name']);
    expect(CFF2_INSTALLED.filter(isRequiredFamily)).toStrictEqual([]);
  });

  it.for(CFF2_INSTALLED)(
    'renders no page of %s face %i, whose CFF2 outlines parseOpenTypeFont refuses by design with font-cff2',
    async ([file, face], context) => {
      const bytes = new Uint8Array(await readFile(file));
      expect(() => parseOpenTypeFont(bytes, { face })).toThrow(expect.objectContaining({ name: 'UnsupportedFeatureError', reason: 'font-cff2' }));
      context.skip('parseOpenTypeFont refuses CFF2 outlines by design with font-cff2');
    },
  );

  // A name-keyed font of 2,048 units to the em, whose FontMatrix of 1 / 2,048 the converted program keeps in its Top DICT alone: no installed face the oracle job has takes that shape.
  it('renders a name-keyed font with a Top DICT FontMatrix of 1 / 2,048 as its whole CFF table', async () => {
    const font = parseOpenTypeFont(
      syntheticCff({
        name: 'Converted-Regular',
        unitsPerEm: 2048,
        glyphs: [
          { advance: 1024, box: [100, 0, 900, 1400] },
          ...Array.from({ length: 30 }, (_, index) => ({
            advance: 1200 + 20 * index,
            box: [60 + 10 * index, -200, 1000 + 25 * index, 1500 - 10 * index] as const,
          })),
        ],
        characters: [[0x41, 1]],
        subroutineDepth: 3,
      }),
    );
    const page = glyphPage(font);
    const [drawn, whole, blank] = await Promise.all([renders(page.bytes, 100), renders(wholeFontPage(page, font), 100), renders(page.blank, 100)]);
    expect([drawn.ghostscriptProblems, whole.ghostscriptProblems]).toStrictEqual([[], []]);
    expect(drawn.rasters).toStrictEqual(whole.rasters);
    expect(paintsIn(drawn.rasters, blank.rasters)).toStrictEqual(PAINTED);
  });

  // Glyph 1 calls global subroutines nested 11 deep, past the limit of 10 the walk keeps to and within the 16 FreeType allows, so the program keeps every subroutine whole; glyph 2 calls global 12 alone, which a pruned program would renumber.
  it('renders a CID-keyed font with a glyph whose walk stops before its end as its whole CFF table', async () => {
    const deep = Array.from({ length: 11 }, (_, index) => (index === 10 ? [248, 136, 6, 248, 136, 7, 11] : [33 + index, 29, 11]));
    const font = parseOpenTypeFont(
      syntheticCff({
        name: 'Nested-Regular',
        unitsPerEm: 1000,
        glyphs: [
          { advance: 500, data: [139, 139, 21, 239, 239, 39, 6, 14] },
          { advance: 600, box: [0, 0, 500, 500], data: [139, 139, 21, 32, 29, 252, 136, 6, 14] },
          { advance: 600, box: [0, 0, 500, 500], data: [139, 139, 21, 44, 29, 252, 136, 6, 14] },
        ],
        characters: [
          [0x41, 1],
          [0x42, 2],
        ],
        globalSubrs: [...deep, [248, 136, 6, 11], [248, 136, 6, 248, 136, 7, 11]],
        keying: { kind: 'cid', fontDicts: [{}] },
      }),
    );
    const page = shownPage(font, ['ABBA']);
    const [drawn, whole, blank] = await Promise.all([renders(page.bytes, 100), renders(wholeFontPage(page, font), 100), renders(page.blank, 100)]);
    expect([drawn.ghostscriptProblems, whole.ghostscriptProblems]).toStrictEqual([[], []]);
    expect(drawn.rasters).toStrictEqual(whole.rasters);
    expect(paintsIn(drawn.rasters, blank.rasters)).toStrictEqual(PAINTED);
  });

  // Tolerance: none; every raster must equal the reference's byte for byte. A page of Japanese and one of Latin are drawn where the face maps every character of them.
  it.each(INSTALLED)(
    "renders a page of Japanese, of Latin and of 1,000 distinct glyphs of %s face %i as the whole CFF table under the font's own codes, and extracts their text",
    async (file, face) => {
      const font = await faceOf(file, face);
      const maps = (text: string): boolean => Array.from(text).every(character => font.glyphId(character.codePointAt(0) ?? 0) !== 0);
      const pages = [...(maps(SHOWN) ? [shownPage(font, [SHOWN])] : []), ...(maps(LATIN) ? [shownPage(font, [LATIN])] : []), glyphPage(font)];
      for (const page of pages) {
        const [drawn, whole, blank] = await Promise.all([renders(page.bytes, 100), renders(wholeFontPage(page, font), 100), renders(page.blank, 100)]);
        expect([drawn.ghostscriptProblems, whole.ghostscriptProblems]).toStrictEqual([[], []]);
        expect(drawn.rasters).toStrictEqual(whole.rasters);
        expect(paintsIn(drawn.rasters, blank.rasters)).toStrictEqual(PAINTED);
        const [poppler, mupdf] = await withFile(page.bytes, 'text.pdf', async path =>
          Promise.all([runText('pdftotext', ['-raw', path, '-']), runText('mutool', ['draw', '-F', 'txt', '-o', '-', path])]),
        );
        expect([unspaced(poppler), unspaced(mupdf)]).toStrictEqual([unspaced(page.lines.join('')), unspaced(page.lines.join(''))]);
      }
    },
    300_000,
  );
});
