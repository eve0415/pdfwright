import type { Matrix } from '../../content/matrix.ts';
import type { ResourceLimitReason } from '../../error/resourceLimitError.ts';
import type { CidFontSubtype, FontGlyph, FontModel, FontSubtype, VerticalExtent } from '../../font/fontModel.ts';
import type { FontSource, PdfStream } from '../../font/fontValues.ts';
import type { PdfDirectObject, PdfObject, PdfReference } from '../../object/pdfObject.ts';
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
import { readDecodeInputs } from '../../filter/decodeStream.ts';
import { CharstringRefusalError } from '../../font/cff/charstring.ts';
import { readDescriptorEntry } from '../../font/fontDescriptor.ts';
import { decodedData, latin1, nameOf } from '../../font/fontValues.ts';
import { readPostNames } from '../../font/trueType/postNames.ts';
import { findTable, sfntReader } from '../../font/trueType/sfnt.ts';
import { PdfDictionaryEntries } from '../../object/pdfDictionaryEntries.ts';
import { pdfName } from '../../object/pdfObject.ts';

import { readCffOutlines } from './cffOutlines.ts';
import { readCmapSubtable } from './cmapSubtable.ts';
import { FontPrograms } from './fontPrograms.ts';
import { transformPath } from './glyphPath.ts';
import { simpleTrueTypeGlyph } from './trueTypeGlyphs.ts';
import { readTrueTypeOutlines } from './trueTypeOutlines.ts';

const FONT_FILE = pdfName('FontFile').bytes;
const FONT_FILE_2 = pdfName('FontFile2').bytes;
const FONT_FILE_3 = pdfName('FontFile3').bytes;
const SUBTYPE = pdfName('Subtype').bytes;
const ENCODING = pdfName('Encoding').bytes;
const FONT_DESCRIPTOR = pdfName('FontDescriptor').bytes;
const BASE_ENCODING = pdfName('BaseEncoding').bytes;
const DIFFERENCES = pdfName('Differences').bytes;
const LENGTH_1 = pdfName('Length1').bytes;
const DL = pdfName('DL').bytes;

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
 * - `cannot-draw`: no glyph can be drawn from it, for the reason given, with a detail;
 * - `not-kept`: the program, or what its glyphs need parsed from it, does not fit the bytes the FontPrograms store holds, with a detail saying how much it counts; its glyphs give `not-kept`.
 */
export type ProgramStatus =
  | { readonly kind: 'drawable' }
  | { readonly kind: 'cannot-draw'; readonly reason: ProgramCannotDrawReason; readonly detail: string }
  | { readonly kind: 'not-kept'; readonly detail: string };

/**
 * A glyph's outline, or why it has none:
 * - `outline`: the path in glyph space, whose units are a thousandth of text space (ISO 32000-1:2008, 9.2.4), the glyph's index in the program, `programAdvance`, the advance width the font program itself gives the glyph in glyph space (undefined for a TrueType program without horizontal metrics), and `pdfWidth`;
 * - `type3`: the font is a Type 3 font, whose glyphs are content streams (9.6.5);
 * - `cannot-draw`: the reason, a detail, the offset in the program when the reason is damage there, and `pdfWidth`, so that a box of the right size can stand in for the glyph;
 * - `refused`: reading the outline of the glyph at index `glyph` in the program passed a limit that bounds one outline, the ResourceLimitError `error` with a `glyph-outline-*` reason, and `pdfWidth`;
 * - `not-kept`: the program, or the cmap subtables or post names selecting the glyph need, does not fit the FontPrograms store, with a detail and `pdfWidth`.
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
  | { readonly kind: 'refused'; readonly glyph: number; readonly error: ResourceLimitError; readonly pdfWidth: number | undefined }
  | { readonly kind: 'not-kept'; readonly detail: string; readonly pdfWidth: number | undefined };

// The limits that bound one glyph outline, which give a `refused` result rather than a throw.
const OUTLINE_LIMITS: ReadonlyArray<ResourceLimitReason> = [
  'glyph-outline-points',
  'glyph-outline-contours',
  'glyph-outline-depth',
  'glyph-outline-components',
];

// Why a glyph index cannot be found, as a cannot-draw or not-kept result gives it.
interface Refusal {
  readonly reason: CannotDrawReason | 'not-kept';
  readonly detail: string;
  readonly offset: number | undefined;
}

/** The outlines of one font's glyphs. */
export interface FontOutlines {
  /** The outline of a glyph of a string the font split (FontModel `glyphs`). */
  readonly outline: (glyph: FontGlyph) => GlyphOutlineResult;
  /** Whether the program as a whole can be drawn, reading it on the first call as `outline` does; throws only the ResourceLimitError reading the program can throw. */
  readonly program: () => ProgramStatus;
  /** The key the FontPrograms store keeps the program `outline` reads under, reading nothing: the program stream's reference under the document's object revision it was located at, or the Uint8Array fontProvider gave; undefined before the program is located, and for a Type 3 font or a program kept by this font alone because it cannot be drawn or kept. */
  readonly source: () => string | Uint8Array | undefined;
}

type Program =
  | { readonly kind: 'cff'; readonly cff: CffOutlines; readonly tables: ((tag: string) => Uint8Array | undefined) | undefined }
  | { readonly kind: 'truetype'; readonly outlines: TrueTypeOutlines; readonly tables: (tag: string) => Uint8Array | undefined }
  | { readonly kind: 'none'; readonly reason: ProgramCannotDrawReason; readonly detail: string; readonly offset: number | undefined }
  | { readonly kind: 'not-kept'; readonly detail: string };

const none = (reason: ProgramCannotDrawReason, detail: string, offset?: number): Program => ({ kind: 'none', reason, detail, offset });

const notKept = (detail: string): Program => ({ kind: 'not-kept', detail });

