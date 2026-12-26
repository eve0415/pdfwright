import type { Matrix } from '../../content/matrix.ts';
import type { PdfDictionaryEntries } from '../../object/pdfDictionaryEntries.ts';
import type { PdfObject } from '../../object/pdfObject.ts';
import type { SyntheticCffGlyph, SyntheticCffLayout, SyntheticCffOptions } from '../../testing/syntheticCff.ts';
import type { OpenTypeFont } from '../fontFile/parseOpenTypeFont.ts';
import type { FontGlyph, FontModel } from '../fontModel.ts';
import type { FontSource } from '../fontValues.ts';
import type { GlyphOutlineResult } from './fontOutlines.ts';
import type { GlyphPath } from './glyphPath.ts';

import { mkdtempDisposable, readFile, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { installedCffFaces, isRequiredFamily } from '../../../../../scripts/installedCffFaces.ts';
import { runText } from '../../../../../scripts/readerOracle.ts';
import { interpretPage } from '../../content/interpreter.ts';
import { internalsOf, withDocumentOperation } from '../../document/documentInternals.ts';
import { loadDocument } from '../../document/loadDocument.ts';
import { createDocument } from '../../document/pdfDocument.ts';
import { rect } from '../../document/rect.ts';
import { decodedData } from '../../filter/readStream.ts';
import { pt } from '../../length/length.ts';
import { pdfName } from '../../object/pdfObject.ts';
import { syntheticCffTable } from '../../testing/syntheticCff.ts';
import { CFF_STANDARD_STRINGS } from '../cff/cffStandardStrings.ts';
import { CharstringRefusalError } from '../cff/charstring.ts';
import { descendantOf } from '../compositeFont.ts';
import { outlineFont } from '../drawFont.ts';
import { embedFont } from '../embed/embedFont.ts';
import { readDescriptor } from '../fontDescriptor.ts';
import { fontFileLimits, readFontFaces } from '../fontFile/fontTables.ts';
import { parseOpenTypeFont } from '../fontFile/parseOpenTypeFont.ts';
import { MAC_GLYPH_NAMES } from '../trueType/postNames.ts';
import { sfntReader } from '../trueType/sfnt.ts';

import { readCffOutlines } from './cffOutlines.ts';
import { fontOutlines } from './fontOutlines.ts';
import { GlyphOutlineCache } from './glyphOutlineCache.ts';
import { CLOSE, LINE, MOVE, VERB_POINTS, transformPath } from './glyphPath.ts';
import { readTrueTypeOutlines } from './trueTypeOutlines.ts';

// FreeType through Python's ctypes, from the libfreetype6 that MuPDF and Poppler use, as an implementation of CFF and TrueType outlines independent of this library.
// `outlines FILE FACE` reads a JSON list of glyph indexes on standard input, loads each with FT_LOAD_NO_SCALE | FT_LOAD_NO_HINTING, so that the outline is in font units, unhinted, and walks it with FT_Outline_Decompose, which applies FreeType's own contour-start and implied-midpoint rules; it prints units_per_EM and, for each glyph, the FT_Load_Glyph error (0 for none), metrics.horiAdvance in font units, and the outline in GlyphPath's encoding: one digit per verb (0 move, 1 line, 2 quadratic, 3 cubic, 4 close) and the points the verbs take.
// With `cid`, each index is a glyph index that FT_Get_CID_From_Glyph_Index maps to the CID FT_Load_Glyph takes for a bare CID-keyed CFF font.
// `names FILE FACE` prints FT_Get_Glyph_Name for each glyph index read. The structures are declared up to the fields read.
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
Point = ctypes.CFUNCTYPE(ctypes.c_int, ctypes.POINTER(Vector), ctypes.c_void_p)
Conic = ctypes.CFUNCTYPE(ctypes.c_int, ctypes.POINTER(Vector), ctypes.POINTER(Vector), ctypes.c_void_p)
Cubic = ctypes.CFUNCTYPE(ctypes.c_int, ctypes.POINTER(Vector), ctypes.POINTER(Vector), ctypes.POINTER(Vector), ctypes.c_void_p)
class Funcs(ctypes.Structure):
    _fields_ = [('move_to', Point), ('line_to', Point), ('conic_to', Conic), ('cubic_to', Cubic), ('shift', ctypes.c_int), ('delta', ctypes.c_long)]
verbs = []
points = []
def close():
    if len(verbs) > 0 and verbs[-1] != '4':
        verbs.append('4')
def move_to(p, user):
    close()
    verbs.append('0')
    points.extend((p[0].x, p[0].y))
    return 0
def line_to(p, user):
    verbs.append('1')
    points.extend((p[0].x, p[0].y))
    return 0
def conic_to(c, p, user):
    verbs.append('2')
    points.extend((c[0].x, c[0].y, p[0].x, p[0].y))
    return 0
def cubic_to(c1, c2, p, user):
    verbs.append('3')
    points.extend((c1[0].x, c1[0].y, c2[0].x, c2[0].y, p[0].x, p[0].y))
    return 0
funcs = Funcs(Point(move_to), Point(line_to), Conic(conic_to), Cubic(cubic_to), 0, 0)
library = ctypes.c_void_p()
if ft.FT_Init_FreeType(ctypes.byref(library)) != 0:
    sys.exit('FT_Init_FreeType failed')
face = ctypes.POINTER(Face)()
error = ft.FT_New_Face(library, sys.argv[2].encode(), ctypes.c_long(int(sys.argv[3])), ctypes.byref(face))
if error != 0:
    sys.exit('FT_New_Face failed with error ' + str(error))
glyphs = json.load(sys.stdin)
if sys.argv[1] == 'names':
    buffer = ctypes.create_string_buffer(256)
    names = []
    for glyph in glyphs:
        error = ft.FT_Get_Glyph_Name(face, ctypes.c_uint(glyph), buffer, ctypes.c_uint(256))
        names.append(None if error != 0 else buffer.value.decode('latin-1'))
    print(json.dumps(names))
    sys.exit(0)
result = []
for glyph in glyphs:
    index = glyph
    if sys.argv[1] == 'cid':
        cid = ctypes.c_uint()
        if ft.FT_Get_CID_From_Glyph_Index(face, ctypes.c_uint(glyph), ctypes.byref(cid)) != 0:
            sys.exit('FT_Get_CID_From_Glyph_Index failed for glyph ' + str(glyph))
        index = cid.value
    verbs.clear()
    points.clear()
    error = ft.FT_Load_Glyph(face, ctypes.c_uint(index), ctypes.c_int32(3))
    if error != 0:
        result.append([error, 0, '', []])
        continue
    slot = face.contents.glyph.contents
    if slot.format != 0x6f75746c:
        result.append([-1, 0, '', []])
        continue
    if ft.FT_Outline_Decompose(ctypes.byref(slot.outline), ctypes.byref(funcs), None) != 0:
        sys.exit('FT_Outline_Decompose failed for glyph ' + str(glyph))
    close()
    result.append([0, slot.metrics.horiAdvance, ''.join(verbs), points[:]])
print(json.dumps({'unitsPerEm': face.contents.units_per_EM, 'glyphs': result}))
`;

/** A glyph as FreeType loads it: the FT_Load_Glyph error, 0 for none, its advance in font units and its outline. */
interface FreeTypeGlyph {
  readonly error: number;
  readonly advance: number;
  readonly path: GlyphPath;
}

const numbers = (value: unknown): Array<number> => {
  if (!Array.isArray(value)) {
    throw new TypeError('the FreeType script printed no list of numbers');
  }
  return value.map((item: unknown) => {
    if (typeof item !== 'number') {
      throw new TypeError('the FreeType script printed a value that is not a number');
    }
    return item;
  });
};

const freeTypeGlyph = (entry: unknown): FreeTypeGlyph => {
  if (Array.isArray(entry) && entry.length === 4) {
    const fields: ReadonlyArray<unknown> = entry;
    const [error, advance, verbs, points] = fields;
    if (typeof error === 'number' && typeof advance === 'number' && typeof verbs === 'string') {
      return { error, advance, path: { verbs: Uint8Array.from(verbs, Number), points: Float64Array.from(numbers(points)) } };
    }
  }
  throw new TypeError('the FreeType script printed an entry that is not a glyph');
};

const freeTypeOutlines = async (
  file: string,
  face: number,
  glyphs: ReadonlyArray<number>,
  mode: 'outlines' | 'cid' = 'outlines',
): Promise<{ readonly unitsPerEm: number; readonly glyphs: ReadonlyArray<FreeTypeGlyph> }> => {
  const parsed: unknown = JSON.parse(await runText('python3', ['-I', '-c', FREETYPE_SCRIPT, mode, file, String(face)], JSON.stringify(glyphs)));
  if (
    typeof parsed === 'object' &&
    parsed !== null &&
    'unitsPerEm' in parsed &&
    'glyphs' in parsed &&
    typeof parsed.unitsPerEm === 'number' &&
    Array.isArray(parsed.glyphs)
  ) {
    return { unitsPerEm: parsed.unitsPerEm, glyphs: parsed.glyphs.map(freeTypeGlyph) };
  }
  throw new TypeError('the FreeType script printed no outlines');
};

const freeTypeNames = async (file: string, face: number, glyphs: ReadonlyArray<number>): Promise<Array<string | null>> => {
  const parsed: unknown = JSON.parse(await runText('python3', ['-I', '-c', FREETYPE_SCRIPT, 'names', file, String(face)], JSON.stringify(glyphs)));
  if (!Array.isArray(parsed)) {
    throw new TypeError('the FreeType script printed no names');
  }
  return parsed.map((name: unknown) => {
    if (name === null || typeof name === 'string') {
      return name;
    }
    throw new TypeError('the FreeType script printed a name that is not a string');
  });
};

/** A contour as compared: its start point and its segments, each a verb and the coordinates it takes. */
type Contour = readonly [start: readonly [number, number], segments: ReadonlyArray<readonly [verb: number, coordinates: ReadonlyArray<number>]>];

// The contours of a path, normalised as both sides are: a line to the point it starts from is dropped, then the line that closes a contour back to its start, which FT_Outline_Decompose always draws and a path draws only where the program has one, and then a contour left with no segment.
const contours = (glyph: GlyphPath): Array<Contour> => {
  const result: Array<Contour> = [];
  let at = 0;
  let start: readonly [number, number] = [0, 0];
  let current: readonly [number, number] = [0, 0];
  let segments: Array<readonly [number, ReadonlyArray<number>]> = [];
  const finish = (): void => {
    const last = segments.at(-1);
    if (last?.[0] === LINE && last[1][0] === start[0] && last[1][1] === start[1]) {
      segments.pop();
    }
    if (segments.length > 0) {
      result.push([start, segments]);
    }
    segments = [];
  };
  for (const verb of glyph.verbs) {
    const count = VERB_POINTS[verb] ?? 0;
    const coordinates = Array.from(glyph.points.subarray(2 * at, 2 * (at + count)));
    at += count;
    if (verb === MOVE) {
      finish();
      start = [coordinates[0] ?? 0, coordinates[1] ?? 0];
      current = start;
    } else if (verb === CLOSE) {
      finish();
      current = start;
    } else {
      const end = [coordinates.at(-2) ?? 0, coordinates.at(-1) ?? 0] as const;
      if (verb !== LINE || end[0] !== current[0] || end[1] !== current[1]) {
        segments.push([verb, coordinates]);
      }
      current = end;
    }
  }
  finish();
  return result;
};

/** How two outlines compare: the largest distance between corresponding coordinates, or why they cannot be paired. */
type Comparison = { readonly kind: 'paired'; readonly deviation: number } | { readonly kind: 'unpaired'; readonly detail: string };

const compare = (actual: GlyphPath, expected: GlyphPath): Comparison => {
  const left = contours(actual);
  const right = contours(expected);
  if (left.length !== right.length) {
    return { kind: 'unpaired', detail: `${String(left.length)} contours against ${String(right.length)}` };
  }
  let deviation = 0;
  for (const [index, [start, segments]] of left.entries()) {
    const [otherStart, otherSegments] = right[index] ?? [[0, 0], []];
    const verbs = segments.map(([verb]) => verb).join('');
    const otherVerbs = otherSegments.map(([verb]) => verb).join('');
    if (verbs !== otherVerbs) {
      return { kind: 'unpaired', detail: `contour ${String(index)} has verbs ${verbs} against ${otherVerbs}` };
    }
    const flat = [...start, ...segments.flatMap(([, coordinates]) => coordinates)];
    const otherFlat = [...otherStart, ...otherSegments.flatMap(([, coordinates]) => coordinates)];
    for (const [position, value] of flat.entries()) {
      deviation = Math.max(deviation, Math.abs(value - (otherFlat[position] ?? Number.NaN)));
    }
  }
  return Number.isNaN(deviation) ? { kind: 'unpaired', detail: 'a coordinate is not a number' } : { kind: 'paired', deviation };
};

// Tolerances, in font units, from how FreeType's FT_LOAD_NO_SCALE outlines hold whole units where this library keeps doubles; each bound is the largest error FreeType's integer arithmetic can make, and the largest deviation measured over every face below comes within a tenth of it. Both sides place a TrueType outline at its first phantom point, so the comparison moves neither; the glyphs of the embedded-font pages deviate by 0.
// A TrueType point is a whole unit, its placement moves it by a whole unit, and FT_Outline_Decompose halves the sum of two of them for an implied midpoint, which can be half a unit from the exact one: measured, 0.5 in every face but IPAGothic and IPAPGothic, which deviate by 0.
const TRUETYPE_TOLERANCE = 0.5;
// FreeType truncates a CFF point to the unit below, and Loma's charstrings place points at fractions of a unit (those of Noto CJK, URW and Unifont lie on whole units): measured, 0.97.
const CFF_TOLERANCE = 1;
// A TrueType component placed by a scale or 2 × 2 matrix has each coordinate rounded by FreeType, once for each product it sums, before an implied midpoint halves the sum of two such coordinates: measured, 1.41 in FreeMonoBold and 1.05 in FreeMono, whose composites rotate components by 45 degrees, and 0.90 in WenQuanYi Zen Hei.
const SCALED_COMPOSITE_TOLERANCE = 1.5;
// A wrong contour start, implied midpoint, component matrix entry, curve control point or default FontMatrix moves some coordinate of these faces by more than these tolerances, as does an outline left at its glyf coordinates in DejaVu, FreeFont and WenQuanYi Zen Hei, whose lsb differs from xMin, or a composite placed by its own phantom points rather than those of its USE_MY_METRICS component in FreeSans and FreeSansBold.

// The first 2,000 glyphs of a face and every 37th after them.
const sampled = (glyphCount: number): Array<number> =>
  Array.from({ length: glyphCount }, (_, glyph) => glyph).filter(glyph => glyph < 2000 || (glyph - 2000) % 37 === 0);

type Tables = ReadonlyMap<string, Uint8Array>;

const tablesIn = (bytes: Uint8Array, face: number): Tables => {
  const tables = readFontFaces(bytes, fontFileLimits('listFontFaces', { copyInput: false }))[face]?.tables;
  if (tables === undefined) {
    throw new Error(`the font has no face ${String(face)}`);
  }
  return tables;
};

const files = new Map<string, Promise<Uint8Array>>();
const tablesOf = async (file: string, face: number): Promise<Tables> => {
  let bytes = files.get(file);
  if (bytes === undefined) {
    bytes = readFile(file).then(data => new Uint8Array(data));
    files.set(file, bytes);
  }
  return tablesIn(await bytes, face);
};

const tableOf = (tables: Tables, tag: string): Uint8Array => {
  const table = tables.get(tag);
  if (table === undefined) {
    throw new Error(`the face has no ${tag} table`);
  }
  return table;
};

// The byte range of a glyph's glyf entry, from loca (OpenType loca: Offset16 values holding half the offset, or Offset32 values).
const glyfEntry = (tables: Tables, glyph: number): readonly [number, number] => {
  const long = sfntReader(tableOf(tables, 'head')).u16(50) === 1;
  const loca = sfntReader(tableOf(tables, 'loca'));
  return long ? [loca.u32(4 * glyph), loca.u32(4 * glyph + 4)] : [2 * loca.u16(2 * glyph), 2 * loca.u16(2 * glyph + 2)];
};

// The flags and glyph index of each component record of a composite glyph (OpenType glyf, composite glyph description); none for a simple or empty glyph.
const componentsOf = (tables: Tables, glyph: number): Array<readonly [flags: number, glyph: number]> => {
  const [start, end] = glyfEntry(tables, glyph);
  const glyf = sfntReader(tableOf(tables, 'glyf'));
  if (end === start || glyf.u16(start) < 0x80_00) {
    return [];
  }
  const components: Array<readonly [number, number]> = [];
  for (let at = start + 10, more = true; more;) {
    const flags = glyf.u16(at);
    components.push([flags, glyf.u16(at + 2)]);
    // ARGS_ARE_WORDS (0x01) makes the arguments words; WE_HAVE_A_SCALE (0x08), WE_HAVE_AN_X_AND_Y_SCALE (0x40) and WE_HAVE_A_TWO_BY_TWO (0x80) add 2, 4 or 8 bytes; MORE_COMPONENTS is 0x20.
    at += 4 + ((flags & 0x01) === 0 ? 2 : 4) + ((flags & 0x08) !== 0 ? 2 : (flags & 0x40) !== 0 ? 4 : (flags & 0x80) !== 0 ? 8 : 0);
    more = (flags & 0x20) !== 0;
  }
  return components;
};

// Whether a glyph places a component, at any depth, through a scale or 2 × 2 matrix.
const scaledComposite = (tables: Tables, glyph: number, depth = 0): boolean =>
  depth <= 16 && componentsOf(tables, glyph).some(([flags, component]) => (flags & 0xc8) !== 0 || scaledComposite(tables, component, depth + 1));

// The matrix from a CFF glyph's charstring units to the face's font units, the FontMatrix times unitsPerEm.
const toFontUnits = ([a, b, c, d, e, f]: Matrix, unitsPerEm: number): Matrix => [
  a * unitsPerEm,
  b * unitsPerEm,
  c * unitsPerEm,
  d * unitsPerEm,
  e * unitsPerEm,
  f * unitsPerEm,
];

const scaled = (outline: GlyphPath, scale: number): GlyphPath => transformPath(outline, [scale, 0, 0, scale, 0, 0]);

/** A glyph of the library's to compare: its outline in FreeType's units and the tolerance it is compared within; a glyph the library cannot draw throws. */
interface Drawn {
  readonly path: GlyphPath;
  readonly tolerance: number;
}

/** The glyphs that disagree with FreeType and why, the number of glyphs compared, and the largest deviation among them. */
interface Disagreements {
  readonly found: ReadonlyArray<readonly [number, string]>;
  readonly compared: number;
  readonly deviation: number;
}

// The glyphs whose outlines differ from FreeType's beyond their tolerance, cannot be paired with them, or that one side fails to load (no glyph of an installed face fails to load in FreeType, so a failure there is a disagreement too), the number compared, and the largest deviation among those compared.
const disagreements = (
  glyphs: ReadonlyArray<number>,
  expected: ReadonlyArray<FreeTypeGlyph>,
  drawn: (glyph: number, index: number) => Drawn,
): Disagreements => {
  const found: Array<readonly [number, string]> = [];
  let compared = 0;
  let deviation = 0;
  for (const [index, glyph] of glyphs.entries()) {
    const reference = expected[index];
    if (reference === undefined || reference.error !== 0) {
      found.push([glyph, `FreeType fails to load it with error ${String(reference?.error)}`]);
      continue;
    }
    let actual: Drawn;
    try {
      actual = drawn(glyph, index);
    } catch (error) {
      found.push([glyph, `the library cannot draw it: ${String(error)}`]);
      continue;
    }
    const comparison = compare(actual.path, reference.path);
    if (comparison.kind === 'unpaired') {
      found.push([glyph, comparison.detail]);
    } else if (comparison.deviation > actual.tolerance) {
      found.push([glyph, `a coordinate is ${String(comparison.deviation)} units from FreeType's`]);
    } else {
      compared++;
      deviation = Math.max(deviation, comparison.deviation);
    }
  }
  return { found, compared, deviation };
};

