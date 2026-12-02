import type { PdfReference } from '../../object/pdfObject.ts';
import type { TrueTypeFont } from '../fontFile/parseTrueTypeFont.ts';

import { mkdtempDisposable, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { runChecked, runText, runTool } from '../../../../../scripts/readerOracle.ts';
import { loadDocument } from '../../document/loadDocument.ts';
import { createDocument } from '../../document/pdfDocument.ts';
import { rect } from '../../document/rect.ts';
import { inflateZlib } from '../../flate/inflate.ts';
import { md5 } from '../../hash/md5.ts';
import { pt } from '../../length/length.ts';
import { pdfInteger, pdfName, pdfReference } from '../../object/pdfObject.ts';
import { contiguousStreamBytes } from '../../object/streamBytes.ts';
import { parseTrueTypeFont } from '../fontFile/parseTrueTypeFont.ts';

import { embedFont } from './embedFont.ts';

// The devcontainer and the CI oracle job install fonts-ipafont-gothic.
const IPA_GOTHIC = '/usr/share/fonts/opentype/ipafont-gothic/ipag.ttf';

// ASCII, kana, kanji and fullwidth forms, with a repeated character and a space, on two lines.
const LINES = ['Proof 校正 OK', 'テスト ＡＢＣ 校'] as const;

const source = new Uint8Array(await readFile(IPA_GOTHIC));
const FONT = parseTrueTypeFont(source);

const digest = (bytes: Uint8Array): string => [...md5(bytes)].map(byte => byte.toString(16).padStart(2, '0')).join('');

// A page showing the two lines in the font, or nothing.
const textPdf = (font: TrueTypeFont | undefined): Uint8Array => {
  const document = createDocument();
  const page = document.addPage({ mediaBox: rect(pt(0), pt(0), pt(240), pt(80)) });
  if (font !== undefined) {
    const handle = embedFont(document, font, { embeddingRights: 'granted' });
    page.draw(content => {
      content.text(writer => {
        writer.font(handle, 18);
        writer.matrix(1, 0, 0, 1, 10, 50);
        writer.show(LINES[0]);
      });
      content.text(writer => {
        writer.font(handle, 18);
        writer.matrix(1, 0, 0, 1, 10, 20);
        writer.show(LINES[1]);
      });
    });
  }
  return document.save().toBytes();
};

const fontFileReference = (bytes: Uint8Array): PdfReference => {
  const document = loadDocument(bytes);
  for (let number = 1; number < 20; number++) {
    const object = document.get(pdfReference(number, 0));
    if (object.kind === 'dictionary' && object.entries.get(pdfName('Type').bytes)?.kind === 'name') {
      const program = object.entries.get(pdfName('FontFile2').bytes);
      if (program?.kind === 'reference') {
        return program;
      }
    }
  }
  throw new Error('the document has no FontFile2');
};

// The same document with the font's whole file as its program in place of the subset.
const withWholeFont = (bytes: Uint8Array): Uint8Array => {
  const document = loadDocument(bytes);
  const reference = fontFileReference(bytes);
  document.replaceStreamData(reference, source, { filter: 'FlateDecode' });
  const stream = document.get(reference);
  if (stream.kind !== 'stream') {
    throw new Error('FontFile2 is not a stream');
  }
  stream.dictionary.set(pdfName('Length1').bytes, pdfInteger(source.length));
  document.set(reference, stream);
  return document.save({ mode: 'full' }).toBytes();
};

const subsetProgram = (bytes: Uint8Array): Uint8Array => {
  const stream = loadDocument(bytes).get(fontFileReference(bytes));
  if (stream.kind !== 'stream') {
    throw new Error('FontFile2 is not a stream');
  }
  return inflateZlib(contiguousStreamBytes(stream.data)).data;
};

const withFile = async <T>(bytes: Uint8Array, name: string, use: (file: string) => Promise<T>): Promise<T> => {
  await using directory = await mkdtempDisposable(path.join(tmpdir(), 'pdfwright-embed-'));
  const file = path.join(directory.path, name);
  await writeFile(file, bytes);
  return await use(file);
};

// Grayscale rasters without metadata, so that equal pixels give equal bytes.
const renders = async (bytes: Uint8Array, dpi: number): Promise<Record<string, string>> =>
  withFile(bytes, 'page.pdf', async file => {
    const [ghostscript, mupdf, poppler] = await Promise.all([
      runChecked('gs', ['-q', '-dSAFER', '-dNOPAUSE', '-dBATCH', '-sDEVICE=pgmraw', `-r${String(dpi)}`, '-sOutputFile=-', file]),
      runChecked('mutool', ['draw', '-q', '-r', String(dpi), '-c', 'gray', '-F', 'pgm', '-o', '-', file]),
      runChecked('pdftoppm', ['-r', String(dpi), '-gray', '-singlefile', file]),
    ]);
    return { ghostscript: digest(ghostscript.stdout), mupdf: digest(mupdf.stdout), poppler: digest(poppler.stdout) };
  });

// FreeType through Python's ctypes, from the libfreetype6 that Ghostscript and MuPDF use: num_glyphs, then for each glyph ID the result of FT_Load_Glyph and FT_Get_Advance with FT_LOAD_NO_SCALE.
const FREETYPE_SCRIPT = String.raw`
import ctypes, ctypes.util, json, sys
ft = ctypes.CDLL(ctypes.util.find_library('freetype'))
class Face(ctypes.Structure):
    _fields_ = [('num_faces', ctypes.c_long), ('face_index', ctypes.c_long), ('face_flags', ctypes.c_long), ('style_flags', ctypes.c_long), ('num_glyphs', ctypes.c_long)]
handle = ctypes.c_void_p()
if ft.FT_Init_FreeType(ctypes.byref(handle)) != 0:
    sys.exit('FT_Init_FreeType failed')
face = ctypes.POINTER(Face)()
error = ft.FT_New_Face(handle, sys.argv[1].encode(), 0, ctypes.byref(face))
if error != 0:
    sys.exit('FT_New_Face failed with error ' + str(error))
glyphs = []
for glyph in sys.argv[2:]:
    loaded = ft.FT_Load_Glyph(face, ctypes.c_uint(int(glyph)), ctypes.c_int32(1))
    advance = ctypes.c_long()
    got = ft.FT_Get_Advance(face, ctypes.c_uint(int(glyph)), ctypes.c_int32(1), ctypes.byref(advance))
    glyphs.append([loaded, got, advance.value])
print(json.dumps({'numGlyphs': face.contents.num_glyphs, 'glyphs': glyphs}))
`;

const SUBSET = textPdf(FONT);

// The lines of extracted text; pdftotext and MuPDF put blank lines or a form feed between blocks and pages.
const lines = (text: string): Array<string> => text.split(/[\n\f]/u).filter(line => line.length > 0);

describe('embedFont against qpdf, Ghostscript, MuPDF, Poppler and FreeType', () => {
  it('writes a file qpdf checks without warnings, created and with text appended to a loaded copy', async () => {
    const loaded = loadDocument(SUBSET);
    const handle = embedFont(loaded, FONT, { embeddingRights: 'granted' });
    loaded.page(0).appendContent(content => {
      content.text(writer => {
        writer.font(handle, 9);
        writer.matrix(1, 0, 0, 1, 150, 5);
        writer.show('追記 OK');
      });
    });
    for (const bytes of [SUBSET, loaded.save().toBytes(), loaded.save({ mode: 'full' }).toBytes()]) {
      const output = await withFile(bytes, 'check.pdf', async file => runText('qpdf', ['--check', file]));
      expect(output).toContain('No syntax or stream encoding errors found');
    }
  });

  it.each([150, 600])('renders the subset as each renderer renders the whole font at %i dpi', async dpi => {
    const [subset, whole, blank] = await Promise.all([renders(SUBSET, dpi), renders(withWholeFont(SUBSET), dpi), renders(textPdf(undefined), dpi)]);
    expect(subset).toStrictEqual(whole);
    // The text paints something in every renderer, so equal rasters are not two blank pages.
    for (const renderer of ['ghostscript', 'mupdf', 'poppler'] as const) {
      expect([renderer, subset[renderer] === blank[renderer]]).toStrictEqual([renderer, false]);
    }
  });

  it('extracts the text with pdftotext and MuPDF, and MuPDF reports nothing drawing it that it does not report for a blank page', async () => {
    const [poppler, mupdf, draw] = await withFile(SUBSET, 'text.pdf', async file =>
      Promise.all([
        runText('pdftotext', ['-raw', file, '-']),
        runText('mutool', ['draw', '-F', 'txt', '-o', '-', file]),
        runTool('mutool', ['draw', '-q', '-o', '/dev/null', file]),
      ]),
    );
    expect(lines(poppler)).toStrictEqual([...LINES]);
    expect(lines(mupdf)).toStrictEqual([...LINES]);
    // A MuPDF built without ICC support says so on every run, so the blank page's report is the baseline.
    const blank = await withFile(textPdf(undefined), 'blank.pdf', async file => runTool('mutool', ['draw', '-q', '-o', '/dev/null', file]));
    expect(draw).toStrictEqual(blank);
    expect(draw.code).toBe(0);
  });

  it('writes a program FreeType loads, with the advance of every glyph shown', async () => {
    const shown = [...new Set(Array.from(LINES.join(''), character => FONT.glyphId(character.codePointAt(0) ?? 0)))];
    const report = await withFile(subsetProgram(SUBSET), 'subset.ttf', async file =>
      runText('python3', ['-I', '-c', FREETYPE_SCRIPT, file, ...shown.map(String)]),
    );
    const parsed: unknown = JSON.parse(report);
    expect(parsed).toStrictEqual({ numGlyphs: FONT.glyphCount, glyphs: shown.map(glyph => [0, 0, FONT.advanceWidth(glyph)]) });
    // fc-query reads the subset through FreeType too.
    const query = await withFile(subsetProgram(SUBSET), 'subset.ttf', async file => runTool('fc-query', [file]));
    expect(query.code).toBe(0);
  });
});
