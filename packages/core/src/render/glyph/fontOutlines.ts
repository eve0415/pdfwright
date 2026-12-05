import type { Matrix } from '../../content/matrix.ts';
import type { ResourceLimitReason } from '../../error/resourceLimitError.ts';
import type { FontGlyph, FontModel } from '../../font/fontModel.ts';
import type { FontSource, PdfStream } from '../../font/fontValues.ts';
import type { PdfDirectObject, PdfObject } from '../../object/pdfObject.ts';
import type { CffOutlines } from './cffOutlines.ts';
import type { GlyphOutlineCache } from './glyphOutlineCache.ts';
import type { GlyphPath, OutlineWork } from './glyphPath.ts';
import type { CmapLookup, SimpleTrueTypeInput } from './trueTypeGlyphs.ts';
import type { TrueTypeOutlines } from './trueTypeOutlines.ts';

import { unreadable } from '../../content/unreadable.ts';
import { currentMeter } from '../../document/operation.ts';
import { ParseError } from '../../error/parseError.ts';
import { ResourceLimitError } from '../../error/resourceLimitError.ts';
import { UnsupportedFeatureError } from '../../error/unsupportedFeatureError.ts';
import { CharstringRefusalError } from '../../font/cff/charstring.ts';
import { readDescriptor } from '../../font/fontDescriptor.ts';
import { decodedData, latin1, nameOf } from '../../font/fontValues.ts';
import { readCmapSubtable } from '../../font/trueType/cmapTable.ts';
import { readPostNames } from '../../font/trueType/postNames.ts';
import { findTable, sfntReader } from '../../font/trueType/sfnt.ts';
import { pdfName } from '../../object/pdfObject.ts';

import { readCffOutlines } from './cffOutlines.ts';
import { transformPath } from './glyphPath.ts';
import { simpleTrueTypeGlyph } from './trueTypeGlyphs.ts';
import { readTrueTypeOutlines } from './trueTypeOutlines.ts';

const FONT_FILE = pdfName('FontFile').bytes;
const FONT_FILE_2 = pdfName('FontFile2').bytes;
const FONT_FILE_3 = pdfName('FontFile3').bytes;
const SUBTYPE = pdfName('Subtype').bytes;
const ENCODING = pdfName('Encoding').bytes;
const BASE_ENCODING = pdfName('BaseEncoding').bytes;
const DIFFERENCES = pdfName('Differences').bytes;

const PREDEFINED_ENCODINGS = new Set(['MacRomanEncoding', 'WinAnsiEncoding', 'MacExpertEncoding']);

/** The processed bytes each point an outline read adds to OutlineWork `points` is charged: the two 8-byte coordinates it reads or copies, as a recorded path point is charged. */
export const OUTLINE_POINT_BYTES = 16;

/**
 * The processed bytes each component record an outline read adds to OutlineWork `components` is charged: 16, the most a record occupies in the glyf table (flags and glyph index 4, two word arguments 4, a 2 × 2 transform 8), so that a record is charged at least the bytes reading it parses.
 * A record a component read before adds again is charged the same, as if it were read again; the points the record places are charged as points.
 */
export const OUTLINE_COMPONENT_BYTES = 16;

/**
 * Why a glyph cannot be drawn from the font's program:
 * - `not-embedded`: the font descriptor holds no font program, as for the standard 14 fonts;
 * - `type1`: the program is a Type 1 program (FontFile), which is not read;
 * - `cff2`: the program has CFF2 outlines, which are not read;
 * - `unsupported-program`: the program is of another kind or uses a feature that is not read, such as a synthetic CFF font, the predefined Expert charsets or encoding, a FontFile3 Subtype other than Type1C, CIDFontType0C and OpenType, or a program read in place of a Type 0 font's that is not a CID-keyed CFF program;
 * - `damaged`: the program, the object or stream that holds it, or the glyph's charstring or glyf entry cannot be read;
 * - `cid-unknown`: the code's CID depends on a predefined CMap that was not supplied.
 */
export type CannotDrawReason = 'not-embedded' | 'type1' | 'cff2' | 'unsupported-program' | 'damaged' | 'cid-unknown';