type Face = readonly [file: string, face: number];

// Every face Fontconfig lists with CFF outlines but those with CFF2 outlines, which the library refuses by design.
const { read: CFF_FACES, cff2: CFF2_FACES } = await installedCffFaces();

// Every face Fontconfig lists as TrueType, each file once whatever links name it, set apart by whether its table directory has a glyf table: NotoColorEmoji, whose glyphs are colour bitmaps (CBDT), has none.
const trueTypeFaces = async (): Promise<{ readonly glyf: ReadonlyArray<Face>; readonly bitmap: ReadonlyArray<Face> }> => {
  const listed = (await runText('fc-list', [':fontformat=TrueType', 'file', 'index'])).split('\n').flatMap((line): Array<Face> => {
    const match = /^(.+): :index=(\d+)$/u.exec(line.trim());
    return match?.[1] === undefined ? [] : [[match[1], Number(match[2])]];
  });
  const resolved = await Promise.all(listed.map(async ([file, face]) => `${await realpath(file)}\n${String(face)}`));
  const faces = [...new Set(resolved)]
    .map((key): Face => {
      const [file = '', face = '0'] = key.split('\n');
      return [file, Number(face)];
    })
    .toSorted(([left, leftFace], [right, rightFace]) => left.localeCompare(right) || leftFace - rightFace);
  const glyf: Array<Face> = [];
  const bitmap: Array<Face> = [];
  for (const face of faces) {
    ((await tablesOf(...face)).has('glyf') ? glyf : bitmap).push(face);
  }
  return { glyf, bitmap };
};

