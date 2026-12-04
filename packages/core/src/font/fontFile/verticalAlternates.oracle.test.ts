import type { SyntheticGsub, SyntheticLookup, SyntheticSubtable } from '../../testing/syntheticGsub.ts';
import type { SyntheticFontOptions } from '../../testing/syntheticTrueType.ts';
import type { OpenTypeFont } from './parseOpenTypeFont.ts';
import type { VerticalAlternateOptions } from './verticalAlternates.ts';

import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { runText } from '../../../../../scripts/readerOracle.ts';
import { ParseError } from '../../error/parseError.ts';
import { UnsupportedFeatureError } from '../../error/unsupportedFeatureError.ts';
import { syntheticGsub } from '../../testing/syntheticGsub.ts';
import { syntheticFontTables, syntheticSfnt, syntheticTrueType, u16, u32 } from '../../testing/syntheticTrueType.ts';

import { parseOpenTypeFont } from './parseOpenTypeFont.ts';

// The devcontainer and the CI oracle job install fonts-noto-cjk and fonts-ipafont-gothic, which have vert features; the test reads every installed font that has one, apart from the faces the library refuses by design, which HarfBuzz may still shape.
const REQUIRED = ['/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc', '/usr/share/fonts/opentype/ipafont-gothic/ipag.ttf'];

/** One selection of a face as HarfBuzz shapes it: a script and language system tag the face lists, or no script, and every glyph that shaping top to bottom changes, with the glyph it gives. */
interface HarfBuzzSelection {
  readonly script: string | null;
  readonly language: string | null;
  readonly glyphs: ReadonlyArray<readonly [number, number]>;
}

interface HarfBuzzFace {
  readonly file: string;
  readonly face: number;
  readonly glyphCount: number;
  readonly selections: ReadonlyArray<HarfBuzzSelection>;
}

