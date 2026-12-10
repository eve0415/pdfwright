import type { PdfDirectObject, PdfObject, PdfReference } from '../object/pdfObject.ts';
import type { CidFontSubtype, FontModel, FontSubtype, VerticalExtent } from './fontModel.ts';

import { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import { pdfName } from '../object/pdfObject.ts';

const FONT_FILE = pdfName('FontFile').bytes;
const FONT_FILE_2 = pdfName('FontFile2').bytes;
const FONT_FILE_3 = pdfName('FontFile3').bytes;
const SUBTYPE = pdfName('Subtype').bytes;
const ENCODING = pdfName('Encoding').bytes;
const FONT_DESCRIPTOR = pdfName('FontDescriptor').bytes;
const BASE_ENCODING = pdfName('BaseEncoding').bytes;
const DIFFERENCES = pdfName('Differences').bytes;

/** The key of one identity generation of a font (FontModel `generation`), under which its outlines (GlyphOutlineCache) and its program's tables (FontCache) are kept: the font's key for generation 0, and the key followed by `@` and the generation for a later one, so that what is read for one generation is never served for another; no font key holds `@`. */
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
    differences: differencesItems(font.dictionary.get(ENCODING)),
    verticalExtent: font.verticalExtent,
    counted: Math.max(0, (differencesItems(outline.encoding) ?? 0) - DRAW_FONT_ITEMS) * DRAW_FONT_ITEM_BYTES + Math.max(0, nameBytes - DRAW_FONT_NAME_BYTES),
  };
};
