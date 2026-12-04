import type { OpenTypeFont } from './parseOpenTypeFont.ts';
import type { VerticalAlternateOptions } from './verticalAlternates.ts';

import { readFile, realpath } from 'node:fs/promises';

import { describe, expect, it } from 'vitest';

import { runText } from '../../../../../scripts/readerOracle.ts';

import { parseOpenTypeFont } from './parseOpenTypeFont.ts';

// The devcontainer and the CI oracle job install fonts-noto-cjk and fonts-ipafont-gothic, which have vert features; the test reads every installed font that has one.
const REQUIRED = ['/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc', '/usr/share/fonts/opentype/ipafont-gothic/ipag.ttf'];

/** One selection of a face as HarfBuzz shapes it: a script and language system tag the face lists, or no script; whether the language system HarfBuzz selects lists vert; and every glyph that shaping top to bottom changes, with the glyph it gives. */
interface HarfBuzzSelection {
  readonly script: string | null;
  readonly language: string | null;
  readonly listsVert: boolean;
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
    ('hb_ot_layout_table_select_script', ctypes.c_int, [c_vp, c_u32, c_uint, c_vp, ctypes.POINTER(c_uint), ctypes.POINTER(c_u32)]),
    ('hb_ot_layout_language_get_required_feature', ctypes.c_int, [c_vp, c_u32, c_uint, c_uint, ctypes.POINTER(c_uint), ctypes.POINTER(c_u32)]),
    ('hb_ot_layout_language_get_feature_indexes', c_uint, [c_vp, c_u32, c_uint, c_uint, c_uint, ctypes.POINTER(c_uint), ctypes.POINTER(c_uint)]),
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

def indexes(get, *args):
    count = c_uint(65535)
    values = (c_uint * 65535)()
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

def lists_vert(face, script_index, language_index, feature_tags):
    chosen = indexes(hb.hb_ot_layout_language_get_feature_indexes, face, GSUB, script_index, language_index)
    required = c_uint()
    if hb.hb_ot_layout_language_get_required_feature(face, GSUB, script_index, language_index, ctypes.byref(required), None):
        chosen.append(required.value)
    return any(feature_tags[index] == VERT for index in chosen)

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
        # The selection with no script, whose Script table HarfBuzz picks with no script tag to try.
        script_index = c_uint()
        hb.hb_ot_layout_table_select_script(face, GSUB, 0, None, ctypes.byref(script_index), None)
        selections = [{'script': None, 'language': None, 'listsVert': lists_vert(face, script_index.value, DEFAULT_LANGUAGE, feature_tags), 'glyphs': shape(font, count, 0, None)}]
        for script_index, script_tag in enumerate(listed(hb.hb_ot_layout_table_get_script_tags, face, GSUB)):
            languages = listed(hb.hb_ot_layout_script_get_language_tags, face, GSUB, script_index)
            for language_index in [DEFAULT_LANGUAGE] + list(range(len(languages))):
                language_tag = None if language_index == DEFAULT_LANGUAGE else tag(languages[language_index])
                # HarfBuzz reads the script tag and the language system tag back from these, and a language system tag the Script table does not list selects the default one.
                script = hb.hb_ot_tag_to_script(script_tag)
                language = hb.hb_language_from_string(('x-hbot' + (language_tag or 'QQQQ').strip()).encode(), -1)
                selections.append({'script': tag(script_tag), 'language': language_tag, 'listsVert': lists_vert(face, script_index, language_index, feature_tags), 'glyphs': shape(font, count, script, language)})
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
  const faces = await harfBuzz(files);
  const fonts = new Map<string, Uint8Array>();
  const fontOf = async (entry: HarfBuzzFace): Promise<OpenTypeFont> => {
    let bytes = fonts.get(entry.file);
    if (bytes === undefined) {
      bytes = new Uint8Array(await readFile(entry.file));
      fonts.set(entry.file, bytes);
    }
    return parseOpenTypeFont(bytes, { face: entry.face, copyInput: false });
  };

  it('finds the installed fonts with vertical alternates', () => {
    expect(REQUIRED.filter(file => !faces.some(entry => entry.file === file))).toStrictEqual([]);
  });

  // HarfBuzz looks for a vert feature in the whole FeatureList when the language system it selects lists none, which this reader does not, so every selection compared must list one.
  it('finds a vert feature in every language system HarfBuzz selects', () => {
    expect(
      faces.flatMap(entry =>
        entry.selections.filter(selection => !selection.listsVert).map(selection => `${entry.file} ${String(entry.face)} ${nameOf(selection)}`),
      ),
    ).toStrictEqual([]);
  });

  it.each(faces.map(entry => [`${entry.file.split('/').at(-1) ?? ''} face ${String(entry.face)}`, entry] as const))(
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
      expect(entry.selections.every(selection => selection.glyphs.length > 0)).toBe(true);
    },
  );

  // The Japanese faces: Noto CJK's Traditional Chinese and Hong Kong faces map 、 and 。 to centred glyphs, which keep their form in vertical text.
  it('gives the vertical forms of Japanese punctuation, brackets, the long vowel mark and small kana, and none for Latin letters, in the Japanese faces in kana with JAN', async () => {
    const report: Array<string> = [];
    for (const entry of faces) {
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
    const ipa = faces.filter(entry => /ipag/u.test(entry.file));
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