// HarfBuzz through Python's ctypes, from the libharfbuzz0b that MuPDF and Chromium use, for each face of the files given whose GSUB has a vert feature.
// It shapes every glyph of the face top to bottom, with vert on and every other default substitution feature off, once with no script and once for every script and language system the face lists. A font whose nominal glyph functions map the private-use code point U+F0000 + g to glyph g lets it shape glyphs no character maps to.
const HARFBUZZ_SCRIPT = String.raw`
import ctypes, ctypes.util, json, sys
path = ctypes.util.find_library('harfbuzz')
if path is None:
    sys.exit('HarfBuzz is not installed')
hb = ctypes.CDLL(path)
c_uint, c_u32, c_vp = ctypes.c_uint, ctypes.c_uint32, ctypes.c_void_p
NOMINAL = ctypes.CFUNCTYPE(ctypes.c_int, c_vp, c_vp, c_u32, ctypes.POINTER(c_u32), c_vp)
NOMINALS = ctypes.CFUNCTYPE(c_uint, c_vp, c_vp, c_uint, c_vp, c_uint, c_vp, c_uint, c_vp)
for name, restype, argtypes in [
    ('hb_blob_create_from_file', c_vp, [ctypes.c_char_p]),
    ('hb_face_count', c_uint, [c_vp]),
    ('hb_face_create', c_vp, [c_vp, c_uint]),
    ('hb_face_get_glyph_count', c_uint, [c_vp]),
    ('hb_font_create', c_vp, [c_vp]),
    ('hb_font_create_sub_font', c_vp, [c_vp]),
    ('hb_font_funcs_create', c_vp, []),
    ('hb_font_funcs_set_nominal_glyph_func', None, [c_vp, NOMINAL, c_vp, c_vp]),
    ('hb_font_funcs_set_nominal_glyphs_func', None, [c_vp, NOMINALS, c_vp, c_vp]),
    ('hb_font_set_funcs', None, [c_vp, c_vp, c_vp, c_vp]),
    ('hb_ot_layout_table_get_script_tags', c_uint, [c_vp, c_u32, c_uint, ctypes.POINTER(c_uint), ctypes.POINTER(c_u32)]),
    ('hb_ot_layout_script_get_language_tags', c_uint, [c_vp, c_u32, c_uint, c_uint, ctypes.POINTER(c_uint), ctypes.POINTER(c_u32)]),
    ('hb_ot_layout_table_get_feature_tags', c_uint, [c_vp, c_u32, c_uint, ctypes.POINTER(c_uint), ctypes.POINTER(c_u32)]),
    ('hb_ot_tag_to_script', c_u32, [c_u32]),
    ('hb_language_from_string', c_vp, [ctypes.c_char_p, ctypes.c_int]),
    ('hb_buffer_create', c_vp, []),
    ('hb_buffer_destroy', None, [c_vp]),
    ('hb_buffer_add_utf32', None, [c_vp, ctypes.POINTER(c_u32), ctypes.c_int, c_uint, ctypes.c_int]),
    ('hb_buffer_set_direction', None, [c_vp, ctypes.c_int]),
    ('hb_buffer_set_flags', None, [c_vp, ctypes.c_int]),
    ('hb_buffer_set_script', None, [c_vp, c_u32]),
    ('hb_buffer_set_language', None, [c_vp, c_vp]),
    ('hb_buffer_set_cluster_level', None, [c_vp, ctypes.c_int]),
    ('hb_buffer_get_glyph_infos', c_vp, [c_vp, ctypes.POINTER(c_uint)]),
    ('hb_feature_from_string', ctypes.c_int, [ctypes.c_char_p, ctypes.c_int, c_vp]),
    ('hb_shape', None, [c_vp, c_vp, c_vp, c_uint]),
]:
    function = getattr(hb, name)
    function.restype = restype
    function.argtypes = argtypes
GSUB = 0x47535542
DEFAULT_LANGUAGE = 0xFFFF
VERT = 0x76657274
tag = lambda value: value.to_bytes(4, 'big').decode('latin-1')

def listed(get, *args):
    count = c_uint(4096)
    values = (c_u32 * 4096)()
    get(*args, 0, ctypes.byref(count), values)
    return [values[index] for index in range(count.value)]

# Glyph g is shaped as the private-use code point FIRST + g, which a font of the face maps straight to glyph g.
FIRST = 0xF0000
@NOMINAL
def nominal(font, data, unicode, glyph, user):
    glyph[0] = unicode - FIRST
    return 1
@NOMINALS
def nominals(font, data, count, first_unicode, unicode_stride, first_glyph, glyph_stride, user):
    if count == 0:
        return 0
    us, gs = unicode_stride // 4, glyph_stride // 4
    unicodes = (c_u32 * ((count - 1) * us + 1)).from_address(first_unicode)
    glyphs = (c_u32 * ((count - 1) * gs + 1)).from_address(first_glyph)
    glyphs[0::gs] = [unicode - FIRST for unicode in unicodes[0::us]]
    return count
funcs = hb.hb_font_funcs_create()
hb.hb_font_funcs_set_nominal_glyph_func(funcs, nominal, None, None)
hb.hb_font_funcs_set_nominal_glyphs_func(funcs, nominals, None, None)

class Feature(ctypes.Structure):
    _fields_ = [('tag', c_u32), ('value', c_u32), ('start', c_uint), ('end', c_uint)]
class Info(ctypes.Structure):
    _fields_ = [('codepoint', c_u32), ('mask', c_u32), ('cluster', c_u32), ('var1', c_u32), ('var2', c_u32)]

# The features HarfBuzz applies by default that substitute glyphs, turned off so that only vert runs.
NAMES = ['-rvrn', '-ccmp', '-locl', '-rlig', '-calt', '-clig', '-liga', '-rclt', '-ljmo', '-vjmo', '-tjmo', '-frac', '-numr', '-dnom', '+vert']
FEATURES = (Feature * len(NAMES))()
for index, name in enumerate(NAMES):
    if not hb.hb_feature_from_string(name.encode(), -1, ctypes.byref(FEATURES[index])):
        sys.exit('bad feature ' + name)

def shape(font, count, script, language):
    buffer = hb.hb_buffer_create()
    codepoints = (c_u32 * count)(*range(FIRST, FIRST + count))
    hb.hb_buffer_add_utf32(buffer, codepoints, count, 0, count)
    hb.hb_buffer_set_direction(buffer, 6)
    hb.hb_buffer_set_flags(buffer, 0x4 | 0x10)
    hb.hb_buffer_set_script(buffer, script)
    if language is not None:
        hb.hb_buffer_set_language(buffer, language)
    hb.hb_buffer_set_cluster_level(buffer, 2)
    hb.hb_shape(font, buffer, FEATURES, len(NAMES))
    length = c_uint()
    infos = (Info * count).from_address(hb.hb_buffer_get_glyph_infos(buffer, ctypes.byref(length)))
    if length.value != count:
        sys.exit('shaping changed the number of glyphs')
    out = [[index, info.codepoint] for index, info in enumerate(infos) if info.cluster != index or info.codepoint != index]
    hb.hb_buffer_destroy(buffer)
    return out

result = []
for file in sys.argv[1:]:
    blob = hb.hb_blob_create_from_file(file.encode())
    for face_index in range(hb.hb_face_count(blob)):
        face = hb.hb_face_create(blob, face_index)
        feature_tags = listed(hb.hb_ot_layout_table_get_feature_tags, face, GSUB)
        if VERT not in feature_tags:
            continue
        font = hb.hb_font_create_sub_font(hb.hb_font_create(face))
        hb.hb_font_set_funcs(font, funcs, None, None)
        count = hb.hb_face_get_glyph_count(face)
        selections = [{'script': None, 'language': None, 'glyphs': shape(font, count, 0, None)}]
        for script_index, script_tag in enumerate(listed(hb.hb_ot_layout_table_get_script_tags, face, GSUB)):
            languages = listed(hb.hb_ot_layout_script_get_language_tags, face, GSUB, script_index)
            for language_index in [DEFAULT_LANGUAGE] + list(range(len(languages))):
                language_tag = None if language_index == DEFAULT_LANGUAGE else tag(languages[language_index])
                # HarfBuzz reads the script tag and the language system tag back from these, and a language system tag the Script table does not list selects the default one.
                script = hb.hb_ot_tag_to_script(script_tag)
                language = hb.hb_language_from_string(('x-hbot' + (language_tag or 'QQQQ').strip()).encode(), -1)
                selections.append({'script': tag(script_tag), 'language': language_tag, 'glyphs': shape(font, count, script, language)})
        result.append({'file': file, 'face': face_index, 'glyphCount': count, 'selections': selections})
json.dump(result, sys.stdout)
`;

