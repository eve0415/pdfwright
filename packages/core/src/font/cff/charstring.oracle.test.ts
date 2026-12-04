import { mkdtempDisposable, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { installedCffFaces, isRequiredFamily } from '../../../../../scripts/installedCffFaces.ts';
import { runText } from '../../../../../scripts/readerOracle.ts';
import { syntheticCff } from '../../testing/syntheticCff.ts';
import { openTypeInternalsOf } from '../fontFile/openTypeInternals.ts';
import { parseOpenTypeFont } from '../fontFile/parseOpenTypeFont.ts';

import { checkCffTable } from './cffTable.ts';
import { walkGlyph } from './charstring.ts';

// Every face Fontconfig lists with CFF outlines but those with CFF2 outlines, which parseOpenTypeFont refuses by design and which are skipped below.
const { read: FACES, cff2: CFF2_FACES } = await installedCffFaces();

// FreeType through Python's ctypes, from the libfreetype6 that MuPDF and Poppler use: each glyph loaded unhinted at as many pixels to the em as the font has units, so that its outline is in font units times 64, and the exact bounding box (FT_Outline_Get_BBox) and control box (FT_Outline_Get_CBox) of that outline, or null for a glyph without points. The structures are declared up to the fields read.
const FREETYPE_SCRIPT = String.raw`
import ctypes, ctypes.util, json, sys
ft = ctypes.CDLL(ctypes.util.find_library('freetype'))
class Vector(ctypes.Structure):
    _fields_ = [('x', ctypes.c_long), ('y', ctypes.c_long)]
class BBox(ctypes.Structure):
    _fields_ = [('xMin', ctypes.c_long), ('yMin', ctypes.c_long), ('xMax', ctypes.c_long), ('yMax', ctypes.c_long)]
class Generic(ctypes.Structure):
    _fields_ = [('data', ctypes.c_void_p), ('finalizer', ctypes.c_void_p)]
class Outline(ctypes.Structure):
    _fields_ = [('n_contours', ctypes.c_ushort), ('n_points', ctypes.c_ushort), ('points', ctypes.c_void_p), ('tags', ctypes.c_void_p), ('contours', ctypes.c_void_p), ('flags', ctypes.c_int)]
class Bitmap(ctypes.Structure):
    _fields_ = [('rows', ctypes.c_uint), ('width', ctypes.c_uint), ('pitch', ctypes.c_int), ('buffer', ctypes.c_void_p), ('num_grays', ctypes.c_ushort), ('pixel_mode', ctypes.c_ubyte), ('palette_mode', ctypes.c_ubyte), ('palette', ctypes.c_void_p)]
class Metrics(ctypes.Structure):
    _fields_ = [(name, ctypes.c_long) for name in ['width', 'height', 'horiBearingX', 'horiBearingY', 'horiAdvance', 'vertBearingX', 'vertBearingY', 'vertAdvance']]
class Slot(ctypes.Structure):
    _fields_ = [('library', ctypes.c_void_p), ('face', ctypes.c_void_p), ('next', ctypes.c_void_p), ('glyph_index', ctypes.c_uint), ('generic', Generic), ('metrics', Metrics), ('linearHoriAdvance', ctypes.c_long), ('linearVertAdvance', ctypes.c_long), ('advance', Vector), ('format', ctypes.c_uint), ('bitmap', Bitmap), ('bitmap_left', ctypes.c_int), ('bitmap_top', ctypes.c_int), ('outline', Outline)]
class Face(ctypes.Structure):
    _fields_ = [('num_faces', ctypes.c_long), ('face_index', ctypes.c_long), ('face_flags', ctypes.c_long), ('style_flags', ctypes.c_long), ('num_glyphs', ctypes.c_long), ('family_name', ctypes.c_char_p), ('style_name', ctypes.c_char_p), ('num_fixed_sizes', ctypes.c_int), ('available_sizes', ctypes.c_void_p), ('num_charmaps', ctypes.c_int), ('charmaps', ctypes.c_void_p), ('generic', Generic), ('bbox', BBox), ('units_per_EM', ctypes.c_ushort), ('ascender', ctypes.c_short), ('descender', ctypes.c_short), ('height', ctypes.c_short), ('max_advance_width', ctypes.c_short), ('max_advance_height', ctypes.c_short), ('underline_position', ctypes.c_short), ('underline_thickness', ctypes.c_short), ('glyph', ctypes.POINTER(Slot))]
library = ctypes.c_void_p()
if ft.FT_Init_FreeType(ctypes.byref(library)) != 0:
    sys.exit('FT_Init_FreeType failed')
face = ctypes.POINTER(Face)()
error = ft.FT_New_Face(library, sys.argv[1].encode(), ctypes.c_long(int(sys.argv[2])), ctypes.byref(face))
if error != 0:
    sys.exit('FT_New_Face failed with error ' + str(error))
upem = face.contents.units_per_EM
if ft.FT_Set_Pixel_Sizes(face, ctypes.c_uint(0), ctypes.c_uint(upem)) != 0:
    sys.exit('FT_Set_Pixel_Sizes failed')
result = []
for glyph in sys.argv[3:]:
    if ft.FT_Load_Glyph(face, ctypes.c_uint(int(glyph)), ctypes.c_int32(10)) != 0:
        result.append('error')
        continue
    outline = face.contents.glyph.contents.outline
    if outline.n_points == 0:
        result.append(None)
        continue
    bbox, cbox = BBox(), BBox()
    ft.FT_Outline_Get_BBox(ctypes.byref(face.contents.glyph.contents.outline), ctypes.byref(bbox))
    ft.FT_Outline_Get_CBox(ctypes.byref(face.contents.glyph.contents.outline), ctypes.byref(cbox))
    result.append([[v / 64 for v in (bbox.xMin, bbox.yMin, bbox.xMax, bbox.yMax)], [v / 64 for v in (cbox.xMin, cbox.yMin, cbox.xMax, cbox.yMax)]])
print(json.dumps(result))
`;

type FreeTypeBoxes = readonly [ReadonlyArray<number>, ReadonlyArray<number>] | null | 'error';

const freeTypeBoxes = async (file: string, face: number, glyphs: ReadonlyArray<number>): Promise<Array<FreeTypeBoxes>> => {
  const parsed: unknown = JSON.parse(await runText('python3', ['-I', '-c', FREETYPE_SCRIPT, file, String(face), ...glyphs.map(String)]));
  if (!Array.isArray(parsed)) {
    throw new TypeError('the FreeType script printed no array');
  }
  return parsed.map((entry: unknown): FreeTypeBoxes => {
    if (entry === null || entry === 'error') {
      return entry;
    }
    if (Array.isArray(entry) && entry.length === 2) {
      const [bounds = [], control = []] = entry.map((box: unknown) =>
        Array.isArray(box) && box.length === 4 ? box.map((value: unknown) => (typeof value === 'number' ? value : Number.NaN)) : [],
      );
      if ([...bounds, ...control].length === 8 && [...bounds, ...control].every(value => !Number.isNaN(value))) {
        return [bounds, control];
      }
    }
    throw new TypeError('the FreeType script printed an entry that is not a box');
  });
};

const files = new Map<string, Promise<Uint8Array>>();
const fileBytes = async (file: string): Promise<Uint8Array> => {
  let bytes = files.get(file);
  if (bytes === undefined) {
    bytes = readFile(file).then(data => new Uint8Array(data));
    files.set(file, bytes);
  }
  return await bytes;
};

// The largest difference between two boxes, coordinate by coordinate.
const distance = (left: ReadonlyArray<number>, right: ReadonlyArray<number>): number =>
  Math.max(...left.map((value, index) => Math.abs(value - (right[index] ?? Number.NaN))));

// Up to 200 glyphs spread evenly over a face, from .notdef on.
const sample = (glyphCount: number): Array<number> => {
  const count = Math.min(200, glyphCount);
  return Array.from({ length: count }, (_, index) => Math.floor((index * glyphCount) / count));
};

describe('walkGlyph bounds against FreeType', () => {
  it('reads the CFF faces of Noto CJK and of URW base35 among those installed', () => {
    expect(FACES.some(([file]) => file.endsWith('/NotoSansCJK-Regular.ttc'))).toBe(true);
    expect(FACES.some(([file]) => file.endsWith('/NimbusSans-Regular.otf'))).toBe(true);
    expect(CFF2_FACES.filter(isRequiredFamily)).toStrictEqual([]);
  });

  it.for(CFF2_FACES)('reads no glyph of %s face %i, whose CFF2 outlines parseOpenTypeFont refuses by design with font-cff2', async ([file, face], context) => {
    const bytes = new Uint8Array(await readFile(file));
    expect(() => parseOpenTypeFont(bytes, { face })).toThrow(expect.objectContaining({ name: 'UnsupportedFeatureError', reason: 'font-cff2' }));
    context.skip('parseOpenTypeFont refuses CFF2 outlines by design with font-cff2');
  });

  // Tolerance: one font unit, since FreeType rounds a coordinate it holds in 26.6 fixed point, and these bounds are doubles.
  it.each(FACES)(
    'gives the bounds FreeType gives, within one unit, for glyphs spread over %s face %i, which differ from the control boxes for some glyph of every family',
    async (file, face) => {
      const font = parseOpenTypeFont(await fileBytes(file), { face, copyInput: false });
      const internals = openTypeInternalsOf(font);
      const table = font.table('CFF ');
      if (internals?.outlines !== 'cff' || table === undefined) {
        throw new Error('the face has no CFF outlines');
      }
      const glyphs = sample(font.glyphCount);
      const expected = await freeTypeBoxes(file, face, glyphs);
      const compared = glyphs.map((glyph, index) => {
        const { bounds } = walkGlyph(table, internals.cff, glyph);
        const boxes = expected[index];
        if (boxes === undefined) {
          return [glyph, false] as const;
        }
        if (boxes === null || bounds === 'empty') {
          return [glyph, boxes === null && bounds === 'empty'] as const;
        }
        return [glyph, boxes !== 'error' && bounds !== 'undetermined' && distance(bounds, boxes[0]) <= 1] as const;
      });
      expect(compared.filter(([, agrees]) => !agrees)).toStrictEqual([]);
    },
    60_000,
  );

  it('tells exact bounds from control boxes on the glyphs of Noto Sans CJK JP, so a walk that bounded control points would fail', async () => {
    const file = FACES.find(([path]) => path.endsWith('/NotoSansCJK-Regular.ttc'))?.[0] ?? '';
    const font = parseOpenTypeFont(await fileBytes(file), { face: 0, copyInput: false });
    const internals = openTypeInternalsOf(font);
    const table = font.table('CFF ');
    if (internals?.outlines !== 'cff' || table === undefined) {
      throw new Error('the face has no CFF outlines');
    }
    const glyphs = sample(font.glyphCount);
    const boxes = await freeTypeBoxes(file, 0, glyphs);
    const apart = boxes.filter(entry => entry !== null && entry !== 'error' && distance(entry[0], entry[1]) > 1);
    expect(apart.length).toBeGreaterThan(0);
  });

  // Glyphs whose contours are degenerate, each after a moveto to (500, 500) or (100, 100): rmoveto is 21, rlineto 5, rrcurveto 8 and endchar 14, and 139 is 0.
  const DEGENERATE = [
    ['a zero-length line alone', [248, 136, 248, 136, 21, 139, 139, 5, 14]],
    ['two zero-length lines', [248, 136, 248, 136, 21, 139, 139, 139, 139, 5, 14]],
    ['a zero-length line after a square', [239, 239, 21, 247, 92, 139, 139, 247, 92, 251, 92, 139, 5, 248, 236, 248, 236, 21, 139, 139, 5, 14]],
    ['a zero-length line before a square', [249, 80, 249, 80, 21, 139, 139, 5, 252, 236, 252, 236, 21, 247, 92, 139, 139, 247, 92, 251, 92, 139, 5, 14]],
    ['a zero-length line inside a square', [239, 239, 21, 247, 92, 139, 139, 139, 139, 247, 92, 251, 92, 139, 5, 14]],
    ['a zero-length curve', [248, 136, 248, 136, 21, 139, 139, 139, 139, 139, 139, 8, 14]],
    ['a line out and back', [248, 136, 248, 136, 21, 239, 139, 39, 139, 5, 14]],
    ['a moveto alone', [248, 136, 248, 136, 21, 14]],
  ] as const;

  it('gives the bounds FreeType gives to generated glyphs with zero-length lines, a zero-length curve, a contour with no area and a moveto alone', async () => {
    const font = syntheticCff({
      name: 'Degenerate-Regular',
      characters: [],
      glyphs: [{ advance: 500, data: [14] }, ...DEGENERATE.map(([, data]) => ({ advance: 500, data }))],
      keying: { kind: 'cid', fontDicts: [{}] },
    });
    await using directory = await mkdtempDisposable(path.join(tmpdir(), 'pdfwright-degenerate-'));
    const file = path.join(directory.path, 'degenerate.otf');
    await writeFile(file, font);
    const glyphs = DEGENERATE.map((_, index) => index + 1);
    const expected = await freeTypeBoxes(file, 0, glyphs);
    const table = parseOpenTypeFont(font).table('CFF ') ?? new Uint8Array();
    const layout = checkCffTable(table, DEGENERATE.length + 1);
    const walked = glyphs.map(glyph => walkGlyph(table, layout, glyph).bounds);
    expect(walked.map(bounds => (bounds === 'empty' ? null : bounds))).toStrictEqual(
      expected.map(boxes => (boxes === null || boxes === 'error' ? boxes : boxes[0])),
    );
    expect(walked).toStrictEqual([
      'empty',
      'empty',
      [100, 100, 300, 300],
      [100, 100, 300, 300],
      [100, 100, 300, 300],
      [500, 500, 500, 500],
      [500, 500, 600, 500],
      'empty',
    ]);
  });
});