// The bytes a FontPrograms store counts each program for beyond what follows: the entry, the program's objects and closures, and the built-in encoding a CFF program reads on demand.
const PROGRAM_BYTES = 1024;
// The bytes counted for each glyph of a CFF program's charset: its identifier in a Uint16Array, 2, and its slot in the map from identifiers back to glyphs, at most 56 under V8 when the map has grown to twice its entries.
const CHARSET_GLYPH_BYTES = 58;
// The bytes counted for each Font DICT of a CFF program, with its operators and its Private DICT's place.
const FONT_DICT_BYTES = 1024;
// The bytes counted for each glyph name a map keeps beyond its characters: the map's slot, 56, and the string's header, 24.
const NAME_BYTES = 80;
// The bytes counted for each range a cmap subtable lookup keeps, a format 4 segment or a format 12 group: the object and its slot in the array, at most 71 under V8.
const RANGE_BYTES = 72;
// The bytes counted for each ResourceLimitError kept as the first glyph refused for its limit, with its message and stack.
const REFUSAL_ERROR_BYTES = 4096;
/**
 * The bytes a FontPrograms store counts for each unit a TrueType program's component glyphs kept for reuse count against MAX_REUSED_POINTS (REUSED_ENTRY_UNITS for each component and one for each of its points): 56.
 * Measured under V8 in Node 26 as heap and ArrayBuffer bytes after a forced collection, with the reuse map of eight programs filled to about 65,536 units each by one shape of component at a time: 19 to 30 bytes a unit for components of no points, 16 or more points, or one large contour, 41 to 49 for simple components of one to eight points, and 52 for composite components of one point, the most.
 * A program's reuse map can so count 65,536 × 56 = 3,670,016 bytes beside its data.
 */
const REUSED_UNIT_BYTES = 56;

/**
 * What a FontPrograms store keeps for one program, shared by every font that reads it: the program, with the component glyphs a TrueType program keeps for reuse, the (3, 1), (1, 0) and (3, 0) cmap subtable lookups and the post names that simple TrueType fonts select glyphs through, parsed on demand, or the detail of why they are not kept, and the glyphs the program refused for a glyph-outline limit, a code for each glyph, with the error of the first glyph refused for each limit.
 * `key` is the key the store keeps it under, undefined for a program kept by one font alone because it cannot be drawn or kept.
 */
export interface KeptProgram {
  readonly key: string | Uint8Array | undefined;
  readonly program: Program;
  lookups: CmapLookups | string | undefined;
  names: ReadonlyMap<string, number> | string | undefined;
  refused: Uint8Array | undefined;
  readonly firstRefusals: Map<ResourceLimitReason, ResourceLimitError>;
}

interface CmapLookups {
  readonly windowsUnicode: CmapLookup;
  readonly macRoman: CmapLookup;
  readonly windowsSymbol: CmapLookup;
}

const keptProgram = (key: string | Uint8Array | undefined, program: Program): KeptProgram => ({
  key,
  program,
  lookups: undefined,
  names: undefined,
  refused: undefined,
  firstRefusals: new Map(),
});

/**
 * The bytes a program is counted for when kept: PROGRAM_BYTES, `dataBytes` for its data, and for a CFF program CHARSET_GLYPH_BYTES per glyph, FONT_DICT_BYTES per Font DICT and, for a name-keyed one, whose glyph names are mapped on demand, NAME_BYTES per glyph and the bytes of its String INDEX, which hold every name's characters.
 * A program that cannot be drawn or kept is counted PROGRAM_BYTES and 2 bytes per character of its detail. What is parsed or kept later, cmap subtable lookups, post names, refused glyphs and a TrueType program's component glyphs kept for reuse, is counted as it is parsed or kept.
 */
const programBytes = (program: Program, dataBytes: number): number => {
  if (program.kind === 'none' || program.kind === 'not-kept') {
    return PROGRAM_BYTES + 2 * program.detail.length;
  }
  if (program.kind === 'truetype') {
    return PROGRAM_BYTES + dataBytes;
  }
  const { cff } = program;
  const names = cff.layout.keying === 'name' ? cff.glyphCount * NAME_BYTES + Math.max(0, cff.layout.strings.end - cff.layout.strings.start) : 0;
  return PROGRAM_BYTES + dataBytes + cff.glyphCount * CHARSET_GLYPH_BYTES + cff.layout.fontDicts.length * FONT_DICT_BYTES + names;
};

// The detail of a program or parsed part counted `bytes` that does not fit the store beside the programs pinned there.
const doesNotFit = (what: string, bytes: number, store: FontPrograms<KeptProgram>): string =>
  store.pinnedSize === 0
    ? `${what} counts ${String(bytes)} bytes, which does not fit the ${String(store.maxBytes)} bytes held for font programs`
    : `${what} counts ${String(bytes)} bytes, which does not fit the ${String(store.maxBytes)} bytes held for font programs beside the ${String(store.pinnedSize)} bytes of the programs fontProvider gave`;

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
const replacementProgram = (data: Uint8Array): Program =>
  tolerant(() => (SFNT_VERSIONS.has(sfntReader(data).u32(0)) ? sfntProgram(data) : { kind: 'cff', cff: readCffOutlines(data), tables: undefined }));

// For a Type 0 font only a CID-keyed CFF program is used, bare or as the `CFF ` table of an sfnt, since it maps CIDs to glyphs through its own charset; a CIDFontType2's CIDToGIDMap names glyphs of the program it was made for, which no other TrueType program shares (ISO 32000-1:2008, 9.7.4.2).
// The sfnt without CFF outlines is refused before the program is read; undefined when the program is to be read.
const type0Refusal = (data: Uint8Array): Program | undefined => {
  try {
    if (!SFNT_VERSIONS.has(sfntReader(data).u32(0)) || findTable(data, 'CFF ') !== undefined) {
      return undefined;
    }
    return findTable(data, 'CFF2') === undefined
      ? none('unsupported-program', 'a program without CFF outlines cannot replace the program of a Type 0 font')
      : none('cff2', 'the OpenType program has CFF2 outlines');
  } catch (error) {
    const reason = refusal(error);
    if (reason === undefined) {
      throw error;
    }
    return reason;
  }
};