const harfBuzz = async (files: ReadonlyArray<string>): Promise<ReadonlyArray<HarfBuzzFace>> => {
  const parsed: unknown = JSON.parse(await runText('python3', ['-I', '-c', HARFBUZZ_SCRIPT, ...files]));
  if (!Array.isArray(parsed)) {
    throw new TypeError('the HarfBuzz script did not print a list');
  }
  // The script's output is trusted test data whose shape the interface above describes.
  return parsed.filter((entry): entry is HarfBuzzFace => typeof entry === 'object' && entry !== null && 'selections' in entry);
};

const optionsOf = (selection: HarfBuzzSelection): VerticalAlternateOptions | undefined => {
  if (selection.script === null) {
    return undefined;
  }
  return selection.language === null ? { script: selection.script } : { script: selection.script, language: selection.language };
};

const nameOf = (selection: HarfBuzzSelection): string => `${String(selection.script)}/${String(selection.language)}`;

// Fonts whose selections reach no vert feature, where HarfBuzz applies the first vert feature of the FeatureList: feature 0, which maps glyph 5 to 8 and no language system names; features 1 and 2 map it to 6 and 7, and feature 3 maps glyph 4 to 3.
const CRAFTED: ReadonlyArray<readonly [string, SyntheticGsub['scripts']]> = [
  ['dflt-names-none', [{ tag: 'DFLT', defaultLangSys: { features: [] } }]],
  ['jan-names-none', [{ tag: 'DFLT', defaultLangSys: { features: [1] }, languages: [['JAN', { features: [] }]] }]],
  ['kana-only', [{ tag: 'kana', defaultLangSys: { features: [1] } }]],
  [
    'hani-and-kana',
    [
      { tag: 'hani', defaultLangSys: { features: [2] } },
      { tag: 'kana', defaultLangSys: { features: [1] } },
    ],
  ],
  [
    'kana-null',
    [
      { tag: 'DFLT', defaultLangSys: { features: [1] } },
      { tag: 'kana', table: 'NULL' },
    ],
  ],
  ['jan-null', [{ tag: 'DFLT', defaultLangSys: { features: [1] }, languages: [['JAN', 'NULL']] }]],
  [
    'dflt-null',
    [
      { tag: 'DFLT', table: 'NULL' },
      { tag: 'latn', defaultLangSys: { features: [2] } },
    ],
  ],
  ['required-only', [{ tag: 'DFLT', defaultLangSys: { required: 3, features: [] } }]],
];

