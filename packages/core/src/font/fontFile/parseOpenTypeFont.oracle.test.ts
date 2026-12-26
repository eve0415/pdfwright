import type { OpenTypeFont } from './parseOpenTypeFont.ts';

import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { text as streamText } from 'node:stream/consumers';

import { describe, expect, it } from 'vitest';

import { syntheticTrueType } from '../../testing/syntheticTrueType.ts';
import { woffFile } from '../testing/woffFile.ts';

import { listFontFaces } from './listFontFaces.ts';
import { parseOpenTypeFont } from './parseOpenTypeFont.ts';

// The devcontainer and the CI oracle job install fonts-ipafont-gothic and fonts-noto-cjk, and Ghostscript, whose libgs10-common depends on fonts-urw-base35.
const IPA_GOTHIC = '/usr/share/fonts/opentype/ipafont-gothic/ipag.ttf';
const IPA_P_GOTHIC = '/usr/share/fonts/opentype/ipafont-gothic/ipagp.ttf';
// Collections of CID-keyed CFF faces that share one CFF table.
const NOTO_SANS_CJK = '/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc';
const NOTO_SERIF_CJK_BOLD = '/usr/share/fonts/opentype/noto/NotoSerifCJK-Bold.ttc';
// Name-keyed CFF fonts.
const NIMBUS_SANS = '/usr/share/fonts/opentype/urw-base35/NimbusSans-Regular.otf';
const C059 = '/usr/share/fonts/opentype/urw-base35/C059-Roman.otf';

// ASCII, kana, kanji, fullwidth forms, the astral kanji U+20B9F and U+2000B, and U+1F600, which neither IPA font maps.
const CODE_POINTS = [
  0x20, 0x30, 0x41, 0x57, 0x69, 0x6c, 0x30_42, 0x30_ab, 0x30_fc, 0x4e_00, 0x5b_57, 0x6f_22, 0xff_01, 0xff_21, 0x2_0b_9f, 0x2_00_0b, 0x1_f6_00,
];

/** What FreeType reports for a face: FT_Get_Postscript_Name, FT_FaceRec units_per_EM, ascender, descender, height, num_glyphs and num_faces, and per code point FT_Get_Char_Index and FT_Get_Advance with FT_LOAD_NO_SCALE. */
interface FreeTypeFace {
  readonly postScriptName: string;
  readonly unitsPerEm: number;
  readonly ascender: number;
  readonly descender: number;
  readonly height: number;
  readonly numGlyphs: number;
  readonly numFaces: number;
  readonly glyphs: ReadonlyArray<readonly [number, number]>;
}