// What locating a font's program and selecting a TrueType glyph read from its font descriptor (ISO 32000-1:2008, Table 122 and Table 123): the symbolic and nonsymbolic Flags, and the FontFile, FontFile2 and FontFile3 entries, each only when it is a reference, since a stream is always an indirect object (7.3.8.1) and so a direct entry is never one.
// A font's outlines keep these rather than the descriptor dictionary, which can be of any size and which the document's cache of parsed objects may drop.
interface DescriptorEntries {
  readonly symbolic: boolean;
  readonly nonsymbolic: boolean;
  readonly fontFile: PdfReference | undefined;
  readonly fontFile2: PdfReference | undefined;
  readonly fontFile3: PdfReference | undefined;
}

const referenceOf = (value: PdfDirectObject | undefined): PdfReference | undefined => (value?.kind === 'reference' ? value : undefined);

/** The key a font's outlines are kept under (GlyphOutlineCache): the font's key for the first identity its font cache gave the key, and the key followed by `@` and the identity generation for a later one (FontModel `generation`), so that an outline read for one identity is never served for another. */
export const instanceKey = ({ key, generation }: Pick<FontModel, 'key' | 'generation'>): string => (generation === 0 ? key : `${key}@${String(generation)}`);

/**
 * What fontOutlines reads of a font: its key and the key its outlines are cached under (`instanceKey`), its subtype and its descendant CIDFont's, and its FontDescriptor entry (the descendant's for a Type 0 font) and Encoding entry, neither followed.
 * `outlineFont` builds one from a model, so that the outlines keep none of the model; a model is not one, since its `descendant` and `encoding` differ.
 * A reference is kept as written. A dictionary written directly is kept as a dictionary of the entries fontOutlines reads of it, so that a font's outlines, which the renderer keeps after the content interpreter's font cache drops the model, keep no more of a direct descriptor or encoding dictionary than those entries: of a descriptor, Flags, MissingWidth, FontFile, FontFile2 and FontFile3; of an encoding dictionary, BaseEncoding and Differences (`differencesRead`). An entry whose value is an array or dictionary is left out, as is any other direct FontDescriptor or Encoding value, since each reader takes those as it takes an absent entry.
 */
export interface OutlineFont {
  readonly key: string;
  readonly instance: string;
  readonly subtype: FontSubtype;
  readonly descendant: CidFontSubtype | undefined;
  readonly descriptor: PdfDirectObject | undefined;
  readonly encoding: PdfDirectObject | undefined;
}

const DESCRIPTOR_ENTRIES = [pdfName('Flags').bytes, pdfName('MissingWidth').bytes, FONT_FILE, FONT_FILE_2, FONT_FILE_3];

// A name standing for each name a Differences array lists, whose bytes cffCodes does not read.
const LISTED_NAME = pdfName('g');

// An integer object for a code, which may lie outside the range pdfInteger writes, as the file's integer it was counted from may.
const codeValue = (value: number): PdfDirectObject => ({ kind: 'integer', value });

// What cffCodes reads of a Differences array written directly: an integer sets the code, a name gives the code its glyph name and moves to the next code, and every other direct item is skipped, while a reference is followed when cffCodes reads it. The result keeps each reference, and gives each code from 0 to 255 that a run of direct items names and no earlier item gave as a name, after an integer only where the code does not follow the one before, and before each reference the code the original leaves for it, so that cffCodes finds the same codes in it; a direct name with no code known, after a reference, is kept as a name, since its code depends on what the reference holds.
// References to one object are kept as one reference object, the first written, so that an array repeating a reference keeps a slot for each item and one object for each object it names.
const differencesRead = (items: ReadonlyArray<PdfDirectObject>): Array<PdfDirectObject> => {
  const read: Array<PdfDirectObject> = [];
  const references = new Map<string, PdfReference>();
  // The code reading `items` holds here, and the code reading `read` holds, each undefined where none is known.
  let code: number | undefined;
  let kept: number | undefined;
  // Whether the code is unknown here because a reference came before the run.
  let followed = false;
  // The codes already given, which cffCodes keeps in a set, so that each is given once.
  const given = new Uint8Array(256);
  for (const item of items) {
    if (item.kind === 'reference') {
      if (code !== undefined && kept !== code) {
        read.push(codeValue(code));
      }
      const named = `${String(item.objectNumber)} ${String(item.generation)}`;
      const first = references.get(named);
      if (first === undefined) {
        references.set(named, item);
      }
      read.push(first ?? item);
      code = undefined;
      kept = undefined;
      followed = true;
    } else if (item.kind === 'integer') {
      code = item.value;
      followed = false;
    } else if (item.kind === 'name') {
      if (code !== undefined) {
        // A simple font's codes are single bytes (9.6.6.1), so a code outside 0 to 255 selects nothing.
        if (code >= 0 && code < 256 && given[code] === 0) {
          given[code] = 1;
          if (kept !== code) {
            read.push(codeValue(code));
          }
          read.push(LISTED_NAME);
          kept = code + 1;
        }
        code++;
      } else if (followed) {
        read.push(LISTED_NAME);
      }
    }
  }
  return read;
};

// The value of a direct dictionary's entry that a reader takes as written: a reference, or a direct value other than an array or dictionary.
const scalarOrReference = (value: PdfDirectObject | undefined): PdfDirectObject | undefined =>
  value === undefined || value.kind === 'array' || value.kind === 'dictionary' ? undefined : value;

// The entries `names` of `entries`, each as `keep` gives it, in a dictionary of their own.
const entriesRead = (
  entries: PdfDictionaryEntries,
  names: ReadonlyArray<Uint8Array>,
  keep: (name: Uint8Array, value: PdfDirectObject | undefined) => PdfDirectObject | undefined,
): PdfDirectObject => {
  const read = new PdfDictionaryEntries();
  for (const name of names) {
    const value = keep(name, entries.get(name));
    if (value !== undefined) {
      read.set(name, value);
    }
  }
  return { kind: 'dictionary', entries: read };
};