const craftedOptions = (scripts: SyntheticGsub['scripts']): SyntheticFontOptions => ({
  name: 'PdfwrightCraftedVertical',
  glyphs: Array.from({ length: 10 }, () => ({ advance: 1000 })),
  characters: [[0x41, 1]],
  gsub: syntheticGsub({
    scripts,
    features: [0, 1, 2, 3].map(index => ({ tag: 'vert', lookups: [index] })),
    lookups: (
      [
        [5, 8],
        [5, 6],
        [5, 7],
        [4, 3],
      ] as const
    ).map(([glyph, substitute]) => ({ subtables: [{ format: 2, coverage: { format: 1, glyphs: [glyph] }, substitutes: [substitute] }] })),
  }),
});

const craftedFont = (scripts: SyntheticGsub['scripts']): Uint8Array => syntheticTrueType(craftedOptions(scripts));

const single56: SyntheticSubtable = { format: 2, coverage: { format: 1, glyphs: [5] }, substitutes: [6] };
const control: SyntheticLookup = { subtables: [{ format: 2, coverage: { format: 1, glyphs: [4] }, substitutes: [3] }] };
// Fonts with a NULL offset where the specification expects a table, each read by HarfBuzz and by the reader as a table that adds nothing: a format 2 Coverage, a subtable in a Lookup table, an extensionOffset, a Feature table, listed first or second, and a Lookup table; and an extension lookup with a NULL subtable offset beside a subtable, which both drop, while a second lookup maps glyph 4 to 3. Each font's DFLT default language system lists feature 0 and kana's feature 1, unless the font names its own scripts.
const NULL_CRAFTED: ReadonlyArray<readonly [string, Omit<SyntheticGsub, 'scripts'> & Partial<Pick<SyntheticGsub, 'scripts'>>]> = [
  ['null-coverage', { features: [{ tag: 'vert', lookups: [0] }], lookups: [{ subtables: [{ raw: [...u16(2, 0, 1, 7)] }, single56] }] }],
  ['null-subtable', { features: [{ tag: 'vert', lookups: [0] }], lookups: [{ flag: 0x08, subtables: ['NULL', single56] }] }],
  [
    'null-extension',
    {
      features: [{ tag: 'vert', lookups: [0, 1] }],
      lookups: [{ type: 7, subtables: [{ raw: [...u16(1, 1), ...u32(0)] }] }, { subtables: [single56] }],
    },
  ],
  [
    'null-feature',
    {
      features: [
        { tag: 'vert', lookups: [], table: 'NULL' },
        { tag: 'vert', lookups: [0] },
      ],
      lookups: [{ subtables: [single56] }],
    },
  ],
  [
    'null-feature-listed',
    {
      scripts: [
        { tag: 'DFLT', defaultLangSys: { features: [1] } },
        { tag: 'kana', defaultLangSys: { features: [0] } },
      ],
      features: [
        { tag: 'vert', lookups: [0] },
        { tag: 'vert', lookups: [], table: 'NULL' },
      ],
      lookups: [{ subtables: [single56] }],
    },
  ],
  ['null-lookup', { features: [{ tag: 'vert', lookups: [0, 1] }], lookups: ['NULL', { subtables: [single56] }] }],
  ['null-extension-subtable', { features: [{ tag: 'vert', lookups: [0, 1] }], lookups: [{ subtables: ['NULL', single56], extension: true }, control] }],
];