const { glyf: GLYF_FACES, bitmap: BITMAP_FACES } = await trueTypeFaces();

// FreeType's outlines of a face's sampled glyphs, loaded once for the tests that read them.
const freeTypeRuns = new Map<string, Promise<{ readonly unitsPerEm: number; readonly glyphs: ReadonlyArray<FreeTypeGlyph> }>>();
const freeTypeOf = async (file: string, face: number, glyphs: ReadonlyArray<number>): ReturnType<typeof freeTypeOutlines> => {
  const key = `${file}#${String(face)}`;
  let run = freeTypeRuns.get(key);
  if (run === undefined) {
    run = freeTypeOutlines(file, face, glyphs);
    freeTypeRuns.set(key, run);
  }
  return await run;
};

const cffOf = async (
  file: string,
  face: number,
): Promise<{ readonly tables: Tables; readonly cff: ReturnType<typeof readCffOutlines>; readonly unitsPerEm: number }> => {
  const tables = await tablesOf(file, face);
  return {
    tables,
    cff: readCffOutlines(tableOf(tables, 'CFF '), sfntReader(tableOf(tables, 'maxp')).u16(4)),
    unitsPerEm: sfntReader(tableOf(tables, 'head')).u16(18),
  };
};

describe('glyph outlines against FreeType', () => {
  it('reads the CFF faces of Noto CJK and URW base35 and the glyf faces of IPAGothic, WenQuanYi Zen Hei, DejaVu and Liberation among those installed', () => {
    expect(CFF_FACES.some(([file]) => file.endsWith('/NotoSansCJK-Regular.ttc'))).toBe(true);
    expect(CFF_FACES.some(([file]) => file.endsWith('/NimbusSans-Regular.otf'))).toBe(true);
    expect(CFF2_FACES.filter(isRequiredFamily)).toStrictEqual([]);
    for (const name of ['/ipag.ttf', '/wqy-zenhei.ttc', '/DejaVuSans.ttf', '/LiberationSerif-Regular.ttf']) {
      expect(GLYF_FACES.some(([file]) => file.endsWith(name))).toBe(true);
    }
  });

  it.for(CFF2_FACES)('reads no outline of %s face %i, whose CFF2 outlines the library refuses by design', async ([file, face], context) => {
    const tables = await tablesOf(file, face);
    expect([tables.has('CFF2'), tables.has('CFF ')]).toStrictEqual([true, false]);
    context.skip('the library refuses CFF2 outlines by design');
  });

  it.for(BITMAP_FACES)('reads no outline of %s face %i, which has no glyf table', async ([file, face], context) => {
    const tables = await tablesOf(file, face);
    expect([tables.has('loca'), tables.has('glyf')]).toStrictEqual([false, false]);
    expect(() => readTrueTypeOutlines(tag => tables.get(tag))).toThrow(expect.objectContaining({ name: 'ParseError', reason: 'font-missing-loca' }));
    context.skip('the face has colour bitmap glyphs and no glyf outlines');
  });

  // Every installed face's FontMatrix is 1 / unitsPerEm within the precision a CFF real number is written with: the Top DICT's of a name-keyed font such as URW's and Loma's; the Font DICT's of GNU Unifont, which is CID-keyed with [1/64 0 0 1/64 0 0] in its Font DICT and none in its Top DICT; and the default [0.001 0 0 0.001 0 0] for Noto CJK, which is CID-keyed and has a FontMatrix in neither.
  it.each(CFF_FACES)(
    'draws the outlines FreeType draws for the sampled glyphs of %s face %i, with a FontMatrix that scales by 1 / unitsPerEm',
    async (file, face) => {
      const { cff, unitsPerEm } = await cffOf(file, face);
      const glyphs = sampled(cff.glyphCount);
      const expected = await freeTypeOf(file, face, glyphs);
      expect(expected.unitsPerEm).toBe(unitsPerEm);
      const scales = new Set<number>();
      const { found, compared } = disagreements(glyphs, expected.glyphs, glyph => {
        const { path: outline, matrix } = cff.outline(glyph);
        scales.add(matrix[0] * unitsPerEm).add(matrix[3] * unitsPerEm);
        return { path: transformPath(outline, toFontUnits(matrix, unitsPerEm)), tolerance: CFF_TOLERANCE };
      });
      expect(found).toStrictEqual([]);
      expect(compared).toBeGreaterThan(0);
      for (const scale of scales) {
        expect(scale).toBeCloseTo(1, 5);
      }
    },
    300_000,
  );

  it.each(GLYF_FACES)(
    'draws the outlines FreeType draws for the sampled glyphs of %s face %i',
    async (file, face) => {
      const tables = await tablesOf(file, face);
      const outlines = readTrueTypeOutlines(tag => tables.get(tag));
      const glyphs = sampled(outlines.glyphCount);
      const expected = await freeTypeOf(file, face, glyphs);
      expect(expected.unitsPerEm).toBe(outlines.unitsPerEm);
      const { found, compared } = disagreements(glyphs, expected.glyphs, glyph => ({
        path: outlines.outline(glyph).path,
        tolerance: scaledComposite(tables, glyph) ? SCALED_COMPOSITE_TOLERANCE : TRUETYPE_TOLERANCE,
      }));
      expect(found).toStrictEqual([]);
      expect(compared).toBeGreaterThan(0);
    },
    300_000,
  );
});