const descriptorRead = (value: PdfDirectObject | undefined): PdfDirectObject | undefined => {
  if (value?.kind === 'reference') {
    return value;
  }
  return value?.kind === 'dictionary' ? entriesRead(value.entries, DESCRIPTOR_ENTRIES, (_, entry) => scalarOrReference(entry)) : undefined;
};

const encodingRead = (value: PdfDirectObject | undefined): PdfDirectObject | undefined => {
  if (value?.kind === 'reference' || value?.kind === 'name') {
    return value;
  }
  if (value?.kind !== 'dictionary') {
    return undefined;
  }
  return entriesRead(value.entries, [BASE_ENCODING, DIFFERENCES], (name, entry) =>
    name === DIFFERENCES && entry?.kind === 'array' ? { kind: 'array', items: differencesRead(entry.items) } : scalarOrReference(entry),
  );
};

/** What fontOutlines reads of `font`, copied out of the model. */
export const outlineFont = (font: FontModel): OutlineFont => ({
  key: font.key,
  instance: instanceKey(font),
  subtype: font.subtype,
  descendant: font.descendant?.subtype,
  descriptor: descriptorRead((font.descendant?.dictionary ?? font.dictionary).get(FONT_DESCRIPTOR)),
  encoding: encodingRead(font.dictionary.get(ENCODING)),
});

const CID_SYSTEM_INFO = pdfName('CIDSystemInfo').bytes;
const ORDERING = pdfName('Ordering').bytes;

/** The reduced Encoding items (OutlineFont `encoding`) a DrawFont holds without counting them: 512, as many as a Differences array naming every code from 0 to 255 after an integer each reduces to. */
export const DRAW_FONT_ITEMS = 512;

/**
 * The bytes a DrawFont counts for each reduced Encoding item past DRAW_FONT_ITEMS: a slot of the reduced array and the reference object it holds.
 * Measured under V8 in Node 26 as heap and ArrayBuffer bytes after a forced collection, with 200 fonts in one text clip whose Differences arrays hold 10,512 references against 512: 59.9 bytes an item for references each to an object no other item names, and 14.7 for references all to one object, which share one reference object.
 */
export const DRAW_FONT_ITEM_BYTES = 64;

/** The BaseFont bytes a DrawFont holds without counting them: 127, the longest name ISO 32000-1:2008, Annex C, Table C.1 allows. */
export const DRAW_FONT_NAME_BYTES = 127;

/**
 * What the renderer reads of a font for a glyph a draw handler is given, a text clip's included, copied out of the model when the font's first such glyph is made, so that a glyph keeps none of the model, which the content interpreter's font cache may drop: its key, identity and generation, what fontOutlines reads (`outline`), its BaseFont, the font dictionary's Subtype entry and the descendant CIDFont's CIDSystemInfo entry as written, a direct CIDSystemInfo dictionary kept as its Ordering entry alone, the item count of a Differences array that a direct Encoding dictionary holds directly, and its vertical extent.
 * A reference is kept as written and read when the renderer reads the entry, so a DrawFont gives every read the model gives; an edit made during the call makes the font cache give a new model, with its own DrawFont, and leaves what a DrawFont copied from an earlier model as that model holds it.
 * `counted` is what the content interpreter counts against `maxClipPathBytes` for each text clip node that keeps the font's glyphs: DRAW_FONT_ITEM_BYTES for each reduced Encoding item past DRAW_FONT_ITEMS, which only references in a Differences array reach, and each BaseFont byte past DRAW_FONT_NAME_BYTES.
 */
export interface DrawFont {
  readonly key: string;
  readonly identity: object;
  readonly generation: number;
  readonly outline: OutlineFont;
  readonly baseFont: Uint8Array | undefined;
  readonly subtype: PdfDirectObject | undefined;
  readonly cidSystemInfo: PdfDirectObject | undefined;
  readonly differences: number | undefined;
  readonly verticalExtent: VerticalExtent;
  readonly counted: number;
}

// The CIDSystemInfo entry as the renderer reads it: a reference as written, and a dictionary written directly as one of its Ordering entry, which is all that is read of it.
const systemInfoRead = (value: PdfDirectObject | undefined): PdfDirectObject | undefined => {
  if (value?.kind === 'reference') {
    return value;
  }
  return value?.kind === 'dictionary' ? entriesRead(value.entries, [ORDERING], (_, entry) => scalarOrReference(entry)) : undefined;
};

// The items of a Differences array that a direct Encoding dictionary holds directly, of which a renderer making a font's entry again charges one each.
const directDifferences = (value: PdfDirectObject | undefined): number | undefined => {
  const array = value?.kind === 'dictionary' ? value.entries.get(DIFFERENCES) : undefined;
  return array?.kind === 'array' ? array.items.length : undefined;
};

// The reduced Encoding items an OutlineFont holds: those of the Differences array of a direct Encoding dictionary.
const reducedItems = ({ encoding }: OutlineFont): number => {
  const array = encoding?.kind === 'dictionary' ? encoding.entries.get(DIFFERENCES) : undefined;
  return array?.kind === 'array' ? array.items.length : 0;
};

/** What the renderer reads of `font` for a glyph a draw handler is given, copied out of the model, reading nothing from the document. */
export const drawFont = (font: FontModel): DrawFont => {
  const outline = outlineFont(font);
  const subtype = font.dictionary.get(SUBTYPE);
  const nameBytes = font.baseFont?.length ?? 0;
  return {
    key: font.key,
    identity: font.identity,
    generation: font.generation,
    outline,
    baseFont: font.baseFont,
    subtype: subtype?.kind === 'reference' || subtype?.kind === 'name' ? subtype : undefined,
    cidSystemInfo: systemInfoRead(font.descendant?.dictionary.get(CID_SYSTEM_INFO)),
    differences: directDifferences(font.dictionary.get(ENCODING)),
    verticalExtent: font.verticalExtent,
    counted: Math.max(0, reducedItems(outline) - DRAW_FONT_ITEMS) * DRAW_FONT_ITEM_BYTES + Math.max(0, nameBytes - DRAW_FONT_NAME_BYTES),
  };
};