const nullFont = (gsub: (typeof NULL_CRAFTED)[number][1]): Uint8Array =>
  syntheticTrueType({
    ...craftedOptions([]),
    gsub: syntheticGsub({
      scripts: gsub.scripts ?? [
        { tag: 'DFLT', defaultLangSys: { features: [0] } },
        { tag: 'kana', defaultLangSys: { features: [1] } },
      ],
      features: gsub.features,
      lookups: gsub.lookups,
    }),
  });

// A face without an hmtx table, whose GSUB HarfBuzz shapes and which the library fails to parse with a ParseError rather than refusing it by design.
const unparsedFont = (): Uint8Array => syntheticTrueType({ ...craftedOptions([{ tag: 'DFLT', defaultLangSys: { features: [1] } }]), omit: ['hmtx'] });

// A face whose outlines are a CFF2 table, which the library refuses by design and HarfBuzz shapes: version 2.0, a 5-byte header and an empty Top DICT, with a maxp table of version 0.5.
const cff2Font = (): Uint8Array =>
  syntheticSfnt(
    [
      ...syntheticFontTables(craftedOptions([{ tag: 'DFLT', defaultLangSys: { features: [1] } }]), 'cff', false),
      ['CFF2', [2, 0, 5, ...u16(0)]],
      ['maxp', [...u32(0x00_00_50_00), ...u16(10)]],
    ],
    'cff',
  );

// Small kana and the punctuation, brackets and long vowel mark Japanese vertical text sets upright in their vertical forms, and Latin letters, which it rotates instead.
const JAPANESE = [
  '、',
  '。',
  '「',
  '」',
  '（',
  '）',
  'ー',
  'ぁ',
  'ぃ',
  'ぅ',
  'ぇ',
  'ぉ',
  'っ',
  'ゃ',
  'ゅ',
  'ょ',
  'ゎ',
  'ゕ',
  'ゖ',
  'ァ',
  'ィ',
  'ゥ',
  'ェ',
  'ォ',
  'ッ',
  'ャ',
  'ュ',
  'ョ',
  'ヮ',
  'ヵ',
  'ヶ',
  'ㇰ',
  'ㇱ',
];
const LATIN = ['A', 'B', 'C', 'X', 'Y', 'Z', 'a', 'b', 'c', 'x', 'y', 'z'];