// FreeType through Python's ctypes, from the libfreetype6 that Ghostscript and MuPDF use; the FT_FaceRec fields up to height are declared in the order freetype.h gives them, and the face index is FT_New_Face's third argument.
const FREETYPE_SCRIPT = String.raw`
import ctypes, ctypes.util, json, struct, sys
library = ctypes.util.find_library('freetype')
if library is None:
    sys.exit('libfreetype is not installed')
ft = ctypes.CDLL(library)
class Generic(ctypes.Structure):
    _fields_ = [('data', ctypes.c_void_p), ('finalizer', ctypes.c_void_p)]
class BBox(ctypes.Structure):
    _fields_ = [(name, ctypes.c_long) for name in ('xMin', 'yMin', 'xMax', 'yMax')]
class GlyphMetrics(ctypes.Structure):
    _fields_ = [(name, ctypes.c_long) for name in ('width', 'height', 'horiBearingX', 'horiBearingY', 'horiAdvance', 'vertBearingX', 'vertBearingY', 'vertAdvance')]
class GlyphSlot(ctypes.Structure):
    _fields_ = [('library', ctypes.c_void_p), ('face', ctypes.c_void_p), ('next', ctypes.c_void_p), ('glyph_index', ctypes.c_uint), ('generic', Generic), ('metrics', GlyphMetrics)]
class Face(ctypes.Structure):
    _fields_ = [('num_faces', ctypes.c_long), ('face_index', ctypes.c_long), ('face_flags', ctypes.c_long), ('style_flags', ctypes.c_long), ('num_glyphs', ctypes.c_long), ('family_name', ctypes.c_char_p), ('style_name', ctypes.c_char_p), ('num_fixed_sizes', ctypes.c_int), ('available_sizes', ctypes.c_void_p), ('num_charmaps', ctypes.c_int), ('charmaps', ctypes.c_void_p), ('generic', Generic), ('bbox', BBox), ('units_per_EM', ctypes.c_ushort), ('ascender', ctypes.c_short), ('descender', ctypes.c_short), ('height', ctypes.c_short), ('max_advance_width', ctypes.c_short), ('max_advance_height', ctypes.c_short), ('underline_position', ctypes.c_short), ('underline_thickness', ctypes.c_short), ('glyph', ctypes.POINTER(GlyphSlot))]
handle = ctypes.c_void_p()
if ft.FT_Init_FreeType(ctypes.byref(handle)) != 0:
    sys.exit('FT_Init_FreeType failed')
face = ctypes.POINTER(Face)()
if ft.FT_New_Face(handle, sys.argv[1].encode(), ctypes.c_long(int(sys.argv[2])), ctypes.byref(face)) != 0:
    sys.exit('FT_New_Face failed')
ft.FT_Get_Char_Index.restype = ctypes.c_uint
ft.FT_Get_Postscript_Name.restype = ctypes.c_char_p
glyphs = []
record = face.contents
if sys.argv[3] != 'horizontal':
    # FT_FACE_FLAG_VERTICAL indicates that the face has vertical metrics of its own.
    if not record.face_flags & (1 << 5):
        sys.exit('the face has no vertical metrics')
    if sys.argv[3] == 'vertical-vorg':
        # FT_Load_Glyph reports CFF bearings from vmtx. Read the origin table through FT_Load_Sfnt_Table.
        tag = ctypes.c_ulong(int.from_bytes(b'VORG', 'big'))
        length = ctypes.c_ulong()
        if ft.FT_Load_Sfnt_Table(face, tag, ctypes.c_long(0), None, ctypes.byref(length)) != 0:
            sys.exit('FT_Load_Sfnt_Table could not find VORG')
        data = ctypes.create_string_buffer(length.value)
        if ft.FT_Load_Sfnt_Table(face, tag, ctypes.c_long(0), data, ctypes.byref(length)) != 0:
            sys.exit('FT_Load_Sfnt_Table could not read VORG')
        major, minor, default_origin, count = struct.unpack_from('>HHhH', data)
        if (major, minor) != (1, 0) or length.value != 8 + 4 * count:
            sys.exit('invalid VORG')
        origins = dict(struct.iter_unpack('>Hh', data.raw[8:]))
    for code_point in sys.argv[4:]:
        index = ft.FT_Get_Char_Index(face, ctypes.c_ulong(int(code_point)))
        # FT_LOAD_NO_SCALE and FT_LOAD_VERTICAL_LAYOUT give unhinted vertical metrics in font units.
        if not index or ft.FT_Load_Glyph(face, index, ctypes.c_int32(1 | 16)) != 0:
            sys.exit(f'FT_Load_Glyph failed for code point {code_point}')
        metrics = record.glyph.contents.metrics
        origin = origins.get(index, default_origin) if sys.argv[3] == 'vertical-vorg' else metrics.horiBearingY + metrics.vertBearingY
        glyphs.append([index, metrics.vertAdvance, origin])
    print(json.dumps(glyphs))
    sys.exit(0)
for code_point in sys.argv[4:]:
    index = ft.FT_Get_Char_Index(face, ctypes.c_ulong(int(code_point)))
    advance = ctypes.c_long()
    # FT_LOAD_NO_SCALE (1) gives the advance in font units.
    if ft.FT_Get_Advance(face, index, ctypes.c_int32(1), ctypes.byref(advance)) != 0:
        sys.exit('FT_Get_Advance failed')
    glyphs.append([index, advance.value])
print(json.dumps({'postScriptName': ft.FT_Get_Postscript_Name(face).decode(), 'unitsPerEm': record.units_per_EM, 'ascender': record.ascender, 'descender': record.descender, 'height': record.height, 'numGlyphs': record.num_glyphs, 'numFaces': record.num_faces, 'glyphs': glyphs}))
`;