/** Why a font's program as a whole cannot be drawn: a CannotDrawReason other than `cid-unknown`, which concerns one code, with `damaged` meaning that the program or the object or stream that holds it cannot be read. */
export type ProgramCannotDrawReason = Exclude<CannotDrawReason, 'cid-unknown'>;

/**
 * Whether a font's program as a whole can be drawn, as FontOutlines `program` gives it:
 * - `drawable`: the program was read, or the font is a Type 3 font, whose glyphs are content streams; single glyphs may still give `cannot-draw`, for a charstring or glyf entry that cannot be read, a CID that is unknown, a charset or built-in encoding that is not read or cannot be read, or a CIDToGIDMap that cannot be read;
 * - `cannot-draw`: no glyph can be drawn from it, for the reason given, with a detail.
 */
export type ProgramStatus = { readonly kind: 'drawable' } | { readonly kind: 'cannot-draw'; readonly reason: ProgramCannotDrawReason; readonly detail: string };

/**
 * A glyph's outline, or why it has none:
 * - `outline`: the path in glyph space, whose units are a thousandth of text space (ISO 32000-1:2008, 9.2.4), the glyph's index in the program, `programAdvance`, the advance width the font program itself gives the glyph in glyph space (undefined for a TrueType program without horizontal metrics), and `pdfWidth`;
 * - `type3`: the font is a Type 3 font, whose glyphs are content streams (9.6.5);
 * - `cannot-draw`: the reason, a detail, the offset in the program when the reason is damage there, and `pdfWidth`, so that a box of the right size can stand in for the glyph;
 * - `refused`: reading the outline of the glyph at index `glyph` in the program passed a limit that bounds one outline, the ResourceLimitError `error` with a `glyph-outline-*` reason, and `pdfWidth`.
 *
 * `pdfWidth` is the code's width from the font dictionary, FontGlyph `width` × 1000 in glyph space (`Widths`, or `W` and `DW` for a CIDFont: ISO 32000-1:2008, 9.2.4 and 9.7.4.3), undefined when the font gives no width for the code. It, not `programAdvance`, is the displacement text showing uses: the two differ wherever the PDF's widths do not match the program's metrics, as in a subset whose widths were rewritten.
 */
export type GlyphOutlineResult =
  | {
      readonly kind: 'outline';
      readonly glyph: number;
      readonly path: GlyphPath;
      readonly programAdvance: number | undefined;
      readonly pdfWidth: number | undefined;
    }
  | { readonly kind: 'type3' }
  | {
      readonly kind: 'cannot-draw';
      readonly reason: CannotDrawReason;
      readonly detail: string;
      readonly offset: number | undefined;
      readonly pdfWidth: number | undefined;
    }
  | { readonly kind: 'refused'; readonly glyph: number; readonly error: ResourceLimitError; readonly pdfWidth: number | undefined };

// The limits that bound one glyph outline, which give a `refused` result rather than a throw.
const OUTLINE_LIMITS: ReadonlySet<ResourceLimitReason> = new Set([
  'glyph-outline-points',
  'glyph-outline-contours',
  'glyph-outline-depth',
  'glyph-outline-components',
]);

// Why a glyph index cannot be found, as a cannot-draw result gives it.
interface Refusal {
  readonly reason: CannotDrawReason;
  readonly detail: string;
  readonly offset: number | undefined;
}

/** The outlines of one font's glyphs. */
export interface FontOutlines {
  /** The outline of a glyph of a string the font split (FontModel `glyphs`). */
  readonly outline: (glyph: FontGlyph) => GlyphOutlineResult;
  /** Whether the program as a whole can be drawn, reading it on the first call as `outline` does; throws only the ResourceLimitError reading the program can throw. */
  readonly program: () => ProgramStatus;
}

type Program =
  | { readonly kind: 'cff'; readonly cff: CffOutlines; readonly tables: ((tag: string) => Uint8Array | undefined) | undefined }
  | { readonly kind: 'truetype'; readonly outlines: TrueTypeOutlines; readonly tables: (tag: string) => Uint8Array | undefined }
  | { readonly kind: 'none'; readonly reason: ProgramCannotDrawReason; readonly detail: string; readonly offset: number | undefined };

