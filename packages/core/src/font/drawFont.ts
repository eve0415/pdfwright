import type { PdfDirectObject, PdfObject, PdfReference } from '../object/pdfObject.ts';
import type { CidFontSubtype, FontModel, FontSubtype, VerticalExtent } from './fontModel.ts';

import { forEachEntry, PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import { pdfName } from '../object/pdfObject.ts';

const FONT_FILE = pdfName('FontFile').bytes;
const FONT_FILE_2 = pdfName('FontFile2').bytes;
const FONT_FILE_3 = pdfName('FontFile3').bytes;
const SUBTYPE = pdfName('Subtype').bytes;
const ENCODING = pdfName('Encoding').bytes;
const FONT_DESCRIPTOR = pdfName('FontDescriptor').bytes;
const BASE_ENCODING = pdfName('BaseEncoding').bytes;
const DIFFERENCES = pdfName('Differences').bytes;

/** The key of one identity of a font (FontModel `identitySerial`), under which its outlines (GlyphOutlineCache) and its program's tables (FontCache) are kept: the font's key for the first identity its font cache gave the key, and the key followed by `@` and the identity serial for a later one, so that what is read for one identity is never served for another; no font key holds `@`. */
export const instanceKey = ({ key, identitySerial }: Pick<FontModel, 'key' | 'identitySerial'>): string =>
  identitySerial === 0 ? key : `${key}@${String(identitySerial)}`;

/**
 * What fontOutlines reads of a font: its key and the key its outlines are cached under (`instanceKey`), its subtype and its descendant CIDFont's, its FontDescriptor entry (the descendant's for a Type 0 font) and Encoding entry, neither followed, and its BaseFont.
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
  /** BaseFont as stored, the bytes the model holds. */
  readonly baseFont: Uint8Array | undefined;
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
  baseFont: font.baseFont,
});

const CID_SYSTEM_INFO = pdfName('CIDSystemInfo').bytes;
const ORDERING = pdfName('Ordering').bytes;

/** The bytes a DrawFont counts for itself apart from the values it keeps: the DrawFont, its OutlineFont and vertical extent, and the objects that hold its key and BaseFont. */
export const DRAW_FONT_BYTES = 768;

/**
 * The bytes a DrawFont counts for each value it keeps of the font's entries, apart from the bytes of a name or string and the items of an array: a value as the font dictionary, descendant or Encoding entry gives it, a dictionary written directly, and each entry kept of one.
 * Measured under V8 in Node 26 as heap and ArrayBuffer bytes after a forced collection, over 1,000 fonts whose models and document were collected: a DrawFont of a simple font with a short BaseFont and no Encoding or descriptor held 685 bytes against the 1,166 it counts, one keeping a direct descriptor of five entries 2,685 against 3,470, one of a Type 0 font keeping every direct dictionary and entry a DrawFont keeps 4,430 against 5,406, and one keeping a name or string of 2,000 bytes 2,864 to 3,634 against 3,161 to 4,328.
 */
export const DRAW_FONT_VALUE_BYTES = 384;

/**
 * The bytes a DrawFont counts for each item of a reduced Differences array (OutlineFont `encoding`): a slot of the array and the reference or integer object it holds.
 * Measured under V8 in Node 26 as heap and ArrayBuffer bytes after a forced collection, over 1,000 fonts: 60 bytes an item for references each to an object no other item names, 30 for codes 0 to 255 each written after an integer of its own, and 14 for 256 codes named in one run after one integer.
 */
export const DRAW_FONT_ITEM_BYTES = 64;