const isFace = (value: unknown): value is FreeTypeFace =>
  typeof value === 'object' && value !== null && 'unitsPerEm' in value && 'glyphs' in value && Array.isArray(value.glyphs);

const freeTypeOutput = async (
  file: string,
  face: number,
  metrics: 'horizontal' | 'vertical' | 'vertical-vorg',
  codePoints: ReadonlyArray<number>,
): Promise<string> => {
  const child = spawn('python3', ['-I', '-c', FREETYPE_SCRIPT, file, String(face), metrics, ...codePoints.map(String)]);
  const [stdout, stderr] = await Promise.all([streamText(child.stdout), streamText(child.stderr), once(child, 'close')]);
  if (child.exitCode !== 0) {
    throw new Error(`FreeType could not read ${file}: ${stderr}`);
  }
  return stdout;
};

const freeType = async (file: string, codePoints: ReadonlyArray<number> = [], face = 0): Promise<FreeTypeFace> => {
  const parsed: unknown = JSON.parse(await freeTypeOutput(file, face, 'horizontal', codePoints));
  if (!isFace(parsed)) {
    throw new Error(`unexpected FreeType output: ${JSON.stringify(parsed)}`);
  }
  return parsed;
};

const ours = (font: OpenTypeFont, codePoints: ReadonlyArray<number>, numFaces = 1): FreeTypeFace => ({
  postScriptName: font.postScriptName ?? '',
  unitsPerEm: font.unitsPerEm,
  ascender: font.ascent,
  descender: font.descent,
  height: font.ascent - font.descent + font.lineGap,
  numGlyphs: font.glyphCount,
  numFaces,
  glyphs: codePoints.map(codePoint => [font.glyphId(codePoint), font.advanceWidth(font.glyphId(codePoint))] as const),
});