const none = (reason: ProgramCannotDrawReason, detail: string, offset?: number): Program => ({ kind: 'none', reason, detail, offset });

// The reason a program that fails to read cannot be drawn: damage for a ParseError, CFF2 or another unread feature for an UnsupportedFeatureError.
const refusal = (error: unknown): Program | undefined => {
  if (error instanceof ParseError) {
    return none('damaged', error.message, error.offset);
  }
  if (error instanceof UnsupportedFeatureError) {
    return none(error.reason === 'font-cff2' ? 'cff2' : 'unsupported-program', error.message);
  }
  return undefined;
};

// A TrueType or OpenType program (the OpenType specification's font file chapter): CFF outlines when it has a `CFF ` table, checked against maxp's glyph count, else glyf outlines; a `CFF2` table alone is CFF2.
const sfntProgram = (data: Uint8Array): Program => {
  const tables = (tag: string): Uint8Array | undefined => findTable(data, tag);
  const cff = tables('CFF ');
  if (cff !== undefined) {
    const maxp = tables('maxp');
    return { kind: 'cff', cff: readCffOutlines(cff, maxp === undefined ? undefined : sfntReader(maxp).u16(4)), tables };
  }
  if (tables('glyf') !== undefined) {
    return { kind: 'truetype', outlines: readTrueTypeOutlines(tables), tables };
  }
  if (tables('CFF2') !== undefined) {
    return none('cff2', 'the OpenType program has CFF2 outlines');
  }
  return none('damaged', 'the program has neither CFF nor glyf outlines');
};

// A program read through `read`, with a ParseError or UnsupportedFeatureError it throws turned into the reason the program cannot be drawn.
const tolerant = (read: () => Program): Program => {
  try {
    return read();
  } catch (error) {
    const reason = refusal(error);
    if (reason === undefined) {
      throw error;
    }
    return reason;
  }
};

// The sfntVersion values of a TrueType or OpenType program (the OpenType specification's font file chapter): 0x00010000, 'true' and 'OTTO'.
const SFNT_VERSIONS = new Set([0x00_01_00_00, 0x74_72_75_65, 0x4f_54_54_4f]);

// A program given in place of the descriptor's, read as if the descriptor embedded it: an sfnt as a FontFile2 or FontFile3 OpenType program is read, anything else as bare CFF, FontFile3 Type1C.
// For a Type 0 font only a CID-keyed CFF program is used, bare or as the `CFF ` table of an sfnt, since it maps CIDs to glyphs through its own charset; a CIDFontType2's CIDToGIDMap names glyphs of the program it was made for, which no other TrueType program shares (ISO 32000-1:2008, 9.7.4.2).
const replacementProgram = (data: Uint8Array, type0: boolean): Program =>
  tolerant(() => {
    const sfnt = SFNT_VERSIONS.has(sfntReader(data).u32(0));
    if (type0 && sfnt && findTable(data, 'CFF ') === undefined) {
      return findTable(data, 'CFF2') === undefined
        ? none('unsupported-program', 'a program without CFF outlines cannot replace the program of a Type 0 font')
        : none('cff2', 'the OpenType program has CFF2 outlines');
    }
    const read: Program = sfnt ? sfntProgram(data) : { kind: 'cff', cff: readCffOutlines(data), tables: undefined };
    if (type0 && read.kind === 'cff' && read.cff.layout.keying !== 'cid') {
      return none('unsupported-program', 'a name-keyed CFF program cannot replace the program of a Type 0 font');
    }
    return read;
  });