/**
 * What the renderer reads of a font for a glyph a draw handler is given, a text clip's included, copied out of the model when the font's first such glyph is made, so that a glyph keeps none of the model, which the content interpreter's font cache may drop: its key, identity and identity serial, what fontOutlines reads (`outline`), its BaseFont, the font dictionary's Subtype entry and the descendant CIDFont's CIDSystemInfo entry as written, a direct CIDSystemInfo dictionary kept as its Ordering entry alone, the item count of a Differences array that a direct Encoding dictionary holds directly, and its vertical extent.
 * A reference is kept as written and read when the renderer reads the entry, so a DrawFont gives every read the model gives; an edit made during the call makes the font cache give a new model, with its own DrawFont, and leaves what a DrawFont copied from an earlier model as that model holds it.
 * `counted` is what the content interpreter counts against `maxClipPathBytes` for each text object that adds the font's glyphs to a clip, so that the bytes a clip's fonts hold are bounded with its paths and glyphs: DRAW_FONT_BYTES, a byte for each character of its key, and of its outlines' key when that is not its key, and for each byte of its BaseFont, and what each value it keeps of the font's entries counts (`keptBytes`): its Subtype and CIDSystemInfo entries, and its outlines' descriptor and Encoding entries, every item of a reduced Differences array included.
 */
export interface DrawFont {
  readonly key: string;
  readonly identity: object;
  readonly identitySerial: number;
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

// The bytes a DrawFont counts for a value it keeps: DRAW_FONT_VALUE_BYTES, and besides, a byte for each byte of a name or string, DRAW_FONT_ITEM_BYTES for each item of an array, the only one kept being a reduced Differences array, whose items are references, integers and one shared name, and what each entry of a dictionary counts.
const keptBytes = (value: PdfDirectObject | undefined): number => {
  if (value === undefined) {
    return 0;
  }
  if (value.kind === 'name' || value.kind === 'string' || value.kind === 'invalid') {
    return DRAW_FONT_VALUE_BYTES + value.bytes.length;
  }
  if (value.kind === 'array') {
    return DRAW_FONT_VALUE_BYTES + value.items.length * DRAW_FONT_ITEM_BYTES;
  }
  let bytes = DRAW_FONT_VALUE_BYTES;
  if (value.kind === 'dictionary') {
    forEachEntry(value.entries, (_, entry) => {
      bytes += keptBytes(entry);
    });
  }
  return bytes;
};

// A value as written.
const asWritten = (value: PdfDirectObject | undefined): PdfObject | undefined => value;

/** The items of the Differences array (ISO 32000-1:2008, Table 114) of an Encoding entry `encoding`, it and the array each taken through `read`, as written by default; undefined where the entry is not a dictionary or its Differences entry not an array. */
export const differencesItems = (
  encoding: PdfDirectObject | undefined,
  read: (value: PdfDirectObject | undefined) => PdfObject | undefined = asWritten,
): number | undefined => {
  const dictionary = read(encoding);
  const array = dictionary?.kind === 'dictionary' ? read(dictionary.entries.get(DIFFERENCES)) : undefined;
  return array?.kind === 'array' ? array.items.length : undefined;
};

/** What the renderer reads of `font` for a glyph a draw handler is given, copied out of the model, reading nothing from the document. */
export const drawFont = (font: FontModel): DrawFont => {
  const outline = outlineFont(font);
  const written = font.dictionary.get(SUBTYPE);
  const subtype = written?.kind === 'reference' || written?.kind === 'name' ? written : undefined;
  const cidSystemInfo = systemInfoRead(font.descendant?.dictionary.get(CID_SYSTEM_INFO));
  const keys = font.key.length + (outline.instance === font.key ? 0 : outline.instance.length);
  const values = keptBytes(subtype) + keptBytes(cidSystemInfo) + keptBytes(outline.descriptor) + keptBytes(outline.encoding);
  return {
    key: font.key,
    identity: font.identity,
    identitySerial: font.identitySerial,
    outline,
    baseFont: font.baseFont,
    subtype,
    cidSystemInfo,
    differences: differencesItems(font.dictionary.get(ENCODING)),
    verticalExtent: font.verticalExtent,
    counted: DRAW_FONT_BYTES + keys + (font.baseFont?.length ?? 0) + values,
  };
};