const withTemporary = async <T>(bytes: Uint8Array, name: string, use: (file: string) => Promise<T>): Promise<T> => {
  const directory = await mkdtemp(path.join(tmpdir(), 'pdfwright-font-'));
  try {
    const file = path.join(directory, name);
    await writeFile(file, bytes);
    return await use(file);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
};

describe('vertical glyph metrics against FreeType', () => {
  it.each([
    ['IPAGothic', IPA_GOTHIC, 0, 'vertical', [0x41, 0x61, 0x30_42, 0x6f_22]],
    ['Noto Sans CJK JP', NOTO_SANS_CJK, 0, 'vertical-vorg', [0x41, 0x21_03, 0x30_31, 0x6c_38]],
    ['Noto Serif CJK KR', NOTO_SERIF_CJK_BOLD, 1, 'vertical-vorg', [0x41, 0x21_03, 0x30_31, 0x6c_38]],
  ] as const)('reads vertical advances and origins in %s', async (_name, file, face, referenceMetrics, codePoints) => {
    const reference: unknown = JSON.parse(await freeTypeOutput(file, face, referenceMetrics, codePoints));
    const font = parseOpenTypeFont(new Uint8Array(await readFile(file)), { face });
    const metrics = codePoints.map(codePoint => {
      const glyph = font.glyphId(codePoint);
      const vertical = font.verticalMetrics(glyph);
      return [glyph, vertical?.advanceHeight, vertical?.originY];
    });
    expect(metrics).toStrictEqual(reference);
    expect(new Set(metrics.map(([, advance]) => advance)).size).toBeGreaterThanOrEqual(referenceMetrics === 'vertical-vorg' ? 2 : 1);
    expect(new Set(metrics.map(([, , origin]) => origin)).size).toBeGreaterThan(1);
  });
});

describe('TrueType font files against FreeType', () => {
  it.each([IPA_GOTHIC, IPA_P_GOTHIC])('reads the metrics and glyph mapping of %s', async file => {
    const bytes = new Uint8Array(await readFile(file));
    const font = parseOpenTypeFont(bytes);
    const reference = await freeType(file, CODE_POINTS);
    expect(ours(font, CODE_POINTS)).toStrictEqual(reference);
    // The sample maps astral code points and gives glyphs of different advances, so neither a BMP-only nor a fixed-pitch reading passes.
    expect(new Set(reference.glyphs.map(([, advance]) => advance)).size).toBeGreaterThan(file === IPA_P_GOTHIC ? 3 : 1);
    expect(reference.glyphs.at(-3)?.[0]).not.toBe(0);
  });

  it('reads IPAPGothic wrapped as WOFF 1.0 as FreeType reads the WOFF file', async () => {
    const bytes = new Uint8Array(await readFile(IPA_P_GOTHIC));
    const woff = woffFile(bytes);
    const font = parseOpenTypeFont(woff);
    const reference = await withTemporary(woff, 'ipagp.woff', async file => freeType(file, CODE_POINTS));
    expect([font.format, ours(font, CODE_POINTS)]).toStrictEqual(['woff', reference]);
  });

  it('chooses the line metrics FreeType chooses where the OpenType rules agree', async () => {
    const base = {
      name: 'Metrics',
      glyphs: [{ advance: 500 }, { advance: 600, box: [0, -100, 500, 700] as const }],
      characters: [[0x41, 1] as const],
      lineGap: 10,
    };
    const os2 = { typoAscender: 800, typoDescender: -200, typoLineGap: 70, winAscent: 1000, winDescent: 400 };
    const cases = [
      { ...base, ascender: 900, descender: -300, os2: { ...os2, fsSelection: 0x40 } },
      { ...base, ascender: 900, descender: -300, os2: { ...os2, fsSelection: 0xc0 } },
      { ...base, ascender: 0, descender: 0, os2: { ...os2, fsSelection: 0x40 } },
      { ...base, ascender: 0, descender: 0, os2: { ...os2, typoAscender: 0, typoDescender: 0 } },
      { ...base, ascender: 900, descender: -300, omit: ['OS/2'] },
    ];
    for (const options of cases) {
      const bytes = syntheticTrueType(options);
      const reference = await withTemporary(bytes, 'metrics.ttf', async file => freeType(file, [0x41]));
      expect(ours(parseOpenTypeFont(bytes), [0x41])).toStrictEqual(reference);
    }
  });
});

describe('CFF font files against FreeType', () => {
  it.each([NOTO_SANS_CJK, NOTO_SERIF_CJK_BOLD])('reads every face of %s', async file => {
    const bytes = new Uint8Array(await readFile(file));
    const faces = listFontFaces(bytes);
    expect(faces.length).toBeGreaterThan(1);
    for (const { index } of faces) {
      const font = parseOpenTypeFont(bytes, { face: index });
      const reference = await freeType(file, CODE_POINTS, index);
      expect([font.outlines, ours(font, CODE_POINTS, faces.length)]).toStrictEqual(['cff', reference]);
    }
  });

  it.each([NIMBUS_SANS, C059])('reads the name-keyed font %s and its WOFF 1.0 wrapping', async file => {
    const bytes = new Uint8Array(await readFile(file));
    const font = parseOpenTypeFont(bytes);
    const reference = await freeType(file, CODE_POINTS);
    expect([font.outlines, ours(font, CODE_POINTS)]).toStrictEqual(['cff', reference]);
    // The Latin sample gives glyphs of different advances, so a fixed advance does not pass.
    expect(new Set(reference.glyphs.map(([, advance]) => advance)).size).toBeGreaterThan(3);
    const woff = woffFile(bytes);
    const wrapped = await withTemporary(woff, 'font.woff', async temporary => freeType(temporary, CODE_POINTS));
    expect([parseOpenTypeFont(woff).format, ours(parseOpenTypeFont(woff), CODE_POINTS)]).toStrictEqual(['woff', wrapped]);
  });
});