// ISO 32000-1:2008, Table 122 and Table 126: FontFile holds a Type 1 program, FontFile2 a TrueType program, and FontFile3 a program its Subtype names, Type1C and CIDFontType0C bare CFF and OpenType (PDF 1.6) an OpenType font.
// The first of FontFile3 and FontFile2 that is a stream is read, FontFile only when neither is; an entry looked at whose object cannot be read, or a FontFile3 Subtype that cannot be read, makes the program one that cannot be read, `damaged`.
const readProgram = (source: FontSource, descriptor: ReturnType<typeof readDescriptor>): Program => {
  const damage: Array<string> = [];
  const read = (value: PdfDirectObject | undefined): PdfObject | undefined => {
    try {
      return source.objects.deref(value);
    } catch (error) {
      if (!unreadable(error)) {
        throw error;
      }
      damage.push(error.message);
      return undefined;
    }
  };
  const stream = (key: Uint8Array): PdfStream | undefined => {
    const value = read(descriptor.dictionary?.get(key));
    return value?.kind === 'stream' ? value : undefined;
  };
  const fontFile3 = stream(FONT_FILE_3);
  const chosen = fontFile3 ?? stream(FONT_FILE_2);
  const type1 = chosen === undefined && stream(FONT_FILE) !== undefined;
  const subtype = fontFile3 === undefined ? 'FontFile2' : nameOf(read(fontFile3.dictionary.get(SUBTYPE)));
  const [first] = damage;
  if (first !== undefined) {
    return none('damaged', `the font program cannot be read: ${first}`);
  }
  if (chosen === undefined) {
    return type1 ? none('type1', 'the font embeds a Type 1 program, which is not read') : none('not-embedded', 'the font embeds no program');
  }
  if (subtype !== 'FontFile2' && subtype !== 'Type1C' && subtype !== 'CIDFontType0C' && subtype !== 'OpenType') {
    return none('unsupported-program', `the FontFile3 Subtype ${subtype ?? '(none)'} is not read`);
  }
  const data = decodedData(source, chosen);
  if (typeof data === 'string') {
    return none('damaged', `the font program stream cannot be decoded: ${data}`);
  }
  return tolerant(() =>
    subtype === 'Type1C' || subtype === 'CIDFontType0C' ? { kind: 'cff', cff: readCffOutlines(data), tables: undefined } : sfntProgram(data),
  );
};

/** How a simple font's encoding gives a CFF glyph: by the glyph name the font's Encoding gives every code, by the program's built-in encoding for every code, or by the name for the codes Differences lists and by the built-in encoding for the rest. */
type CffCodes = { readonly kind: 'names' } | { readonly kind: 'built-in'; readonly differences: ReadonlySet<number> };

// ISO 32000-1:2008, 9.6.6.1 and Table 114: an embedded program's built-in encoding applies when the font has no Encoding, an Encoding name that is not predefined, or an encoding dictionary without a predefined BaseEncoding, the last with the codes its Differences array lists taking their names from it.
const cffCodes = (source: FontSource, font: FontModel): CffCodes => {
  const encoding = source.objects.deref(font.dictionary.get(ENCODING));
  if (encoding?.kind === 'name') {
    return PREDEFINED_ENCODINGS.has(latin1(encoding.bytes)) ? { kind: 'names' } : { kind: 'built-in', differences: new Set() };
  }
  if (encoding?.kind !== 'dictionary') {
    return { kind: 'built-in', differences: new Set() };
  }
  const base = nameOf(source.objects.deref(encoding.entries.get(BASE_ENCODING)));
  if (base !== undefined && PREDEFINED_ENCODINGS.has(base)) {
    return { kind: 'names' };
  }
  const differences = new Set<number>();
  const array = source.objects.deref(encoding.entries.get(DIFFERENCES));
  let code: number | undefined;
  for (const item of array?.kind === 'array' ? array.items : []) {
    const value = source.objects.deref(item);
    if (value?.kind === 'integer') {
      code = value.value;
    } else if (value?.kind === 'name' && code !== undefined) {
      differences.add(code++);
    }
  }
  return { kind: 'built-in', differences };
};

const trueTypeEncoding = (source: FontSource, font: FontModel): SimpleTrueTypeInput['encoding'] => {
  const encoding = source.objects.deref(font.dictionary.get(ENCODING));
  if (encoding?.kind === 'dictionary') {
    return 'dictionary';
  }
  if (encoding?.kind !== 'name') {
    return 'none';
  }
  const name = latin1(encoding.bytes);
  return name === 'MacRomanEncoding' ? 'mac-roman' : name === 'WinAnsiEncoding' ? 'win-ansi' : 'other-name';
};