const descriptorEntries = (source: FontSource, font: OutlineFont): DescriptorEntries => {
  const { dictionary, symbolic, nonsymbolic } = readDescriptorEntry(source, font.descriptor);
  return {
    symbolic,
    nonsymbolic,
    fontFile: referenceOf(dictionary?.get(FONT_FILE)),
    fontFile2: referenceOf(dictionary?.get(FONT_FILE_2)),
    fontFile3: referenceOf(dictionary?.get(FONT_FILE_3)),
  };
};

// Where a font's program is: the stream chosen, with its FontFile3 Subtype and the key a FontPrograms store keeps it under, or a program that cannot be drawn, found without decoding any stream.
type ProgramLocation = { readonly kind: 'stream'; readonly key: string; readonly stream: PdfStream; readonly subtype: string } | Program;

// ISO 32000-1:2008, Table 122 and Table 126: FontFile holds a Type 1 program, FontFile2 a TrueType program, and FontFile3 a program its Subtype names, Type1C and CIDFontType0C bare CFF and OpenType (PDF 1.6) an OpenType font.
// The first of FontFile3 and FontFile2 that is a stream is read, FontFile only when neither is; an entry looked at whose object cannot be read, or a FontFile3 Subtype that cannot be read, makes the program one that cannot be read, `damaged`.
// The key names the entry and the stream's reference under the document's object revision, so that every descriptor naming one stream shares it.
const locateProgram = (source: FontSource, descriptor: DescriptorEntries): ProgramLocation => {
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
  const stream = (entry: PdfReference | undefined): { readonly entry: PdfReference; readonly stream: PdfStream } | undefined => {
    const value = entry === undefined ? undefined : read(entry);
    return entry !== undefined && value?.kind === 'stream' ? { entry, stream: value } : undefined;
  };
  const fontFile3 = stream(descriptor.fontFile3);
  const chosen = fontFile3 ?? stream(descriptor.fontFile2);
  const type1 = chosen === undefined && stream(descriptor.fontFile) !== undefined;
  const subtype = fontFile3 === undefined ? 'FontFile2' : nameOf(read(fontFile3.stream.dictionary.get(SUBTYPE)));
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
  const entry = fontFile3 === undefined ? 'FontFile2' : 'FontFile3';
  return {
    kind: 'stream',
    key: `${String(source.objects.objectRevision)} ${entry} ${String(chosen.entry.objectNumber)} ${String(chosen.entry.generation)}`,
    stream: chosen.stream,
    subtype,
  };
};

// A program decoded from its stream, with the data it was read from.
interface DecodedProgram {
  readonly program: Program;
  readonly data: Uint8Array;
}

// The decoded length a located stream states, when it is a direct positive integer: Length1 for a FontFile2 stream, the length of the whole TrueType program once decoded (ISO 32000-1:2008, 9.9, Table 127), else DL, the decoded length any stream may state as a hint (7.3.8.2, Table 5). It is a claim the decode does not check.
const statedLength = (location: Extract<ProgramLocation, { readonly kind: 'stream' }>): number | undefined => {
  const value = location.stream.dictionary.get(location.subtype === 'FontFile2' ? LENGTH_1 : DL);
  return value?.kind === 'integer' && value.value > 0 ? value.value : undefined;
};

// The program in a located stream, decoded under the smaller of `maxDecodedBytes` and the bytes the store holds, a program decoding past the latter not kept, with its data.
const decodeProgram = (source: FontSource, location: Extract<ProgramLocation, { readonly kind: 'stream' }>, maxBytes: number): DecodedProgram => {
  const limit = Math.min(source.maxDecodedBytes, maxBytes);
  // Under a limit narrower than the document's, the objects Filter and DecodeParms name are read first, under the document's own limits, so that a limit met while reading them, such as an object stream decoding past maxDecodedBytes, is thrown as it is anywhere else; the decode then reads the same objects, and only its own output can pass the narrowed limit. An object that cannot be read is left to the decode to report. Under the document's own limit the decode alone reads them, as any decode does.
  if (limit < source.maxDecodedBytes) {
    try {
      readDecodeInputs(location.stream, value => source.objects.deref(value));
    } catch (error) {
      if (!unreadable(error)) {
        throw error;
      }
    }
  }
  let data: Uint8Array | string;
  try {
    data = decodedData({ objects: source.objects, maxDecodedBytes: limit, maxNesting: source.maxNesting }, location.stream);
  } catch (error) {
    if (error instanceof ResourceLimitError && error.reason === 'max-decoded-bytes' && limit < source.maxDecodedBytes) {
      return { program: notKept(`the decoded font program passes the ${String(maxBytes)} bytes held for font programs`), data: new Uint8Array(0) };
    }
    throw error;
  }
  if (typeof data === 'string') {
    return { program: none('damaged', `the font program stream cannot be decoded: ${data}`), data: new Uint8Array(0) };
  }
  const bytes = data;
  const { subtype } = location;
  const program = tolerant(() =>
    subtype === 'Type1C' || subtype === 'CIDFontType0C' ? { kind: 'cff', cff: readCffOutlines(bytes), tables: undefined } : sfntProgram(bytes),
  );
  return { program, data: bytes };
};

/** How a simple font's encoding gives a CFF glyph: by the glyph name the font's Encoding gives every code, by the program's built-in encoding for every code, or by the name for the codes Differences lists and by the built-in encoding for the rest. */
type CffCodes = { readonly kind: 'names' } | { readonly kind: 'built-in'; readonly differences: ReadonlySet<number> };

