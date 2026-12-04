import type { OpenTypeFont } from './parseOpenTypeFont.ts';
import type { VerticalAlternateOptions } from './verticalAlternates.ts';

import { readFile, realpath } from 'node:fs/promises';

import { describe, expect, it } from 'vitest';

import { runText } from '../../../../../scripts/readerOracle.ts';

import { parseOpenTypeFont } from './parseOpenTypeFont.ts';

// The devcontainer and the CI oracle job install fonts-noto-cjk and fonts-ipafont-gothic, which have vert or vrt2 features; the test reads every installed font that has one.
const REQUIRED = ['/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc', '/usr/share/fonts/opentype/ipafont-gothic/ipag.ttf'];

/** One script and language system of a face, as HarfBuzz reads them: the feature the registry's rule picks, the glyphs its lookups substitute, and each character whose glyph a lookup covers, with its nominal glyph and the glyphs shaping it gives. */
interface HarfBuzzSelection {
  readonly script: string;
  readonly language: string | null;
  readonly feature: 'vert' | 'vrt2';
  readonly glyphs: ReadonlyArray<readonly [number, number]>;
  readonly shaped: ReadonlyArray<readonly [number, number, ReadonlyArray<number>]>;
}

interface HarfBuzzFace {
  readonly file: string;
  readonly face: number;
  readonly glyphCount: number;
  readonly selections: ReadonlyArray<HarfBuzzSelection>;
}