// A refusal for a program feature that is not read.
const unsupported = (detail: string): Refusal => ({ reason: 'unsupported-program', detail, offset: undefined });

// The code's width from the font dictionary in glyph space.
const pdfWidthOf = (glyph: FontGlyph): number | undefined => (glyph.width === undefined ? undefined : glyph.width * 1000);

// A cannot-draw result, with the code's width from the font dictionary.
const cannotDraw = (glyph: FontGlyph, reason: CannotDrawReason, detail: string, offset?: number): GlyphOutlineResult => ({
  kind: 'cannot-draw',
  reason,
  detail,
  offset,
  pdfWidth: pdfWidthOf(glyph),
});

// The matrix from a program's units to glyph space, a thousand units to the text space unit.
const toGlyphSpace = ([a, b, c, d, e, f]: Matrix): Matrix => [a * 1000, b * 1000, c * 1000, d * 1000, e * 1000, f * 1000];

/**
 * The outlines of a font's glyphs, from the program its font descriptor embeds (the descendant CIDFont's for a Type 0 font): CFF (FontFile3 Type1C or CIDFontType0C, or an OpenType program with a `CFF ` table) or TrueType (FontFile2, or an OpenType program with glyf outlines).
 * The glyph index is selected as ISO 32000-1:2008 says for each kind of font:
 * - a Type 0 font with a CIDFontType2 descendant uses the glyph index its CIDToGIDMap gives the CID (9.7.4.2, FontGlyph `gid`); with a CIDFontType0 descendant, a CID-keyed CFF program maps the CID to a glyph through its charset (Adobe Technical Note #5176, 13), and a name-keyed program, or a TrueType one, takes the CID as the glyph index;
 * - a simple font with a CFF program maps the code to a glyph name through the font's Encoding and Differences, the name to a glyph through the charset, and the code to a glyph through the program's built-in encoding where the Encoding defers to it (9.6.6.1, Table 114);
 * - a simple font with a TrueType program selects as simpleTrueTypeGlyph describes (9.6.6.4).
 * A CID or name no glyph has selects glyph 0, .notdef, as does an index past the program's glyphs.
 * `replacement`, when given, is read in place of the program the descriptor embeds, as if the descriptor embedded it. For a simple font, an sfnt is read as a FontFile2 or FontFile3 OpenType program is, by its `CFF ` or glyf outlines, and anything else as a bare CFF program, FontFile3 Type1C, each through the selection above. For a Type 0 font only a CID-keyed CFF program is used, bare or in an sfnt, its charset mapping each CID to a glyph whatever the descendant's Subtype; any other program gives `unsupported-program`, or `cff2` for CFF2 outlines, for every glyph, since a CIDFontType2's CIDToGIDMap names glyphs of the program it was made for. A Type 3 font ignores it.
 * Results are kept in `cache` under the font's key whichever program gave them; a program that cannot be drawn as a whole keeps nothing there, so a replacement read after it can share the cache.
 * The program is decoded and parsed on the first call, through `decodedData`, and kept for the life of the returned value; each glyph's result is kept in `cache` under the font's key. Each outline read rather than taken from the cache adds its cost to `work`, as OutlineWork describes, and what it adds is charged to the running operation's processed-bytes meter at OUTLINE_POINT_BYTES per point and OUTLINE_COMPONENT_BYTES per component record, also when the read throws or is refused; a result taken from the cache charges nothing.
 * A program that cannot be read, including a damaged built-in Encoding, and a glyph whose charstring or glyf entry cannot be read, give `cannot-draw`. An outline past the limits of GlyphPathBuilder and readTrueTypeOutlines gives `refused`, and the glyph index is kept with the limit it passed, which gives `refused` for it again without reading it or charging anything, whatever code selects it, with the error of the first glyph the program refused for that limit; these are kept apart from `cache`, whose evictions would read the glyph again, and number at most the glyphs of the program.
 * Only ResourceLimitError is thrown, for a decoded stream past maxDecodedBytes and for the processed-bytes meter.
 */