// What this library and FreeType read of each glyph of a bare CFF program written to a file on its own: the contours and advance, or that the glyph is refused.
const bareProgramReadings = async (bytes: Uint8Array): Promise<{ readonly read: unknown; readonly expected: unknown }> => {
  await using directory = await mkdtempDisposable(path.join(tmpdir(), 'pdfwright-cff-'));
  const file = path.join(directory.path, 'font.cff');
  await writeFile(file, bytes);
  const cff = readCffOutlines(bytes);
  const glyphs = Array.from({ length: cff.glyphCount }, (_, glyph) => glyph);
  const { glyphs: expected } = await freeTypeOutlines(file, 0, glyphs, cff.layout.keying === 'cid' ? 'cid' : 'outlines');
  return {
    read: glyphs.map(glyph => {
      try {
        const { path: outline, advance } = cff.outline(glyph);
        return [contours(outline), advance];
      } catch (error) {
        if (error instanceof CharstringRefusalError) {
          return 'refused';
        }
        throw error;
      }
    }),
    expected: expected.map(({ error, advance, path: outline }) => (error === 0 ? [contours(outline), advance] : 'refused')),
  };
};

// The table of a synthetic font with `values` written where `at` says.
const patched = (options: SyntheticCffOptions, at: (layout: SyntheticCffLayout) => number, values: ReadonlyArray<number>): Uint8Array => {
  const { bytes, layout } = syntheticCffTable(options);
  bytes.set(values, at(layout));
  return bytes;
};

