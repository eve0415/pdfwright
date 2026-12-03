import { mkdtempDisposable, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { expect, it } from 'vitest';

import { runText } from '../../../../scripts/readerOracle.ts';

import { syntheticCff } from './syntheticCff.ts';

const GLYPH_METRICS = String.raw`
import ctypes as c, ctypes.util, json, os, sys

class Box(c.Structure):
    _fields_ = [(name, c.c_long) for name in ('xMin', 'yMin', 'xMax', 'yMax')]

class Face(c.Structure):
    _fields_ = [
        ('num_faces', c.c_long), ('face_index', c.c_long), ('face_flags', c.c_long),
        ('style_flags', c.c_long), ('num_glyphs', c.c_long),
        ('family_name', c.c_void_p), ('style_name', c.c_void_p),
        ('num_fixed_sizes', c.c_int), ('available_sizes', c.c_void_p),
        ('num_charmaps', c.c_int), ('charmaps', c.c_void_p),
        ('generic_data', c.c_void_p), ('generic_finalizer', c.c_void_p),
        ('bbox', Box), ('units_per_em', c.c_ushort),
        ('ascender', c.c_short), ('descender', c.c_short), ('height', c.c_short),
        ('max_advance_width', c.c_short), ('max_advance_height', c.c_short),
        ('underline_position', c.c_short), ('underline_thickness', c.c_short),
        ('glyph', c.c_void_p),
    ]

def check(operation, result):
    if result != 0:
        sys.exit(f'{operation} failed with error {result}')

library = ctypes.util.find_library('freetype')
if library is None:
    sys.exit('FreeType library is missing')
ft = c.CDLL(library)
handle = c.c_void_p()
check('FT_Init_FreeType', ft.FT_Init_FreeType(c.byref(handle)))
face = c.POINTER(Face)()
check('FT_New_Face', ft.FT_New_Face(handle, os.fsencode(sys.argv[1]), c.c_long(0), c.byref(face)))
glyphs = []
for index in map(int, sys.argv[2:]):
    advance, glyph, bounds = c.c_long(), c.c_void_p(), Box()
    check('FT_Get_Advance', ft.FT_Get_Advance(face, c.c_uint(index), 1, c.byref(advance)))
    check('FT_Load_Glyph', ft.FT_Load_Glyph(face, c.c_uint(index), 1))
    check('FT_Get_Glyph', ft.FT_Get_Glyph(c.c_void_p(face.contents.glyph), c.byref(glyph)))
    ft.FT_Glyph_Get_CBox(glyph, 0, c.byref(bounds))
    ft.FT_Done_Glyph(glyph)
    glyphs.append([advance.value, bounds.xMin, bounds.yMin, bounds.xMax, bounds.yMax])
print(json.dumps({'count': face.contents.num_glyphs, 'glyphs': glyphs}))
ft.FT_Done_Face(face)
ft.FT_Done_FreeType(handle)
`;

const GLYPHS = [{ advance: 450 }, { advance: 525, box: [15, -17, 175, 310], cid: 37, fd: 1 }, { advance: 710, box: [-24, 36, 350, 480], cid: 62 }] as const;

it.each([
  {
    kind: 'name',
    name: 'FixtureNameCFF',
    keying: { kind: 'name', defaultWidthX: 525, nominalWidthX: 580, encoding: [65, 90] },
    cids: [0, 1, 2],
    cffCount: 3,
    subroutineDepth: 1,
    unitsPerEm: 2048,
  },
  {
    kind: 'cid',
    name: 'FixtureCIDCFF',
    keying: {
      kind: 'cid',
      fdSelect: 3,
      fontDicts: [
        { defaultWidthX: 725, nominalWidthX: 760 },
        { defaultWidthX: 525, fontMatrix: [0.001, 0, 0, 0.001, 0, 0] },
      ],
    },
    cids: [0, 37, 62],
    cffCount: 63,
    subroutineDepth: 10,
    unitsPerEm: 1000,
  },
] as const)('reads the advances and outline bounds of a $kind-keyed font', async ({ name, keying, cids, cffCount, subroutineDepth, unitsPerEm }) => {
  const font = syntheticCff({
    name,
    keying,
    glyphs: GLYPHS,
    characters: [
      [65, 1],
      [90, 2],
    ],
    subroutineDepth,
    unitsPerEm,
  });
  await using directory = await mkdtempDisposable(path.join(tmpdir(), 'synthetic-cff-'));
  const otfFile = path.join(directory.path, 'fixture.otf');
  const cffFile = path.join(directory.path, 'fixture.cff');
  await writeFile(otfFile, font);
  const view = new DataView(font.buffer, font.byteOffset, font.byteLength);
  for (let entry = 12; entry < 12 + 16 * view.getUint16(4); entry += 16) {
    if (view.getUint32(entry) === 0x43_46_46_20) {
      const start = view.getUint32(entry + 8);
      await writeFile(cffFile, font.subarray(start, start + view.getUint32(entry + 12)));
      break;
    }
  }

  const metrics = [
    [450, 0, 0, 0, 0],
    [525, 15, -17, 175, 310],
    [710, -24, 36, 350, 480],
  ];
  const [otf, cff, scan] = await Promise.all([
    runText('python3', ['-I', '-c', GLYPH_METRICS, otfFile, '0', '1', '2']),
    runText('python3', ['-I', '-c', GLYPH_METRICS, cffFile, ...cids.map(String)]),
    runText('fc-scan', ['--format', '%{postscriptname}|%{charset}', otfFile]),
  ]);
  const otfMetrics: unknown = JSON.parse(otf);
  const cffMetrics: unknown = JSON.parse(cff);
  expect(otfMetrics).toStrictEqual({ count: 3, glyphs: metrics });
  expect(cffMetrics).toStrictEqual({ count: cffCount, glyphs: metrics });
  expect(scan).toBe(`${name}|41 5a`);
});