export const fontOutlines = (
  source: FontSource,
  font: FontModel,
  cache: GlyphOutlineCache,
  work: OutlineWork = { points: 0, components: 0 },
  replacement?: Uint8Array,
): FontOutlines => {
  if (font.subtype === 'Type3') {
    return { outline: () => ({ kind: 'type3' }), program: () => ({ kind: 'drawable' }) };
  }
  const descriptor = readDescriptor(source, font.descendant?.dictionary ?? font.dictionary);
  let program: Program | undefined;
  let codes: CffCodes | undefined;
  let selection: Omit<SimpleTrueTypeInput, 'code' | 'name'> | undefined;
  // The refused glyph indices, and the error of the first glyph refused for each limit, which a glyph refused again returns, so that what is kept does not grow with the errors' messages and stacks.
  const refused = new Map<number, string>();
  const firstRefusals = new Map<string, ResourceLimitError>();
  const programOf = (): Program => {
    program ??= replacement === undefined ? readProgram(source, descriptor) : replacementProgram(replacement, font.subtype === 'Type0');
    return program;
  };

  // The glyph index in a CFF program, or why it has none.
  const cffGlyph = (cff: CffOutlines, glyph: FontGlyph): number | Refusal => {
    if (font.subtype === 'Type0') {
      const cid = glyph.cid ?? 0;
      if (cff.layout.keying === 'name') {
        return cid;
      }
      return cff.charset.kind === 'charset' ? (cff.charset.glyphOf(cid) ?? 0) : unsupported(cff.charset.detail);
    }
    codes ??= cffCodes(source, font);
    if (codes.kind === 'built-in' && !codes.differences.has(glyph.code)) {
      const encoding = cff.encoding();
      if (encoding === undefined) {
        return glyph.code;
      }
      if (encoding instanceof ParseError) {
        return { reason: 'damaged', detail: encoding.message, offset: encoding.offset };
      }
      return encoding.kind === 'encoding' ? (encoding.glyphs[glyph.code] ?? 0) : unsupported(encoding.detail);
    }
    if (cff.charset.kind !== 'charset') {
      return unsupported(cff.charset.detail);
    }
    const name = glyph.glyphName;
    return name === undefined ? 0 : (cff.charset.glyphNamed(name) ?? 0);
  };

  // The glyph index in a TrueType program, or why it has none.
  const trueTypeGlyph = (tables: (tag: string) => Uint8Array | undefined, outlines: TrueTypeOutlines, glyph: FontGlyph): number | Refusal => {
    if (font.subtype === 'Type0') {
      const index = font.descendant?.subtype === 'CIDFontType2' ? glyph.gid : glyph.cid;
      return index ?? { reason: 'damaged', detail: 'the CIDToGIDMap cannot be read', offset: undefined };
    }
    if (selection === undefined) {
      const cmap = ((): Uint8Array | undefined => {
        try {
          return tables('cmap');
        } catch (error) {
          if (error instanceof ParseError) {
            return undefined;
          }
          throw error;
        }
      })();
      // A damaged subtable maps nothing, so that selection goes on with the others.
      const subtable = (platform: number, encoding: number): CmapLookup => {
        try {
          return cmap === undefined ? undefined : readCmapSubtable(cmap, platform, encoding);
        } catch (error) {
          if (error instanceof ParseError) {
            return undefined;
          }
          throw error;
        }
      };
      let names: ReadonlyMap<string, number> | undefined;
      selection = {
        windowsUnicode: subtable(3, 1),
        macRoman: subtable(1, 0),
        windowsSymbol: subtable(3, 0),
        postNames: () => {
          if (names === undefined) {
            try {
              const post = tables('post');
              names = post === undefined ? new Map() : readPostNames(post, outlines.glyphCount);
            } catch (error) {
              if (!(error instanceof ParseError)) {
                throw error;
              }
              names = new Map();
            }
          }
          return names;
        },
        symbolic: descriptor.symbolic,
        nonsymbolic: descriptor.nonsymbolic,
        encoding: trueTypeEncoding(source, font),
      };
    }
    return simpleTrueTypeGlyph({ ...selection, code: glyph.code, name: glyph.glyphName });
  };

  // The result for a glyph index, from the cache or drawn and kept there, with the width of the code asked for; `draw` gives the path, the program's advance and the matrix from its units to glyph space.
  const read = (
    glyph: FontGlyph,
    index: number,
    draw: () => { readonly path: GlyphPath; readonly advance: number | undefined; readonly matrix: Matrix },
  ): GlyphOutlineResult => {
    const known = refused.get(index);
    const knownError = known === undefined ? undefined : firstRefusals.get(known);
    if (knownError !== undefined) {
      return { kind: 'refused', glyph: index, error: knownError, pdfWidth: pdfWidthOf(glyph) };
    }
    const cached = cache.get(font.key, index);
    if (cached !== undefined) {
      return cached.kind === 'type3' ? cached : { ...cached, pdfWidth: pdfWidthOf(glyph) };
    }
    let result: GlyphOutlineResult;
    const points = work.points;
    const components = work.components;
    try {
      const { path, advance, matrix } = draw();
      result = {
        kind: 'outline',
        glyph: index,
        path: transformPath(path, matrix),
        programAdvance: advance === undefined ? undefined : advance * matrix[0],
        pdfWidth: pdfWidthOf(glyph),
      };
    } catch (error) {
      if (error instanceof CharstringRefusalError) {
        result = cannotDraw(glyph, 'damaged', error.message, error.offset);
      } else if (error instanceof ParseError) {
        result = cannotDraw(glyph, 'damaged', error.message, error.offset);
      } else if (error instanceof ResourceLimitError && OUTLINE_LIMITS.has(error.reason)) {
        refused.set(index, error.reason);
        if (!firstRefusals.has(error.reason)) {
          firstRefusals.set(error.reason, error);
        }
        result = { kind: 'refused', glyph: index, error, pdfWidth: pdfWidthOf(glyph) };
      } else {
        throw error;
      }
    } finally {
      // A read that ends in ResourceLimitError can add far more than a returned outline holds, so the work is charged whichever way the read ends.
      currentMeter().charge((work.points - points) * OUTLINE_POINT_BYTES + (work.components - components) * OUTLINE_COMPONENT_BYTES);
    }
    if (result.kind !== 'refused') {
      cache.set(font.key, index, result);
    }
    return result;
  };

  return {
    program: () => {
      const chosen = programOf();
      return chosen.kind === 'none' ? { kind: 'cannot-draw', reason: chosen.reason, detail: chosen.detail } : { kind: 'drawable' };
    },
    outline: glyph => {
      if (font.subtype === 'Type0' && glyph.cid === undefined) {
        return cannotDraw(glyph, 'cid-unknown', `the CID depends on the CMap ${glyph.cmapUnavailable ?? ''}, which was not supplied`);
      }
      const chosen = programOf();
      if (chosen.kind === 'none') {
        return cannotDraw(glyph, chosen.reason, chosen.detail, chosen.offset);
      }
      if (chosen.kind === 'cff') {
        const { cff } = chosen;
        const found = cffGlyph(cff, glyph);
        if (typeof found !== 'number') {
          return cannotDraw(glyph, found.reason, found.detail, found.offset);
        }
        const index = found >= 0 && found < cff.glyphCount ? found : 0;
        return read(glyph, index, () => {
          const drawn = cff.outline(index, work);
          return { ...drawn, matrix: toGlyphSpace(drawn.matrix) };
        });
      }
      const { outlines, tables } = chosen;
      const found = trueTypeGlyph(tables, outlines, glyph);
      if (typeof found !== 'number') {
        return cannotDraw(glyph, found.reason, found.detail, found.offset);
      }
      const index = found >= 0 && found < outlines.glyphCount ? found : 0;
      const scale = 1000 / outlines.unitsPerEm;
      return read(glyph, index, () => ({ ...outlines.outline(index, work), matrix: [scale, 0, 0, scale, 0, 0] }));
    },
  };
};