describe('irregular bare CFF programs, against FreeType', () => {
  const BOXES = [
    { advance: 300, box: [0, 0, 100, 200] },
    { advance: 600, box: [100, 100, 500, 700] },
    { advance: 700, box: [50, 0, 400, 300] },
  ] as const satisfies ReadonlyArray<SyntheticCffGlyph>;
  const NAME = { name: 'Test', characters: [], glyphs: BOXES } as const satisfies SyntheticCffOptions;
  const CID = { ...NAME, keying: { kind: 'cid', fontDicts: [{}] } } as const satisfies SyntheticCffOptions;
  it.each([
    ['a header offSize of 0', patched(NAME, () => 3, [0])],
    ['a glyph whose SID is past the last string', patched(NAME, layout => layout.charset + 3, [2, 0x23])],
    ['a Top DICT operator that is not read with two operands', syntheticCffTable({ ...NAME, extraDict: { top: [139, 139, 12, 5] } }).bytes],
    ['the reserved byte 22 in the Private DICT', syntheticCffTable({ ...NAME, extraDict: { private: [22] } }).bytes],
    ['the reserved byte 255 after an operand in the Top DICT', syntheticCffTable({ ...NAME, extraDict: { top: [139, 255] } }).bytes],
    ['an operand at the end of the Top DICT', syntheticCffTable({ ...NAME, extraDict: { top: [139] } }).bytes],
    ['a CID-keyed font with no charset', syntheticCffTable({ ...CID, omitOperators: [15] }).bytes],
    ['a CID-keyed font with the ISOAdobe charset', syntheticCffTable({ ...CID, predefinedCharset: 0 }).bytes],
  ] as const)('draws the glyphs of a program with %s as FreeType does', async (_, bytes) => {
    const { read, expected } = await bareProgramReadings(bytes);
    expect(read).toStrictEqual(expected);
    expect(read).not.toContain('refused');
  });
});

// Type 2 charstring bytes of small integers, each from −107 to 107, and of operators, each a number past 1,000: 1,000 plus the operator, or 1,200 plus the second byte of an escaped one.
const typeTwo = (...tokens: ReadonlyArray<number>): Array<number> =>
  tokens.flatMap(token => (token < 1000 ? [token + 139] : token < 1200 ? [token - 1000] : [12, token - 1200]));

describe('charstring operators with more or fewer arguments than their patterns take, against FreeType', () => {
  const [HSTEM, VSTEM, HSTEMHM, HINTMASK] = [1001, 1003, 1018, 1019];
  const [VMOVETO, RMOVETO, HMOVETO] = [1004, 1021, 1022];
  const [RLINETO, RRCURVETO, RCURVELINE, RLINECURVE, VVCURVETO, HHCURVETO, VHCURVETO, HVCURVETO] = [1005, 1008, 1024, 1025, 1026, 1027, 1030, 1031];
  const [ENDCHAR, HFLEX, FLEX, HFLEX1, FLEX1] = [1014, 1234, 1235, 1236, 1237];
  // The width, 60, is read at the hstem, and a glyph goes on to a triangle.
  const start = [60, 1, 2, HSTEM] as const;
  const line = [30, 7, RLINETO, 11, 40, RLINETO] as const;
  const moved = [...start, 10, 20, RMOVETO, 5, 6, RLINETO] as const;

  it.each([
    ['rmoveto with one more after the width', [...start, 99, 10, 20, RMOVETO, ...line]],
    ['hmoveto with two more after the width', [...start, 98, 99, 10, HMOVETO, ...line]],
    ['vmoveto with one more after the width', [...start, 99, 10, VMOVETO, ...line]],
    ['rmoveto with the width and two more', [60, 98, 99, 10, 20, RMOVETO, ...line]],
    ['hmoveto with the width and one more', [60, 99, 10, HMOVETO, ...line]],
    ['hstem with one more after the width', [...start, 9, 1, 2, HSTEM, 10, 20, RMOVETO, ...line]],
    ['vstem with one more after the width', [...start, 9, 1, 2, 3, 4, VSTEM, 10, 20, RMOVETO, ...line]],
    ['vstem with one', [...start, 9, VSTEM, 10, 20, RMOVETO, ...line]],
    // Eight stems, so a mask of one byte, which a ninth would lengthen: its byte, 1,001 or hstem, would otherwise be read as an operator.
    ['hintmask with one more after the width', [60, ...Array.from({ length: 14 }, () => 1), HSTEMHM, 9, 1, 2, HINTMASK, HSTEM, 10, 20, RMOVETO, ...line]],
    ['rrcurveto with one more', [...moved, 1, 2, 3, 4, 5, 6, 9, RRCURVETO, ...line]],
    ['rcurveline with one more', [...moved, 1, 2, 3, 4, 5, 6, 7, 8, 9, RCURVELINE, ...line]],
    ['hhcurveto with two more', [...moved, 1, 2, 3, 4, 5, 6, HHCURVETO, ...line]],
    ['hhcurveto with three more', [...moved, 1, 2, 3, 4, 5, 6, 7, HHCURVETO, ...line]],
    ['vvcurveto with two more', [...moved, 1, 2, 3, 4, 5, 6, VVCURVETO, ...line]],
    ['hvcurveto with three more', [...moved, 1, 2, 3, 4, 5, 6, 7, HVCURVETO, ...line]],
    ['vhcurveto with two more', [...moved, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, VHCURVETO, ...line]],
    ['vhcurveto with three more', [...moved, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, VHCURVETO, ...line]],
    ['hhcurveto with three', [...moved, 1, 2, 3, HHCURVETO, ...line]],
    ['vvcurveto with two', [...moved, 1, 2, VVCURVETO, ...line]],
    ['hvcurveto with three', [...moved, 1, 2, 3, HVCURVETO, ...line]],
    ['vhcurveto with none', [...moved, VHCURVETO, ...line]],
    ['rrcurveto with five', [...moved, 1, 2, 3, 4, 5, RRCURVETO, ...line]],
    ['rcurveline with three', [...moved, 1, 2, 3, RCURVELINE, ...line]],
    ['rlineto with none', [...moved, RLINETO, ...line]],
    ['hlineto with none', [...moved, 1006, ...line]],
    ['hflex with one more', [...moved, 1, 2, 3, 4, 5, 6, 7, 8, HFLEX, ...line]],
    ['flex with one more', [...moved, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, FLEX, ...line]],
    ['hflex1 with one more', [...moved, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, HFLEX1, ...line]],
    ['flex1 with one more', [...moved, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, FLEX1, ...line]],
  ] as const)('reads %s as FreeType does', async (_, tokens) => {
    const data = typeTwo(...tokens, ENDCHAR);
    const { read, expected } = await bareProgramReadings(
      syntheticCffTable({
        name: 'Test',
        characters: [],
        glyphs: [
          { advance: 0, data: [14] },
          { advance: 0, data },
        ],
      }).bytes,
    );
    expect(read).toStrictEqual(expected);
    expect(read).not.toContain('refused');
  });

  it.each([
    ['rlineto with three', [...moved, 1, 2, 3, RLINETO, ...line]],
    ['rlinecurve with nine', [...moved, 1, 2, 3, 4, 5, 6, 7, 8, 9, RLINECURVE, ...line]],
    ['rmoveto with one argument', [...start, 10, RMOVETO, ...line]],
    ['rmoveto with none', [...start, RMOVETO, ...line]],
    ['hhcurveto with one', [...moved, 1, HHCURVETO, ...line]],
    ['hvcurveto with one', [...moved, 1, HVCURVETO, ...line]],
    ['rcurveline with twelve', [...moved, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, RCURVELINE, ...line]],
    ['hflex with six', [...moved, 1, 2, 3, 4, 5, 6, HFLEX, ...line]],
  ] as const)('refuses %s as FreeType does', async (_, tokens) => {
    const { read, expected } = await bareProgramReadings(
      syntheticCffTable({
        name: 'Test',
        characters: [],
        glyphs: [
          { advance: 0, data: [14] },
          { advance: 0, data: typeTwo(...tokens, ENDCHAR) },
        ],
      }).bytes,
    );
    expect([read, expected]).toStrictEqual([
      [[[], 0], 'refused'],
      [[[], 0], 'refused'],
    ]);
  });
});

