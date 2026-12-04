import type { OpenTypeFont } from './parseOpenTypeFont.ts';

import { mkdtempDisposable, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { runText, runTool } from '../../../../../scripts/readerOracle.ts';
import { loadDocument } from '../../document/loadDocument.ts';
import { createDocument } from '../../document/pdfDocument.ts';
import { rect } from '../../document/rect.ts';
import { pt } from '../../length/length.ts';
import { pdfName, pdfReference } from '../../object/pdfObject.ts';
import { embedFont } from '../embed/embedFont.ts';

import { listFontFaces } from './listFontFaces.ts';
import { parseOpenTypeFont } from './parseOpenTypeFont.ts';

// The devcontainer and the CI oracle job install fonts-wqy-zenhei, a TrueType collection of three faces that share their glyf, loca and hmtx tables.
const ZEN_HEI = '/usr/share/fonts/truetype/wqy/wqy-zenhei.ttc';

// ASCII, kana, kanji and fullwidth forms, and U+1F600, which the font does not map; the faces map A to different glyphs of different advances.
const CODE_POINTS = [0x20, 0x41, 0x57, 0x69, 0x30_42, 0x30_ab, 0x4e_00, 0x68_21, 0x6b_63, 0xff_21, 0x1_f6_00];

const LINES = ['Proof 校正 OK', 'テスト ＡＢＣ', 'Sharp 文字'] as const;

/** What FreeType reports for one face of a file: num_faces, FT_Get_Postscript_Name, family_name, units_per_EM, num_glyphs, and per code point FT_Get_Char_Index and FT_Get_Advance with FT_LOAD_NO_SCALE. */
interface FreeTypeFace {
  readonly numFaces: number;
  readonly postScriptName: string;
  readonly familyName: string;
  readonly unitsPerEm: number;
  readonly numGlyphs: number;
  readonly glyphs: ReadonlyArray<readonly [number, number]>;
}

// FreeType through Python's ctypes, from the libfreetype6 that Ghostscript and MuPDF use; the FT_FaceRec fields up to units_per_EM are declared in the order freetype.h gives them, and the face index is FT_New_Face's third argument.
const FREETYPE_SCRIPT = String.raw`
import ctypes, ctypes.util, json, sys
library = ctypes.util.find_library('freetype')
if library is None:
    sys.exit('libfreetype is not installed')
ft = ctypes.CDLL(library)
class Generic(ctypes.Structure):
    _fields_ = [('data', ctypes.c_void_p), ('finalizer', ctypes.c_void_p)]
class BBox(ctypes.Structure):
    _fields_ = [(name, ctypes.c_long) for name in ('xMin', 'yMin', 'xMax', 'yMax')]
class Face(ctypes.Structure):
    _fields_ = [('num_faces', ctypes.c_long), ('face_index', ctypes.c_long), ('face_flags', ctypes.c_long), ('style_flags', ctypes.c_long), ('num_glyphs', ctypes.c_long), ('family_name', ctypes.c_char_p), ('style_name', ctypes.c_char_p), ('num_fixed_sizes', ctypes.c_int), ('available_sizes', ctypes.c_void_p), ('num_charmaps', ctypes.c_int), ('charmaps', ctypes.c_void_p), ('generic', Generic), ('bbox', BBox), ('units_per_EM', ctypes.c_ushort)]
handle = ctypes.c_void_p()
if ft.FT_Init_FreeType(ctypes.byref(handle)) != 0:
    sys.exit('FT_Init_FreeType failed')
face = ctypes.POINTER(Face)()
if ft.FT_New_Face(handle, sys.argv[1].encode(), ctypes.c_long(int(sys.argv[2])), ctypes.byref(face)) != 0:
    sys.exit('FT_New_Face failed')
ft.FT_Get_Char_Index.restype = ctypes.c_uint
ft.FT_Get_Postscript_Name.restype = ctypes.c_char_p
glyphs = []
for code_point in sys.argv[3:]:
    index = ft.FT_Get_Char_Index(face, ctypes.c_ulong(int(code_point)))
    advance = ctypes.c_long()
    # FT_LOAD_NO_SCALE (1) gives the advance in font units.
    if ft.FT_Get_Advance(face, index, ctypes.c_int32(1), ctypes.byref(advance)) != 0:
        sys.exit('FT_Get_Advance failed')
    glyphs.append([index, advance.value])
record = face.contents
print(json.dumps({'numFaces': record.num_faces, 'postScriptName': ft.FT_Get_Postscript_Name(face).decode(), 'familyName': record.family_name.decode(), 'unitsPerEm': record.units_per_EM, 'numGlyphs': record.num_glyphs, 'glyphs': glyphs}))
`;

const isFace = (value: unknown): value is FreeTypeFace =>
  typeof value === 'object' && value !== null && 'numFaces' in value && 'glyphs' in value && Array.isArray(value.glyphs);

const freeType = async (face: number): Promise<FreeTypeFace> => {
  const output = await runText('python3', ['-I', '-c', FREETYPE_SCRIPT, ZEN_HEI, String(face), ...CODE_POINTS.map(String)]);
  const parsed: unknown = JSON.parse(output);
  if (!isFace(parsed)) {
    throw new Error(`unexpected FreeType output: ${output}`);
  }
  return parsed;
};

const ours = (font: OpenTypeFont, numFaces: number): FreeTypeFace => ({
  numFaces,
  postScriptName: font.postScriptName ?? '',
  familyName: font.familyName ?? '',
  unitsPerEm: font.unitsPerEm,
  numGlyphs: font.glyphCount,
  glyphs: CODE_POINTS.map(codePoint => [font.glyphId(codePoint), font.advanceWidth(font.glyphId(codePoint))] as const),
});

const bytes = new Uint8Array(await readFile(ZEN_HEI));

// A page showing one line in each font given, or a blank page.
const textPdf = (fonts: ReadonlyArray<OpenTypeFont>): Uint8Array => {
  const document = createDocument();
  const page = document.addPage({ mediaBox: rect(pt(0), pt(0), pt(240), pt(110)) });
  const handles = fonts.map(font => embedFont(document, font));
  page.draw(content => {
    for (const [index, handle] of handles.entries()) {
      content.text(writer => {
        writer.font(handle, 18);
        writer.matrix(1, 0, 0, 1, 10, 80 - 30 * index);
        writer.show(LINES[index] ?? '');
      });
    }
  });
  return document.save().toBytes();
};

// Face 0 selected by index, and the Mono and Sharp faces selected by name.
const PDF = textPdf([
  parseOpenTypeFont(bytes, { face: 0 }),
  parseOpenTypeFont(bytes, { face: 'WenQuanYiZenHeiMono' }),
  parseOpenTypeFont(bytes, { face: 'WenQuanYiZenHeiSharp' }),
]);
const BLANK = textPdf([]);

// The same document with every FontFile2 program's bytes replaced by zeros, which a renderer cannot load.
const withDamagedPrograms = (pdf: Uint8Array): Uint8Array => {
  const document = loadDocument(pdf);
  for (let number = 1; number < 40; number++) {
    const object = document.get(pdfReference(number, 0));
    const program = object.kind === 'dictionary' ? object.entries.get(pdfName('FontFile2').bytes) : undefined;
    if (program?.kind === 'reference') {
      document.replaceStreamData(program, new Uint8Array(1000), { filter: 'FlateDecode' });
    }
  }
  return document.save({ mode: 'full' }).toBytes();
};

const withFile = async <T>(pdf: Uint8Array, use: (file: string) => Promise<T>): Promise<T> => {
  await using directory = await mkdtempDisposable(path.join(tmpdir(), 'pdfwright-collection-'));
  const file = path.join(directory.path, 'page.pdf');
  await writeFile(file, pdf);
  return await use(file);
};

// Ghostscript without -q, which would suppress its font loading and substitution messages. It writes "Loading font … (or substitute)" to standard output and its summary of errors, such as "An embedded font is invalid", to standard error, so the raster goes to a file and both streams are read.
const ghostscript = async (pdf: Uint8Array): Promise<{ readonly code: number; readonly raster: Uint8Array; readonly messages: ReadonlyArray<string> }> =>
  withFile(pdf, async file => {
    const raster = path.join(path.dirname(file), 'page.pgm');
    const run = await runTool('gs', ['-dSAFER', '-dNOPAUSE', '-dBATCH', '-sDEVICE=pgmraw', '-r72', `-sOutputFile=${raster}`, file]);
    return {
      code: run.code,
      raster: new Uint8Array(await readFile(raster)),
      messages: run.output.split('\n').filter(line => /substitute|invalid|error/iu.test(line)),
    };
  });

// The lines of extracted text; pdftotext and MuPDF put blank lines or a form feed between blocks and pages.
const lines = (text: string): Array<string> => text.split(/[\n\f]/u).filter(line => line.length > 0);

describe('font collections against FreeType, pdffonts, MuPDF and Ghostscript', () => {
  it('lists the faces FreeType opens, with their PostScript and family names', async () => {
    const references = await Promise.all([0, 1, 2].map(async face => freeType(face)));
    expect(listFontFaces(bytes)).toStrictEqual(
      references.map((reference, index) => ({ index, postScriptName: reference.postScriptName, familyName: reference.familyName, outlines: 'truetype' })),
    );
    expect(references.map(reference => reference.numFaces)).toStrictEqual([3, 3, 3]);
  });

  it.each([0, 1, 2])('reads face %i by index and by name as FreeType reads it', async face => {
    const reference = await freeType(face);
    const byIndex = parseOpenTypeFont(bytes, { face });
    const byName = parseOpenTypeFont(bytes, { face: reference.postScriptName });
    expect([ours(byIndex, 3), ours(byName, 3)]).toStrictEqual([reference, reference]);
  });

  it('maps A to different glyphs of different advances in the regular and Mono faces', async () => {
    const [regular, mono] = await Promise.all([freeType(0), freeType(1)]);
    const a = CODE_POINTS.indexOf(0x41);
    expect(regular.glyphs[a]?.[0]).not.toBe(mono.glyphs[a]?.[0]);
    expect(regular.glyphs[a]?.[1]).not.toBe(mono.glyphs[a]?.[1]);
  });

  it('embeds three faces that pdffonts lists as embedded subset CID TrueType fonts with ToUnicode, and qpdf checks the file', async () => {
    const [fonts, check] = await withFile(PDF, async file => Promise.all([runText('pdffonts', [file]), runText('qpdf', ['--check', file])]));
    const rows = fonts
      .split('\n')
      .slice(2)
      .filter(line => line.length > 0)
      .map(line => line.split(/\s+/u))
      .map(([name = '', ...fields]) => [name.replace(/^[A-Z]{6}\+/u, ''), fields.slice(0, 6).join(' ')]);
    expect(rows).toStrictEqual([
      ['WenQuanYiZenHei', 'CID TrueType Identity-H yes yes yes'],
      ['WenQuanYiZenHeiMono', 'CID TrueType Identity-H yes yes yes'],
      ['WenQuanYiZenHeiSharp', 'CID TrueType Identity-H yes yes yes'],
    ]);
    expect(check).toContain('No syntax or stream encoding errors found');
  });

  it('gives back the text through pdftotext and MuPDF, and MuPDF reports nothing drawing it that it does not report for a blank page', async () => {
    const [poppler, mupdf, draw] = await withFile(PDF, async file =>
      Promise.all([
        runText('pdftotext', ['-raw', file, '-']),
        runText('mutool', ['draw', '-F', 'txt', '-o', '-', file]),
        runTool('mutool', ['draw', '-q', '-o', '/dev/null', file]),
      ]),
    );
    expect([lines(poppler), lines(mupdf)]).toStrictEqual([[...LINES], [...LINES]]);
    const blank = await withFile(BLANK, async file => runTool('mutool', ['draw', '-q', '-o', '/dev/null', file]));
    expect(draw).toStrictEqual(blank);
  });

  it('renders the text in Ghostscript with no font loading or substitution message, which damaged programs do produce', async () => {
    const [drawn, blank, damaged] = await Promise.all([ghostscript(PDF), ghostscript(BLANK), ghostscript(withDamagedPrograms(PDF))]);
    expect([drawn.code, drawn.messages]).toStrictEqual([0, []]);
    expect(drawn.raster).not.toStrictEqual(blank.raster);
    expect([
      damaged.messages.some(line => line.includes('(or substitute)')),
      damaged.messages.some(line => line.includes('An embedded font is invalid')),
    ]).toStrictEqual([true, true]);
  });
});