describe('verticalAlternate against HarfBuzz', async () => {
  const listed = (await runText('fc-list', ['--format', '%{file}\n'])).split('\n').filter(file => file !== '');
  const files = [...new Set(await Promise.all(listed.map(async file => realpath(file))))].toSorted();
  const fonts = new Map<string, Uint8Array>();
  // HarfBuzz reads the crafted fonts from a temporary directory, and the reader from the bytes kept here.
  const directory = await mkdtemp(path.join(tmpdir(), 'pdfwright-vert-'));
  const cff2File = path.join(directory, 'cff2.otf');
  const unparsedFile = path.join(directory, 'unparsed.ttf');
  let crafted: ReadonlyArray<HarfBuzzFace>;
  let cff2: ReadonlyArray<HarfBuzzFace>;
  let nullCrafted: ReadonlyArray<HarfBuzzFace>;
  let unparsed: ReadonlyArray<HarfBuzzFace>;
  try {
    const craftedFiles = await Promise.all(
      [
        ...CRAFTED.map(([name, scripts]) => [`${name}.ttf`, craftedFont(scripts)] as const),
        ...NULL_CRAFTED.map(([name, gsub]) => [`${name}.ttf`, nullFont(gsub)] as const),
        ['cff2.otf', cff2Font()] as const,
        ['unparsed.ttf', unparsedFont()] as const,
      ].map(async ([name, bytes]) => {
        const file = path.join(directory, name);
        await writeFile(file, bytes);
        fonts.set(file, bytes);
        return file;
      }),
    );
    const shaped = await harfBuzz(craftedFiles);
    const isNull = (entry: HarfBuzzFace): boolean => path.basename(entry.file).startsWith('null-');
    crafted = shaped.filter(entry => entry.file !== cff2File && entry.file !== unparsedFile && !isNull(entry));
    unparsed = shaped.filter(entry => entry.file === unparsedFile);
    nullCrafted = shaped.filter(isNull);
    cff2 = shaped.filter(entry => entry.file === cff2File);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
  const fontOf = async (entry: HarfBuzzFace): Promise<OpenTypeFont> => {
    let bytes = fonts.get(entry.file);
    if (bytes === undefined) {
      bytes = new Uint8Array(await readFile(entry.file));
      fonts.set(entry.file, bytes);
    }
    return parseOpenTypeFont(bytes, { face: entry.face, copyInput: false });
  };
  // A face the library refuses by design, with an UnsupportedFeatureError such as one for CFF2 outlines, is left out with the class and reason; a face that fails to parse for any other reason is compared, so that its test fails.
  const faces: Array<HarfBuzzFace> = [];
  const skipped: Array<string> = [];
  for (const entry of [...(await harfBuzz(files)), ...crafted, ...nullCrafted, ...cff2, ...unparsed]) {
    try {
      await fontOf(entry);
      faces.push(entry);
    } catch (error) {
      if (!(error instanceof UnsupportedFeatureError)) {
        faces.push(entry);
        continue;
      }
      skipped.push(`${entry.file} face ${String(entry.face)}: ${error.name} ${String(error.reason)}`);
    }
  }

  // The faces compared below: all but the one that fails to parse as intended.
  const compared = faces.filter(entry => entry.file !== unparsedFile);

  it('finds the installed fonts with vertical alternates, and leaves out none of them', () => {
    expect(REQUIRED.filter(file => !faces.some(entry => entry.file === file))).toStrictEqual([]);
    expect(skipped.filter(line => REQUIRED.some(file => line.startsWith(`${file} `)))).toStrictEqual([]);
  });

  it('leaves out only the faces the library refuses by design, such as one with CFF2 outlines, which HarfBuzz shapes', () => {
    expect(cff2.map(entry => entry.selections.map(selection => [nameOf(selection), selection.glyphs.filter(([glyph]) => glyph === 5)]))).toStrictEqual([
      [
        ['null/null', [[5, 6]]],
        ['DFLT/null', [[5, 6]]],
      ],
    ]);
    expect(skipped.filter(line => line.startsWith(`${cff2File} `))).toStrictEqual([`${cff2File} face 0: UnsupportedFeatureError font-cff2`]);
  });

  // The face's own comparison is left out below, because it fails as intended.
  it('compares rather than leaves out a face that fails to parse with a ParseError, which HarfBuzz shapes', async () => {
    expect(unparsed.map(entry => entry.selections.map(selection => [nameOf(selection), selection.glyphs.filter(([glyph]) => glyph === 5)]))).toStrictEqual([
      [
        ['null/null', [[5, 6]]],
        ['DFLT/null', [[5, 6]]],
      ],
    ]);
    expect(faces.filter(entry => entry.file === unparsedFile)).toStrictEqual(unparsed);
    expect(skipped.filter(line => line.startsWith(`${unparsedFile} `))).toStrictEqual([]);
    for (const entry of unparsed) {
      await expect(fontOf(entry)).rejects.toThrow(ParseError);
      await expect(fontOf(entry)).rejects.toThrow(expect.objectContaining({ reason: 'font-missing-hmtx' }));
    }
  });

  // Each selection of each crafted font, as HarfBuzz shapes glyphs 4 and 5; the reader is compared with it on every glyph below.
  it('applies the first vert feature where the selection reaches none in HarfBuzz, on the crafted fonts', () => {
    expect(
      crafted.map(entry => [
        path.basename(entry.file, '.ttf'),
        entry.selections.map(selection => [nameOf(selection), selection.glyphs.filter(([glyph]) => glyph === 4 || glyph === 5)]),
      ]),
    ).toStrictEqual([
      [
        'dflt-names-none',
        [
          ['null/null', [[5, 8]]],
          ['DFLT/null', [[5, 8]]],
        ],
      ],
      [
        'jan-names-none',
        [
          ['null/null', [[5, 6]]],
          ['DFLT/null', [[5, 6]]],
          ['DFLT/JAN ', [[5, 8]]],
        ],
      ],
      [
        'kana-only',
        [
          ['null/null', [[5, 8]]],
          ['kana/null', [[5, 6]]],
        ],
      ],
      [
        'hani-and-kana',
        [
          ['null/null', [[5, 8]]],
          ['hani/null', [[5, 7]]],
          ['kana/null', [[5, 6]]],
        ],
      ],
      [
        'kana-null',
        [
          ['null/null', [[5, 6]]],
          ['DFLT/null', [[5, 6]]],
          ['kana/null', [[5, 8]]],
        ],
      ],
      [
        'jan-null',
        [
          ['null/null', [[5, 6]]],
          ['DFLT/null', [[5, 6]]],
          ['DFLT/JAN ', [[5, 8]]],
        ],
      ],
      [
        'dflt-null',
        [
          ['null/null', [[5, 8]]],
          ['DFLT/null', [[5, 8]]],
          ['latn/null', [[5, 7]]],
        ],
      ],
      [
        'required-only',
        [
          [
            'null/null',
            [
              [4, 3],
              [5, 8],
            ],
          ],
          [
            'DFLT/null',
            [
              [4, 3],
              [5, 8],
            ],
          ],
        ],
      ],
    ]);
  });

  // Each selection of each font with a NULL offset, as HarfBuzz shapes glyph 5; the reader is compared with it on every glyph below.
  it('reads a NULL offset where a table is expected as a table that adds nothing in HarfBuzz, on the crafted fonts', () => {
    expect(
      nullCrafted.map(entry => [
        path.basename(entry.file, '.ttf'),
        entry.selections.map(selection => [nameOf(selection), selection.glyphs.filter(([glyph]) => glyph === 5)]),
      ]),
    ).toStrictEqual([
      [
        'null-coverage',
        [
          ['null/null', [[5, 6]]],
          ['DFLT/null', [[5, 6]]],
          ['kana/null', [[5, 6]]],
        ],
      ],
      [
        'null-subtable',
        [
          ['null/null', [[5, 6]]],
          ['DFLT/null', [[5, 6]]],
          ['kana/null', [[5, 6]]],
        ],
      ],
      [
        'null-extension',
        [
          ['null/null', [[5, 6]]],
          ['DFLT/null', [[5, 6]]],
          ['kana/null', [[5, 6]]],
        ],
      ],
      [
        'null-feature',
        [
          ['null/null', []],
          ['DFLT/null', []],
          ['kana/null', [[5, 6]]],
        ],
      ],
      [
        'null-feature-listed',
        [
          ['null/null', []],
          ['DFLT/null', []],
          ['kana/null', [[5, 6]]],
        ],
      ],
      [
        'null-lookup',
        [
          ['null/null', [[5, 6]]],
          ['DFLT/null', [[5, 6]]],
          ['kana/null', [[5, 6]]],
        ],
      ],
      [
        'null-extension-subtable',
        [
          ['null/null', []],
          ['DFLT/null', []],
          ['kana/null', []],
        ],
      ],
    ]);
  });

  it.each(compared.map(entry => [`${entry.file.split('/').at(-1) ?? ''} face ${String(entry.face)}`, entry] as const))(
    'agrees with HarfBuzz shaping top to bottom on every glyph, with no script and in every script and language system of %s',
    async (_, entry) => {
      const font = await fontOf(entry);
      expect(font.glyphCount).toBe(entry.glyphCount);
      const disagreements: Array<string> = [];
      for (const selection of entry.selections) {
        const options = optionsOf(selection);
        const expected = new Map(selection.glyphs);
        for (let glyph = 0; glyph < font.glyphCount; glyph++) {
          const actual = font.verticalAlternate(glyph, options);
          if (actual !== (expected.get(glyph) ?? glyph)) {
            disagreements.push(`${nameOf(selection)} glyph ${String(glyph)}: ${String(actual)}, HarfBuzz ${String(expected.get(glyph) ?? glyph)}`);
          }
        }
      }
      expect(disagreements.slice(0, 20)).toStrictEqual([]);
      // Every selection substitutes some glyph, so that the comparison is not vacuous, apart from those of the fonts whose DFLT language system lists only a NULL Feature table.
      expect(entry.selections.filter(selection => selection.glyphs.length === 0).map(nameOf)).toStrictEqual(
        ['null-feature.ttf', 'null-feature-listed.ttf'].includes(path.basename(entry.file)) ? ['null/null', 'DFLT/null'] : [],
      );
    },
  );

  // The Japanese faces: Noto CJK's Traditional Chinese and Hong Kong faces map 、 and 。 to centred glyphs, which keep their form in vertical text.
  it('gives the vertical forms of Japanese punctuation, brackets, the long vowel mark and small kana, and none for Latin letters, in the Japanese faces in kana with JAN', async () => {
    const report: Array<string> = [];
    for (const entry of compared) {
      const font = await fontOf(entry);
      if (!/jp|^IPA/u.test(font.postScriptName ?? '')) {
        continue;
      }
      const has = (character: string): boolean => {
        const glyph = font.glyphId(character.codePointAt(0) ?? 0);
        return font.verticalAlternate(glyph, { script: 'kana', language: 'JAN' }) !== glyph;
      };
      report.push(
        `${entry.file} ${String(entry.face)}: ${JAPANESE.filter(character => !has(character)).join('')}|${LATIN.filter(character => has(character)).join('')}`,
      );
    }
    expect(report).toStrictEqual(report.map(line => `${line.slice(0, line.indexOf(': '))}: |`));
    expect(report.length).toBeGreaterThan(0);
  });

  // IPAGothic and IPAPGothic list hani, kana and latn and no DFLT Script table, so a call without a script reads latn, where HarfBuzz with no script set reads it too.
  it('falls back to latn without a script in the IPA faces, giving the vertical forms of 、。「」ー as HarfBuzz does with no script set', async () => {
    const ipa = compared.filter(entry => /ipag/u.test(entry.file));
    expect(ipa.map(entry => entry.selections.some(selection => selection.script === 'DFLT'))).toStrictEqual([false, false]);
    for (const entry of ipa) {
      const font = await fontOf(entry);
      const harfBuzz = new Map(entry.selections.find(selection => selection.script === null)?.glyphs);
      const glyphs = Array.from('、。「」ー', character => font.glyphId(character.codePointAt(0) ?? 0));
      expect(glyphs.map(glyph => font.verticalAlternate(glyph))).toStrictEqual(glyphs.map(glyph => harfBuzz.get(glyph)));
      expect(glyphs.every(glyph => harfBuzz.has(glyph))).toBe(true);
    }
  });
});