// The faces whose bare CFF table FreeType reads with every advance 0 and every outline collapsed to the origin: GNU Unifont's, whose FontMatrix is [1/64 0 0 1/64 0 0].
const FREETYPE_UNSCALED_BARE_CFF = /\/unifont[^/]*\.otf$/u;

// FreeType's reading of a face's `CFF ` table written to a file on its own, as a bare CFF font.
const bareCffAdvances = async (file: string, face: number, glyphs: ReadonlyArray<number>): ReturnType<typeof freeTypeOutlines> => {
  const { tables, cff } = await cffOf(file, face);
  await using directory = await mkdtempDisposable(path.join(tmpdir(), 'pdfwright-cff-'));
  const bare = path.join(directory.path, 'font.cff');
  await writeFile(bare, tableOf(tables, 'CFF '));
  return await freeTypeOutlines(bare, 0, glyphs, cff.layout.keying === 'cid' ? 'cid' : 'outlines');
};

describe('glyph advances against FreeType', () => {
  // FreeType gives a glyf glyph the advance of its hmtx entry, and a composite whose components carry USE_MY_METRICS (0x0200) the advance of the last of them. In the installed faces no such component's hmtx advance differs from its composite's, so the outline comparison above, not this one, is what sees that rule.
  it.each(GLYF_FACES)(
    'gives the advances FreeType gives the sampled glyphs of %s face %i',
    async (file, face) => {
      const tables = await tablesOf(file, face);
      const outlines = readTrueTypeOutlines(tag => tables.get(tag));
      const glyphs = sampled(outlines.glyphCount);
      const expected = await freeTypeOf(file, face, glyphs);
      expect(expected.glyphs.filter(glyph => glyph.error !== 0)).toStrictEqual([]);
      const differing = glyphs.flatMap((glyph, index) => {
        const advance = outlines.outline(glyph).advance;
        const reference = expected.glyphs[index]?.advance;
        return advance === reference ? [] : [[glyph, advance, reference] as const];
      });
      expect(differing).toStrictEqual([]);
    },
    300_000,
  );

  // FreeType gives a glyph of an OpenType font with CFF outlines its hmtx advance, and a glyph of a bare CFF font its charstring width, which is what the library gives, so the comparison loads the face's `CFF ` table on its own; FreeType takes a CID for a glyph of a bare CID-keyed font.
  it.each(CFF_FACES.filter(([file]) => !FREETYPE_UNSCALED_BARE_CFF.test(file)))(
    'gives the charstring widths FreeType gives the sampled glyphs of the CFF table of %s face %i',
    async (file, face) => {
      const { cff } = await cffOf(file, face);
      const glyphs = sampled(cff.glyphCount);
      const expected = await bareCffAdvances(file, face, glyphs);
      const advances = glyphs.map(glyph => {
        const { advance, matrix } = cff.outline(glyph);
        return Math.round(advance * matrix[0] * expected.unitsPerEm);
      });
      expect(expected.glyphs.filter(glyph => glyph.error !== 0)).toStrictEqual([]);
      expect(advances).toStrictEqual(expected.glyphs.map(glyph => glyph.advance));
    },
    300_000,
  );

  it.for(CFF_FACES.filter(([file]) => FREETYPE_UNSCALED_BARE_CFF.test(file)))(
    'compares no charstring width of %s face %i, whose bare CFF table FreeType reads with every advance 0',
    async ([file, face], context) => {
      const { cff } = await cffOf(file, face);
      const expected = await bareCffAdvances(file, face, sampled(cff.glyphCount));
      expect([expected.unitsPerEm, ...new Set(expected.glyphs.map(glyph => glyph.advance))]).toStrictEqual([1000, 0]);
      expect(cff.outline(0).matrix).toStrictEqual([1 / 64, 0, 0, 1 / 64, 0, 0]);
      context.skip('FreeType reads the bare CFF table, whose FontMatrix is [1/64 0 0 1/64 0 0], with 1,000 units to the em and gives every glyph advance 0');
    },
  );
});