// ISO 32000-1:2008, 9.6.6.1 and Table 114: an embedded program's built-in encoding applies when the font has no Encoding, an Encoding name that is not predefined, or an encoding dictionary without a predefined BaseEncoding, the last with the codes its Differences array lists taking their names from it.
const cffCodes = (source: FontSource, font: OutlineFont): CffCodes => {
  const encoding = source.objects.deref(font.encoding);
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
      // A simple font's codes are single bytes (9.6.6.1), so a code past 255 selects nothing and is not kept.
      if (code < 256) {
        differences.add(code);
      }
      code++;
    }
  }
  return { kind: 'built-in', differences };
};

const trueTypeEncoding = (source: FontSource, font: OutlineFont): SimpleTrueTypeInput['encoding'] => {
  const encoding = source.objects.deref(font.encoding);
  if (encoding?.kind === 'dictionary') {
    return 'dictionary';
  }
  if (encoding?.kind !== 'name') {
    return 'none';
  }
  const name = latin1(encoding.bytes);
  return name === 'MacRomanEncoding' ? 'mac-roman' : name === 'WinAnsiEncoding' ? 'win-ansi' : 'other-name';
};

// The ranges readCmapSubtable keeps for the subtable of `cmap` with these identifiers, as its header counts them (OpenType 1.9.1, cmap): format 4's segments and format 12's groups, no more than fit the table, and none for another format, a missing subtable or a header that cannot be read.
const cmapRanges = (cmap: Uint8Array, platform: number, encoding: number): number => {
  try {
    const read = sfntReader(cmap);
    const count = read.u16(2);
    for (let index = 0; index < count; index++) {
      const record = 4 + 8 * index;
      if (read.u16(record) !== platform || read.u16(record + 2) !== encoding) {
        continue;
      }
      const offset = read.u32(record + 4);
      const format = read.u16(offset);
      const room = cmap.length - offset - 16;
      if (format === 4) {
        return Math.max(0, Math.min(Math.floor(read.u16(offset + 6) / 2), Math.floor(room / 8)));
      }
      return format === 12 ? Math.max(0, Math.min(read.u32(offset + 12), Math.floor(room / 12))) : 0;
    }
    return 0;
  } catch (error) {
    if (error instanceof ParseError) {
      return 0;
    }
    throw error;
  }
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

// A result for a glyph whose index cannot be found.
const refusedResult = (glyph: FontGlyph, refusal: Refusal): GlyphOutlineResult =>
  refusal.reason === 'not-kept'
    ? { kind: 'not-kept', detail: refusal.detail, pdfWidth: pdfWidthOf(glyph) }
    : cannotDraw(glyph, refusal.reason, refusal.detail, refusal.offset);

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
 * The program is kept in `programs`, a FontPrograms store, shared by every font that reads it: a program the descriptor embeds is keyed by its stream's reference under the document's object revision and read, through `decodedData` under the smaller of `maxDecodedBytes` and the bytes the store holds, when it is first needed and again, charged again, whenever the store has dropped it to make room for another; `replacement` is kept under the Uint8Array itself, pinned, so that it is never dropped and a Uint8Array given for several fonts is read and counted once; since it keeps the whole buffer it lies in alive, its data is counted as that buffer's length, once for all the programs pinned under views of one buffer. The fonts sharing a program share the cmap subtable lookups, post names and refused glyphs parsed from it, and the component glyphs a TrueType program keeps for reuse, which are counted as they are parsed or kept; a font keeps none of them itself, so a dropped program frees them. `programs` is a store of the returned value's own by default.
 * Of the font descriptor, read once when the returned value is made, it keeps the symbolic and nonsymbolic Flags and the references of FontFile, FontFile2 and FontFile3, not the dictionary, so that what a font keeps does not grow with its descriptor.
 * A program the descriptor embeds whose stream states its decoded length, Length1 for FontFile2 or else DL, as a direct positive integer no greater than that limit, has the store make room for that length and PROGRAM_BYTES before it is decoded, dropping unpinned programs least recently used first, and nothing when the length does not fit beside the pinned programs; a length that understates leaves the rest to be dropped once the program is counted, and one that overstates drops programs that are then read again when needed, charged again.
 * A program, or a part of it parsed on demand, that does not fit the store beside its pinned programs gives `not-kept` for the program and for every glyph that needs it, and is not kept; so does a program decoding past the bytes the store holds when that is less than `maxDecodedBytes`. What cannot be drawn or kept is also remembered by the returned value, so that it is not read again for the font. A component glyph of a TrueType program is kept for reuse only once the store counts REUSED_UNIT_BYTES for each unit it counts against MAX_REUSED_POINTS, dropping other programs to make room; one that does not fit beside the pinned programs is not kept, and its glyph is drawn all the same, the component read again, charged again, wherever it is placed again.
 * Each glyph's result is kept in `cache` under the font's key. Each outline read rather than taken from the cache adds its cost to `work`, as OutlineWork describes, and what it adds is charged to the running operation's processed-bytes meter at OUTLINE_POINT_BYTES per point and OUTLINE_COMPONENT_BYTES per component record, also when the read throws or is refused; a result taken from the cache charges nothing.
 * A program that cannot be read, including a damaged built-in Encoding, and a glyph whose charstring or glyf entry cannot be read, give `cannot-draw`. An outline past the limits of GlyphPathBuilder and readTrueTypeOutlines gives `refused`, and the glyph index is kept with the program, with the limit it passed, which gives `refused` for it again without reading it or charging anything, whatever code or font selects it, with the error of the first glyph the program refused for that limit, while the store keeps the program and has room for them; these are kept apart from `cache`, whose evictions would read the glyph again, and number at most the glyphs of the program.
 * Only ResourceLimitError is thrown, for a decoded stream past maxDecodedBytes and for the processed-bytes meter. Only when the bytes the store holds are less than `maxDecodedBytes`, so that the program is decoded under the store's bound, are the objects its Filter and DecodeParms name read before the decode, under the document's limits, so that a limit met reading them, such as an object stream decoding past maxDecodedBytes, is thrown rather than taken for the program passing the store's bound; where the document's cache has dropped those objects by the time the decode reads them, parsing them again is charged again. Under `maxDecodedBytes` itself the decode alone reads them, once.
 */
export const fontOutlines = (
  source: FontSource,
  font: OutlineFont,
  cache: GlyphOutlineCache,
  work: OutlineWork = { points: 0, components: 0 },
  replacement?: Uint8Array,
  programs: FontPrograms<KeptProgram> = new FontPrograms(),
): FontOutlines => {
  if (font.subtype === 'Type3') {
    return { outline: () => ({ kind: 'type3' }), program: () => ({ kind: 'drawable' }), source: () => undefined };
  }
  const descriptor = descriptorEntries(source, font);
  // A program that cannot be drawn or kept, remembered for this font alone; the store key of the program the descriptor embeds, once located.
  let own: KeptProgram | undefined;
  let key: string | undefined;
  let codes: CffCodes | undefined;
  let selection: Pick<SimpleTrueTypeInput, 'symbolic' | 'nonsymbolic' | 'encoding'> | undefined;

  // Remembers `program`, which cannot be drawn or kept, for this font, keeping it in the store under `shared` too when given and when it fits, so that other fonts naming the same stream do not read it again.
  const remember = (program: Program, shared: string | undefined): KeptProgram => {
    own = keptProgram(undefined, program);
    if (shared !== undefined) {
      programs.add(shared, keptProgram(shared, program), programBytes(program, 0), false);
    }
    return own;
  };

  const replacementOf = (data: Uint8Array): KeptProgram => {
    const refused = font.subtype === 'Type0' ? type0Refusal(data) : undefined;
    if (refused !== undefined) {
      return remember(refused, undefined);
    }
    // A program this font cannot use is not pinned for it, though another font it was given for may have pinned it.
    const unusable = (program: Program): boolean => font.subtype === 'Type0' && program.kind === 'cff' && program.cff.layout.keying !== 'cid';
    let kept = programs.get(data);
    if (kept === undefined) {
      const program = replacementProgram(data);
      if (program.kind === 'none' || program.kind === 'not-kept') {
        return remember(program, undefined);
      }
      if (!unusable(program)) {
        // The store keeps `data` alive, and with it the whole buffer it lies in, which is counted once for every program pinned under a view of it.
        const bytes = programBytes(program, programs.bufferBytes(data));
        kept = keptProgram(data, program);
        if (!programs.add(data, kept, bytes, true)) {
          return remember(notKept(doesNotFit('the program fontProvider gave', bytes, programs)), undefined);
        }
      }
    }
    if (kept === undefined || unusable(kept.program)) {
      return remember(none('unsupported-program', 'a name-keyed CFF program cannot replace the program of a Type 0 font'), undefined);
    }
    return kept;
  };

  const programOf = (): KeptProgram => {
    if (own !== undefined) {
      return own;
    }
    if (replacement !== undefined) {
      return replacementOf(replacement);
    }
    const known = key === undefined ? undefined : programs.get(key);
    if (known !== undefined) {
      return known;
    }
    const location = locateProgram(source, descriptor);
    if (location.kind !== 'stream') {
      return remember(location, undefined);
    }
    key = location.key;
    const shared = programs.get(key);
    if (shared !== undefined) {
      return shared.program.kind === 'none' || shared.program.kind === 'not-kept' ? remember(shared.program, undefined) : shared;
    }
    // Room for a program that states its decoded length is made before it is decoded, so that the programs it would drop once counted are not held beside it while it is decoded.
    const stated = statedLength(location);
    if (stated !== undefined && stated <= Math.min(source.maxDecodedBytes, programs.maxBytes)) {
      programs.reserve(PROGRAM_BYTES + stated);
    }
    const { program, data } = decodeProgram(source, location, programs.maxBytes);
    if (program.kind === 'none' || program.kind === 'not-kept') {
      return remember(program, key);
    }
    const bytes = programBytes(program, data.length);
    const kept = keptProgram(key, program);
    return programs.add(key, kept, bytes, false) ? kept : remember(notKept(doesNotFit('the font program', bytes, programs)), key);
  };

  // Counts `bytes` more for a kept program, which a part parsed from it needs; false when it does not fit.
  const grow = (kept: KeptProgram, bytes: number): boolean => kept.key !== undefined && programs.grow(kept.key, bytes);
  const countOf = (kept: KeptProgram): number => (kept.key === undefined ? 0 : (programs.bytesOf(kept.key) ?? 0));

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

  // The cmap subtable lookups of a kept TrueType program, parsed and counted on the first call; `not-kept` when they do not fit the store.
  const lookupsOf = (kept: KeptProgram, tables: (tag: string) => Uint8Array | undefined): CmapLookups | Refusal => {
    if (kept.lookups === undefined) {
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
      const bytes = cmap === undefined ? 0 : RANGE_BYTES * (cmapRanges(cmap, 3, 1) + cmapRanges(cmap, 1, 0) + cmapRanges(cmap, 3, 0));
      if (bytes > 0 && !grow(kept, bytes)) {
        kept.lookups = doesNotFit('the font program with its cmap subtable lookups', countOf(kept) + bytes, programs);
        return { reason: 'not-kept', detail: kept.lookups, offset: undefined };
      }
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
      kept.lookups = { windowsUnicode: subtable(3, 1), macRoman: subtable(1, 0), windowsSymbol: subtable(3, 0) };
    }
    return typeof kept.lookups === 'string' ? { reason: 'not-kept', detail: kept.lookups, offset: undefined } : kept.lookups;
  };

  // The post names of a kept TrueType program, parsed and counted on the first call: NAME_BYTES and a byte per character for each name; the detail of why they are not kept when they do not fit the store.
  const namesOf = (kept: KeptProgram, tables: (tag: string) => Uint8Array | undefined, glyphCount: number): ReadonlyMap<string, number> | string => {
    if (kept.names === undefined) {
      let names: ReadonlyMap<string, number>;
      try {
        const post = tables('post');
        names = post === undefined ? new Map() : readPostNames(post, glyphCount);
      } catch (error) {
        if (!(error instanceof ParseError)) {
          throw error;
        }
        names = new Map();
      }
      let bytes = 0;
      for (const name of names.keys()) {
        bytes += NAME_BYTES + name.length;
      }
      kept.names = bytes === 0 || grow(kept, bytes) ? names : doesNotFit('the font program with its post names', countOf(kept) + bytes, programs);
    }
    return kept.names;
  };

  // The glyph index in a TrueType program, or why it has none.
  const trueTypeGlyph = (
    kept: KeptProgram,
    tables: (tag: string) => Uint8Array | undefined,
    outlines: TrueTypeOutlines,
    glyph: FontGlyph,
  ): number | Refusal => {
    if (font.subtype === 'Type0') {
      const index = font.descendant === 'CIDFontType2' ? glyph.gid : glyph.cid;
      return index ?? { reason: 'damaged', detail: 'the CIDToGIDMap cannot be read', offset: undefined };
    }
    const lookups = lookupsOf(kept, tables);
    if ('reason' in lookups) {
      return lookups;
    }
    selection ??= { symbolic: descriptor.symbolic, nonsymbolic: descriptor.nonsymbolic, encoding: trueTypeEncoding(source, font) };
    let unkept: string | undefined;
    const found = simpleTrueTypeGlyph({
      ...lookups,
      ...selection,
      postNames: () => {
        const names = namesOf(kept, tables, outlines.glyphCount);
        if (typeof names === 'string') {
          unkept = names;
          return undefined;
        }
        return names;
      },
      code: glyph.code,
      name: glyph.glyphName,
    });
    return unkept === undefined ? found : { reason: 'not-kept', detail: unkept, offset: undefined };
  };

  // The result for a glyph index of a kept program of `glyphCount` glyphs, from the cache or drawn and kept there, with the width of the code asked for; `draw` gives the path, the program's advance and the matrix from its units to glyph space.
  const read = (
    kept: KeptProgram,
    glyphCount: number,
    glyph: FontGlyph,
    index: number,
    draw: () => { readonly path: GlyphPath; readonly advance: number | undefined; readonly matrix: Matrix },
  ): GlyphOutlineResult => {
    const known = OUTLINE_LIMITS[(kept.refused?.[index] ?? 0) - 1];
    const knownError = known === undefined ? undefined : kept.firstRefusals.get(known);
    if (knownError !== undefined) {
      return { kind: 'refused', glyph: index, error: knownError, pdfWidth: pdfWidthOf(glyph) };
    }
    const cached = cache.get(font.instance, index);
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
      } else if (error instanceof ResourceLimitError && OUTLINE_LIMITS.includes(error.reason)) {
        // A refusal is kept only while it fits: the glyph's code costs a byte of an array of one per glyph, made on the first refusal, and the first error for each limit REFUSAL_ERROR_BYTES.
        const first = !kept.firstRefusals.has(error.reason);
        if (grow(kept, (kept.refused === undefined ? glyphCount : 0) + (first ? REFUSAL_ERROR_BYTES : 0))) {
          kept.refused ??= new Uint8Array(glyphCount);
          kept.refused[index] = OUTLINE_LIMITS.indexOf(error.reason) + 1;
          if (first) {
            kept.firstRefusals.set(error.reason, error);
          }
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
      cache.set(font.instance, index, result);
    }
    return result;
  };

  return {
    source: () => (own !== undefined ? undefined : (replacement ?? key)),
    program: () => {
      const { program } = programOf();
      if (program.kind === 'none') {
        return { kind: 'cannot-draw', reason: program.reason, detail: program.detail };
      }
      return program.kind === 'not-kept' ? { kind: 'not-kept', detail: program.detail } : { kind: 'drawable' };
    },
    outline: glyph => {
      if (font.subtype === 'Type0' && glyph.cid === undefined) {
        return cannotDraw(glyph, 'cid-unknown', `the CID depends on the CMap ${glyph.cmapUnavailable ?? ''}, which was not supplied`);
      }
      const kept = programOf();
      const chosen = kept.program;
      if (chosen.kind === 'none') {
        return cannotDraw(glyph, chosen.reason, chosen.detail, chosen.offset);
      }
      if (chosen.kind === 'not-kept') {
        return { kind: 'not-kept', detail: chosen.detail, pdfWidth: pdfWidthOf(glyph) };
      }
      if (chosen.kind === 'cff') {
        const { cff } = chosen;
        const found = cffGlyph(cff, glyph);
        if (typeof found !== 'number') {
          return refusedResult(glyph, found);
        }
        const index = found >= 0 && found < cff.glyphCount ? found : 0;
        return read(kept, cff.glyphCount, glyph, index, () => {
          const drawn = cff.outline(index, work);
          return { ...drawn, matrix: toGlyphSpace(drawn.matrix) };
        });
      }
      const { outlines, tables } = chosen;
      const found = trueTypeGlyph(kept, tables, outlines, glyph);
      if (typeof found !== 'number') {
        return refusedResult(glyph, found);
      }
      const index = found >= 0 && found < outlines.glyphCount ? found : 0;
      const scale = 1000 / outlines.unitsPerEm;
      // A component is kept for reuse only once the store counts it.
      const keep = (units: number): boolean => grow(kept, units * REUSED_UNIT_BYTES);
      return read(kept, outlines.glyphCount, glyph, index, () => ({ ...outlines.outline(index, work, keep), matrix: [scale, 0, 0, scale, 0, 0] }));
    },
  };
};