// HarfBuzz through Python's ctypes, from the libharfbuzz0b that MuPDF and Chromium use, for each face of the files given whose GSUB has a vert or vrt2 feature.
// For every script and language system the face lists, it picks the features the way the registry's vrt2 entry says, collects the input glyphs of their lookups with hb_ot_layout_lookup_collect_glyphs and composes hb_ot_layout_lookup_get_glyph_alternates over the lookups in LookupList order.
// It also shapes every character whose nominal glyph a lookup covers with hb_shape, with that script and language system, the picked feature on and every default substitution feature off: top to bottom for vert, and left to right for vrt2, since top to bottom without vert HarfBuzz substitutes Unicode vertical presentation forms first. A glyph no lookup covers cannot change under that shaping.
const HARFBUZZ_SCRIPT = String.raw`
import ctypes, ctypes.util, json, sys
path = ctypes.util.find_library('harfbuzz')
if path is None:
    sys.exit('HarfBuzz is not installed')
hb = ctypes.CDLL(path)
c_uint, c_u32, c_vp = ctypes.c_uint, ctypes.c_uint32, ctypes.c_void_p
for name, restype, argtypes in [
    ('hb_blob_create_from_file', c_vp, [ctypes.c_char_p]),
    ('hb_face_count', c_uint, [c_vp]),
    ('hb_face_create', c_vp, [c_vp, c_uint]),
    ('hb_face_get_glyph_count', c_uint, [c_vp]),
    ('hb_font_create', c_vp, [c_vp]),
    ('hb_font_get_nominal_glyph', ctypes.c_int, [c_vp, c_u32, ctypes.POINTER(c_u32)]),
    ('hb_face_collect_unicodes', None, [c_vp, c_vp]),
    ('hb_set_create', c_vp, []),
    ('hb_set_destroy', None, [c_vp]),
    ('hb_set_next', ctypes.c_int, [c_vp, ctypes.POINTER(c_u32)]),
    ('hb_ot_layout_table_get_script_tags', c_uint, [c_vp, c_u32, c_uint, ctypes.POINTER(c_uint), ctypes.POINTER(c_u32)]),
    ('hb_ot_layout_script_get_language_tags', c_uint, [c_vp, c_u32, c_uint, c_uint, ctypes.POINTER(c_uint), ctypes.POINTER(c_u32)]),
    ('hb_ot_layout_table_get_feature_tags', c_uint, [c_vp, c_u32, c_uint, ctypes.POINTER(c_uint), ctypes.POINTER(c_u32)]),
    ('hb_ot_layout_language_get_required_feature', ctypes.c_int, [c_vp, c_u32, c_uint, c_uint, ctypes.POINTER(c_uint), ctypes.POINTER(c_u32)]),
    ('hb_ot_layout_language_get_feature_indexes', c_uint, [c_vp, c_u32, c_uint, c_uint, c_uint, ctypes.POINTER(c_uint), ctypes.POINTER(c_uint)]),
    ('hb_ot_layout_feature_get_lookups', c_uint, [c_vp, c_u32, c_uint, c_uint, ctypes.POINTER(c_uint), ctypes.POINTER(c_uint)]),
    ('hb_ot_layout_lookup_collect_glyphs', None, [c_vp, c_u32, c_uint, c_vp, c_vp, c_vp, c_vp]),
    ('hb_ot_layout_lookup_get_glyph_alternates', c_uint, [c_vp, c_uint, c_u32, c_uint, ctypes.POINTER(c_uint), ctypes.POINTER(c_u32)]),
    ('hb_ot_tag_to_script', c_u32, [c_u32]),
    ('hb_script_from_string', c_u32, [ctypes.c_char_p, ctypes.c_int]),
    ('hb_language_from_string', c_vp, [ctypes.c_char_p, ctypes.c_int]),
    ('hb_buffer_create', c_vp, []),
    ('hb_buffer_destroy', None, [c_vp]),
    ('hb_buffer_add_utf32', None, [c_vp, ctypes.POINTER(c_u32), ctypes.c_int, c_uint, ctypes.c_int]),
    ('hb_buffer_set_direction', None, [c_vp, ctypes.c_int]),
    ('hb_buffer_set_flags', None, [c_vp, ctypes.c_int]),
    ('hb_buffer_set_script', None, [c_vp, c_u32]),
    ('hb_buffer_set_language', None, [c_vp, c_vp]),
    ('hb_buffer_set_cluster_level', None, [c_vp, ctypes.c_int]),
    ('hb_buffer_get_length', c_uint, [c_vp]),
    ('hb_buffer_get_glyph_infos', c_vp, [c_vp, ctypes.POINTER(c_uint)]),
    ('hb_feature_from_string', ctypes.c_int, [ctypes.c_char_p, ctypes.c_int, c_vp]),
    ('hb_shape', None, [c_vp, c_vp, c_vp, c_uint]),
]:
    function = getattr(hb, name)
    function.restype = restype
    function.argtypes = argtypes
GSUB = 0x47535542
DEFAULT_LANGUAGE = 0xFFFF
tag = lambda value: value.to_bytes(4, 'big').decode('latin-1')
number = lambda text: int.from_bytes(text.encode('latin-1'), 'big')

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

def members(set_):
    value = c_u32(0xFFFFFFFF)
    out = []
    while hb.hb_set_next(set_, ctypes.byref(value)):
        out.append(value.value)
    return out

class Feature(ctypes.Structure):
    _fields_ = [('tag', c_u32), ('value', c_u32), ('start', c_uint), ('end', c_uint)]

class Info(ctypes.Structure):
    _fields_ = [('codepoint', c_u32), ('mask', c_u32), ('cluster', c_u32), ('var1', c_u32), ('var2', c_u32)]

# The features HarfBuzz applies by default that substitute glyphs, turned off so that only the vertical feature under test runs.
OFF = ['-rvrn', '-ccmp', '-locl', '-rlig', '-calt', '-clig', '-liga', '-rclt', '-ljmo', '-vjmo', '-tjmo', '-frac', '-numr', '-dnom']

def features(names):
    array = (Feature * len(names))()
    for index, name in enumerate(names):
        if not hb.hb_feature_from_string(name.encode(), -1, ctypes.byref(array[index])):
            sys.exit('bad feature ' + name)
    return array

def shape(font, codepoints, script, language, names, direction):
    buffer = hb.hb_buffer_create()
    array = (c_u32 * len(codepoints))(*codepoints)
    hb.hb_buffer_add_utf32(buffer, array, len(codepoints), 0, len(codepoints))
    hb.hb_buffer_set_direction(buffer, direction)
    # HB_BUFFER_FLAG_PRESERVE_DEFAULT_IGNORABLES and HB_BUFFER_FLAG_DO_NOT_INSERT_DOTTED_CIRCLE, so that every character keeps a glyph of its own.
    hb.hb_buffer_set_flags(buffer, 0x4 | 0x10)
    hb.hb_buffer_set_script(buffer, script)
    hb.hb_buffer_set_language(buffer, language)
    hb.hb_buffer_set_cluster_level(buffer, 2)
    array = features(names)
    hb.hb_shape(font, buffer, array, len(names))
    count = c_uint()
    infos = ctypes.cast(hb.hb_buffer_get_glyph_infos(buffer, ctypes.byref(count)), ctypes.POINTER(Info))
    out = [(infos[index].cluster, infos[index].codepoint) for index in range(count.value)]
    hb.hb_buffer_destroy(buffer)
    return out

result = []
for file in sys.argv[1:]:
    blob = hb.hb_blob_create_from_file(file.encode())
    for face_index in range(hb.hb_face_count(blob)):
        face = hb.hb_face_create(blob, face_index)
        feature_tags = [tag(value) for value in listed(hb.hb_ot_layout_table_get_feature_tags, face, GSUB)]
        if 'vert' not in feature_tags and 'vrt2' not in feature_tags:
            continue
        font = hb.hb_font_create(face)
        lookups_of = {}
        def lookups(feature):
            if feature not in lookups_of:
                lookups_of[feature] = indexes(hb.hb_ot_layout_feature_get_lookups, face, GSUB, feature)
            return lookups_of[feature]
        alternates_of = {}
        def alternate(lookup, glyph):
            count = c_uint(1)
            out = (c_u32 * 1)()
            total = hb.hb_ot_layout_lookup_get_glyph_alternates(face, lookup, glyph, 0, ctypes.byref(count), out)
            return out[0] if total > 0 and count.value > 0 else None
        inputs_of = {}
        def inputs(lookup):
            if lookup not in inputs_of:
                set_ = hb.hb_set_create()
                hb.hb_ot_layout_lookup_collect_glyphs(face, GSUB, lookup, None, set_, None, None)
                inputs_of[lookup] = members(set_)
                hb.hb_set_destroy(set_)
            return inputs_of[lookup]
        unicodes = hb.hb_set_create()
        hb.hb_face_collect_unicodes(face, unicodes)
        nominal = {}
        for codepoint in members(unicodes):
            glyph = c_u32()
            if hb.hb_font_get_nominal_glyph(font, codepoint, ctypes.byref(glyph)):
                nominal[codepoint] = glyph.value
        selections = []
        for script_index, script_tag in enumerate(listed(hb.hb_ot_layout_table_get_script_tags, face, GSUB)):
            languages = listed(hb.hb_ot_layout_script_get_language_tags, face, GSUB, script_index)
            for language_index in [DEFAULT_LANGUAGE] + list(range(len(languages))):
                required = c_uint()
                required_tag = c_u32()
                chosen = indexes(hb.hb_ot_layout_language_get_feature_indexes, face, GSUB, script_index, language_index)
                if hb.hb_ot_layout_language_get_required_feature(face, GSUB, script_index, language_index, ctypes.byref(required), ctypes.byref(required_tag)):
                    chosen = [required.value] + chosen
                # The feature registry: vrt2 overrides vert where a language system has both.
                wanted = 'vrt2' if any(feature_tags[index] == 'vrt2' for index in chosen) else 'vert'
                applied = sorted({lookup for index in chosen if feature_tags[index] == wanted for lookup in lookups(index)})
                covered = sorted({glyph for lookup in applied for glyph in inputs(lookup)})
                glyphs = []
                for glyph in covered:
                    current = glyph
                    for lookup in applied:
                        found = alternate(lookup, current)
                        if found is not None:
                            current = found
                    if current != glyph:
                        glyphs.append([glyph, current])
                language_tag = None if language_index == DEFAULT_LANGUAGE else tag(languages[language_index])
                script = hb.hb_script_from_string(b'Zyyy', -1) if tag(script_tag) == 'DFLT' else hb.hb_ot_tag_to_script(script_tag)
                language = hb.hb_language_from_string(('x-hbot' + (language_tag or 'QQQQ').strip()).encode(), -1)
                coverage = set(covered)
                candidates = sorted(codepoint for codepoint, glyph in nominal.items() if glyph in coverage)
                names = OFF + (['-vert', '+vrt2'] if wanted == 'vrt2' else ['+vert'])
                # Top to bottom with vert off, HarfBuzz first maps a character with a Unicode vertical presentation form to that form's glyph, so a vrt2 selection is shaped left to right, where only the features named apply.
                direction = 4 if wanted == 'vrt2' else 6
                shaped = shape(font, candidates, script, language, names, direction)
                by_cluster = {}
                for cluster, glyph in shaped:
                    by_cluster.setdefault(cluster, []).append(glyph)
                pairs = []
                for index, codepoint in enumerate(candidates):
                    output = by_cluster.get(index)
                    if output is None or len(output) != 1:
                        output = [glyph for _, glyph in shape(font, [codepoint], script, language, names, direction)]
                    pairs.append([codepoint, nominal[codepoint], output])
                selections.append({'script': tag(script_tag), 'language': language_tag, 'feature': wanted, 'glyphs': glyphs, 'shaped': pairs})
        result.append({'file': file, 'face': face_index, 'glyphCount': hb.hb_face_get_glyph_count(face), 'selections': selections})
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

const optionsOf = (selection: HarfBuzzSelection): VerticalAlternateOptions =>
  selection.language === null ? { script: selection.script } : { script: selection.script, language: selection.language };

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

  // On the installed fonts every language system of a face picks the same lookups: Noto CJK's vrt2 is one format 2 lookup and IPAGothic's vert another. These comparisons therefore check the lookups as read, and the unit tests' synthetic fonts check selection, format 1 and chaining.
  it.each(faces.map(entry => [`${entry.file.split('/').at(-1) ?? ''} face ${String(entry.face)}`, entry] as const))(
    'agrees on every glyph in every script and language system of %s',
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
            disagreements.push(
              `${selection.script}/${String(selection.language)} glyph ${String(glyph)}: ${String(actual)}, HarfBuzz ${String(expected.get(glyph) ?? glyph)}`,
            );
          }
        }
        for (const [codePoint, nominal, shaped] of selection.shaped) {
          const glyph = font.glyphId(codePoint);
          const actual = [font.verticalAlternate(glyph, options)];
          if (glyph !== nominal || actual.join() !== shaped.join()) {
            disagreements.push(
              `${selection.script}/${String(selection.language)} U+${codePoint.toString(16)}: glyph ${String(glyph)} to ${actual.join()}, HarfBuzz ${String(nominal)} to ${shaped.join()}`,
            );
          }
        }
      }
      expect(disagreements.slice(0, 20)).toStrictEqual([]);
      expect(entry.selections.reduce((sum, selection) => sum + selection.glyphs.length, 0)).toBeGreaterThan(0);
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

  it('substitutes nothing without a script in a font with no DFLT script, where HarfBuzz falls back to latn', async () => {
    const without = faces.filter(entry => !entry.selections.some(selection => selection.script === 'DFLT'));
    expect(without.length).toBeGreaterThan(0);
    for (const entry of without) {
      const font = await fontOf(entry);
      const glyph = font.glyphId(0x30_01);
      expect([font.verticalAlternate(glyph), font.verticalAlternate(glyph, { script: 'kana' }) === glyph]).toStrictEqual([glyph, false]);
    }
  });
});