describe('glyph name tables against Ghostscript and FreeType', () => {
  it('holds the CFF standard strings Ghostscript lists in gs_css_e.ps, in its order', async () => {
    const found = (await runText('find', ['/usr/share/ghostscript', '-name', 'gs_css_e.ps'])).split('\n').filter(line => line !== '');
    expect(found.length).toBeGreaterThan(0);
    const text = await readFile(found[0] ?? '', 'latin1');
    const [, list = ''] = text.split('/CFFStandardStrings mark');
    const [body = ''] = list.split('counttomark');
    const names = body
      .split('\n')
      .map(line => line.replace(/%.*$/u, ''))
      .join(' ')
      .split(/\s+/u)
      .filter(token => token.startsWith('/'))
      .map(token => token.slice(1));
    expect(names.length).toBe(391);
    expect(CFF_STANDARD_STRINGS).toStrictEqual(names);
  });

  // OpenType post, version 2.0: numGlyphs at 32 and a glyph name index for each glyph at 34, an index below 258 naming a Macintosh standard order glyph name.
  it('names each glyph of the installed post format 2 faces whose name index is below 258 as FreeType does', async () => {
    let compared = 0;
    const reached = new Set<number>();
    const differing: Array<readonly [string, number, string, string | null]> = [];
    for (const [file, face] of GLYF_FACES) {
      const post = (await tablesOf(file, face)).get('post');
      if (post === undefined || sfntReader(post).u32(0) !== 0x00_02_00_00) {
        continue;
      }
      const read = sfntReader(post);
      const standard = Array.from({ length: read.u16(32) }, (_, glyph) => [glyph, read.u16(34 + 2 * glyph)] as const).filter(([, index]) => index < 258);
      const names = await freeTypeNames(
        file,
        face,
        standard.map(([glyph]) => glyph),
      );
      for (const [position, [glyph, index]] of standard.entries()) {
        reached.add(index);
        compared++;
        const name = names[position] ?? null;
        if (MAC_GLYPH_NAMES[index] !== name) {
          differing.push([`${file}#${String(face)}`, glyph, MAC_GLYPH_NAMES[index] ?? '', name]);
        }
      }
    }
    expect(differing).toStrictEqual([]);
    expect(MAC_GLYPH_NAMES.length).toBe(258);
    expect(compared).toBeGreaterThan(0);
    expect(reached.size).toBeGreaterThan(0);
  }, 120_000);
});

// The devcontainer and the CI oracle job install fonts-noto-cjk, whose Noto Sans CJK JP is a CID-keyed CFF face of a collection with 1,000 units to the em, and fonts-ipafont-gothic, whose IPAGothic has TrueType outlines with 2,048.
const installedFace = async (
  postScriptName: string,
): Promise<{ readonly file: string; readonly face: number; readonly font: OpenTypeFont; readonly tables: Tables }> => {
  const listed = (await runText('fc-list', [`:postscriptname=${postScriptName}`, 'file', 'index'])).split('\n').flatMap((line): Array<Face> => {
    const match = /^(.+): :index=(\d+)$/u.exec(line.trim());
    return match?.[1] === undefined ? [] : [[match[1], Number(match[2])]];
  });
  const faces = await Promise.all(listed.map(async ([file, face]): Promise<Face> => [await realpath(file), face]));
  const [file, face] = faces.toSorted(([left], [right]) => left.localeCompare(right))[0] ?? ['', 0];
  if (file === '') {
    throw new Error(`fontconfig lists no font named ${postScriptName}; the devcontainer and the CI oracle job install fonts-ipafont-gothic and fonts-noto-cjk`);
  }
  const bytes = new Uint8Array(await readFile(file));
  return { file, face, font: parseOpenTypeFont(bytes, { face, copyInput: false }), tables: tablesIn(bytes, face) };
};

// The OpenType script tag of the Unicode Script of each character, as `show` chooses vertical alternates by; a character of the Common script takes kana.
const scriptOf = (character: string): string => (/\p{Script=Han}/u.test(character) ? 'hani' : /\p{Script=Latin}/u.test(character) ? 'latn' : 'kana');

// Each string has distinct characters drawn by distinct glyphs, so that a glyph taken for its neighbour draws a different outline; the vertical strings include punctuation drawn by its vertical alternate.
const PAGES = [
  { name: 'NotoSansCJKjp-Regular', program: 'cff', writingMode: 'horizontal', text: '縦書きのテスト、ABgy129&?' },
  { name: 'NotoSansCJKjp-Regular', program: 'cff', writingMode: 'vertical', text: '「縦書き」テスト、ァー（Ｑ）。漢' },
  { name: 'IPAGothic', program: 'truetype', writingMode: 'horizontal', text: '縦書きのテスト、ABgy129&?' },
  { name: 'IPAGothic', program: 'truetype', writingMode: 'vertical', text: '「縦書き」テスト、ァー（Ｑ）。漢' },
] as const;

const SOURCES = new Map(await Promise.all(['NotoSansCJKjp-Regular', 'IPAGothic'].map(async name => [name, await installedFace(name)] as const)));

// A page showing `text` with `show` in the font embedded by embedFont, in the writing mode given.
const textPage = (font: OpenTypeFont, writingMode: 'horizontal' | 'vertical', text: string): Uint8Array => {
  const document = createDocument();
  const handle = embedFont(document, font, writingMode === 'vertical' ? { writingMode: 'vertical' } : {});
  document.addPage({ mediaBox: rect(pt(0), pt(0), pt(300), pt(300)) }).draw(content => {
    content.text(writer => {
      writer.font(handle, 12);
      writer.matrix(1, 0, 0, 1, 30, 270);
      writer.show(text);
    });
  });
  return document.save().toBytes();
};

/** What the library reads from a written page: each shown glyph with its font and outline, the font program the page embeds, and the width in glyph space the CIDFont's W and DW give each CID. */
interface ReadPage {
  readonly shown: ReadonlyArray<{ readonly font: FontModel; readonly glyph: FontGlyph; readonly result: GlyphOutlineResult }>;
  readonly program: Uint8Array;
  readonly recordedWidth: (cid: number) => number;
}

const FONT_FILE_2 = pdfName('FontFile2').bytes;
const FONT_FILE_3 = pdfName('FontFile3').bytes;
const WIDTHS = pdfName('W').bytes;
const DEFAULT_WIDTH = pdfName('DW').bytes;

const numeric = (value: PdfObject | undefined): number => {
  if (value?.kind === 'integer') {
    return value.value;
  }
  if (value?.kind === 'real' && typeof value.value === 'number') {
    return value.value;
  }
  throw new TypeError('the CIDFont holds a width that is not a number');
};

// The widths a CIDFont's W array gives (ISO 32000-1:2008, 9.7.4.3), in its two forms `c [w1 w2 …]` and `cfirst clast w`, as a map from CID to width; DW, 1000 when absent, is the width of every other CID.
const cidWidthsOf = ({ objects }: FontSource, dictionary: PdfDictionaryEntries): ((cid: number) => number) => {
  const array = objects.deref(dictionary.get(WIDTHS));
  const items = array?.kind === 'array' ? array.items.map(item => objects.deref(item)) : [];
  const defaultWidth = dictionary.get(DEFAULT_WIDTH) === undefined ? 1000 : numeric(objects.deref(dictionary.get(DEFAULT_WIDTH)));
  const widths = new Map<number, number>();
  for (let at = 0; at < items.length;) {
    const first = numeric(items[at]);
    const next = items[at + 1];
    if (next?.kind === 'array') {
      for (const [offset, width] of next.items.entries()) {
        widths.set(first + offset, numeric(objects.deref(width)));
      }
      at += 2;
    } else {
      const last = numeric(next);
      const width = numeric(items[at + 2]);
      for (let cid = first; cid <= last; cid++) {
        widths.set(cid, width);
      }
      at += 3;
    }
  }
  return cid => widths.get(cid) ?? defaultWidth;
};

// The page's text through the content interpreter, which loads each font's FontModel as text showing and extraction do, and each glyph's outline from fontOutlines with one cache for the document.
const readPage = (bytes: Uint8Array): ReadPage => {
  const document = loadDocument(bytes);
  const internals = internalsOf(document);
  if (internals === undefined) {
    throw new Error('the loaded document has no internals');
  }
  return withDocumentOperation(document, () => {
    const shown: Array<{ readonly font: FontModel; readonly glyph: FontGlyph }> = [];
    interpretPage(internals, 0, {
      text: event => {
        shown.push(...event.shown.glyphs.map(glyph => ({ font: event.font, glyph })));
        return undefined;
      },
    });
    const font = shown[0]?.font;
    if (font === undefined) {
      throw new Error('the page shows no text');
    }
    const cache = new GlyphOutlineCache();
    const outlines = fontOutlines(internals, outlineFont(font), cache);
    const descriptor = readDescriptor(internals, font.descendant?.dictionary ?? font.dictionary);
    const stream = internals.objects.deref(descriptor.dictionary?.get(FONT_FILE_3) ?? descriptor.dictionary?.get(FONT_FILE_2));
    const program = stream?.kind === 'stream' ? decodedData(internals, stream) : 'the font embeds no program';
    if (typeof program === 'string') {
      throw new TypeError(program);
    }
    // The widths as the document records them, read from the descendant as written, since the model keeps no W array once its widths are built.
    const written = internals.objects.deref(font.reference);
    const descendant = written?.kind === 'dictionary' ? descendantOf(internals, written.entries) : undefined;
    if (descendant === undefined) {
      throw new Error('the page font has no CIDFont');
    }
    return {
      shown: shown.map(entry => ({ ...entry, result: outlines.outline(entry.glyph) })),
      program,
      recordedWidth: cidWidthsOf(internals, descendant.dictionary),
    };
  });
};

describe('glyph outlines of the fonts this library embeds, against FreeType', () => {
  it.each(PAGES)(
    'draws each glyph $text shows in $name, embedded for $writingMode writing, as FreeType draws it from the embedded program and from the installed face',
    async ({ name, program, writingMode, text }) => {
      const source = SOURCES.get(name);
      if (source === undefined) {
        throw new Error(`${name} is not installed`);
      }
      const characters = Array.from(text);
      const sourceGlyphs = characters.map(character => {
        const glyph = source.font.glyphId(character.codePointAt(0) ?? 0);
        return writingMode === 'vertical' ? source.font.verticalAlternate(glyph, { script: scriptOf(character) }) : glyph;
      });
      expect(new Set(sourceGlyphs).size).toBe(characters.length);
      const { shown, program: embedded, recordedWidth } = readPage(textPage(source.font, writingMode, text));
      expect(shown.map(({ font }) => [font.subtype, font.descendant?.subtype, font.writingMode])).toStrictEqual(
        characters.map(() => ['Type0', program === 'cff' ? 'CIDFontType0' : 'CIDFontType2', writingMode === 'vertical' ? 1 : 0]),
      );
      const outlines = shown.map(({ result }) => {
        if (result.kind !== 'outline') {
          throw new Error(`a glyph has no outline: ${result.kind}`);
        }
        return result;
      });
      // A CID-keyed CFF program written by embedFont draws CID c with glyph c, and FreeType loads a glyph of a bare CID-keyed CFF font by its CID; a TrueType program keeps the glyph indexes of the installed face.
      expect(outlines.map(({ glyph }) => glyph)).toStrictEqual(program === 'cff' ? shown.map(({ glyph }) => glyph.cid) : sourceGlyphs);
      const embeddedIndexes = program === 'cff' ? shown.map(({ glyph }) => glyph.cid ?? 0) : sourceGlyphs;

      await using directory = await mkdtempDisposable(path.join(tmpdir(), 'pdfwright-embedded-'));
      const file = path.join(directory.path, program === 'cff' ? 'font.cff' : 'font.ttf');
      await writeFile(file, embedded);
      const fromProgram = await freeTypeOutlines(file, 0, embeddedIndexes);
      const fromFace = await freeTypeOutlines(source.file, source.face, sourceGlyphs);
      const programTables = program === 'truetype' ? tablesIn(embedded, 0) : undefined;

      // In glyph space, a thousand units to the em; a TrueType glyph scaled by 1000 / unitsPerEm.
      const check = (
        reference: { readonly unitsPerEm: number; readonly glyphs: ReadonlyArray<FreeTypeGlyph> },
        tables: Tables | undefined,
        indexes: ReadonlyArray<number>,
      ) =>
        disagreements(
          indexes,
          reference.glyphs.map(glyph => ({ ...glyph, path: scaled(glyph.path, 1000 / reference.unitsPerEm) })),
          (_, index) => ({
            path: outlines[index]?.path ?? { verbs: new Uint8Array(), points: new Float64Array() },
            tolerance:
              ((tables === undefined ? CFF_TOLERANCE : scaledComposite(tables, indexes[index] ?? 0) ? SCALED_COMPOSITE_TOLERANCE : TRUETYPE_TOLERANCE) * 1000) /
              reference.unitsPerEm,
          }),
        );
      const againstProgram = check(fromProgram, programTables, embeddedIndexes);
      const againstFace = check(fromFace, program === 'truetype' ? source.tables : undefined, sourceGlyphs);
      expect(againstProgram.found).toStrictEqual([]);
      expect(againstFace.found).toStrictEqual([]);
      expect([againstProgram.compared, againstFace.compared]).toStrictEqual([characters.length, characters.length]);
      expect(outlines.map(({ programAdvance, pdfWidth }) => [typeof programAdvance, typeof pdfWidth])).toStrictEqual(
        characters.map(() => ['number', 'number']),
      );
      for (const [index, { programAdvance, pdfWidth }] of outlines.entries()) {
        expect(programAdvance).toBeCloseTo(((fromProgram.glyphs[index]?.advance ?? Number.NaN) * 1000) / fromProgram.unitsPerEm, 9);
        const cid = shown[index]?.glyph.cid;
        expect(cid).toBeTypeOf('number');
        expect(pdfWidth).toBeCloseTo(cid === undefined ? Number.NaN : recordedWidth(cid), 9);
      }
    },
    120_000,
  );
});
