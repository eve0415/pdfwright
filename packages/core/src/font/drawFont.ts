import type { PdfDirectObject } from '../object/pdfObject.ts';
import type { CidFontSubtype, FontModel, FontSubtype, VerticalExtent } from './fontModel.ts';
import type { SimpleEncoding } from './simpleFont.ts';

import { forEachEntry, PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import { pdfName } from '../object/pdfObject.ts';

const FONT_FILE = pdfName('FontFile').bytes;
const FONT_FILE_2 = pdfName('FontFile2').bytes;
const FONT_FILE_3 = pdfName('FontFile3').bytes;
const SUBTYPE = pdfName('Subtype').bytes;
const FONT_DESCRIPTOR = pdfName('FontDescriptor').bytes;

/** The key of one identity of a font (FontModel `identitySerial`), under which its outlines (GlyphOutlineCache) and its program's tables (FontCache) are kept: the font's key for the first identity its font cache gave the key, and the key followed by `@` and the identity serial for a later one, so that what is read for one identity is never served for another; no font key holds `@`. */
export const instanceKey = ({ key, identitySerial }: Pick<FontModel, 'key' | 'identitySerial'>): string =>
  identitySerial === 0 ? key : `${key}@${String(identitySerial)}`;

/**
 * What fontOutlines reads of a font: its key and the key its outlines are cached under (`instanceKey`), its subtype and its descendant CIDFont's, its FontDescriptor entry (the descendant's for a Type 0 font), not followed, what glyph selection reads of a simple font's Encoding (FontModel `glyphEncoding`), and its BaseFont.
 * `outlineFont` builds one from a model, so that the outlines keep none of the model; a model is not one, since its `descendant` and `encoding` differ.
 * A descriptor that is a reference is kept as written. One written directly is kept as a dictionary of the entries fontOutlines reads of it, Flags, MissingWidth, FontFile, FontFile2 and FontFile3, so that a font's outlines, which the renderer keeps after the content interpreter's font cache drops the model, keep no more of it than those. An entry whose value is an array or dictionary is left out, as is any other direct FontDescriptor value, since each reader takes those as it takes an absent entry.
 */
export interface OutlineFont {
  readonly key: string;
  readonly instance: string;
  readonly subtype: FontSubtype;
  readonly descendant: CidFontSubtype | undefined;
  readonly descriptor: PdfDirectObject | undefined;
  readonly encoding: SimpleEncoding | undefined;
  /** BaseFont as stored, the bytes the model holds. */
  readonly baseFont: Uint8Array | undefined;
}

const DESCRIPTOR_ENTRIES = [pdfName('Flags').bytes, pdfName('MissingWidth').bytes, FONT_FILE, FONT_FILE_2, FONT_FILE_3];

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

/** What fontOutlines reads of `font`, copied out of the model. */
export const outlineFont = (font: FontModel): OutlineFont => ({
  key: font.key,
  instance: instanceKey(font),
  subtype: font.subtype,
  descendant: font.descendant?.subtype,
  descriptor: descriptorRead((font.descendant?.dictionary ?? font.dictionary).get(FONT_DESCRIPTOR)),
  encoding: font.glyphEncoding,
  baseFont: font.baseFont,
});

const CID_SYSTEM_INFO = pdfName('CIDSystemInfo').bytes;
const ORDERING = pdfName('Ordering').bytes;

/** The bytes a DrawFont counts for itself apart from the values it keeps: the DrawFont, its OutlineFont and vertical extent, and the objects that hold its key and BaseFont. */
export const DRAW_FONT_BYTES = 768;

/**
 * The bytes a DrawFont counts for each value it keeps of the font's entries, apart from the bytes of a name or string: a value as the font dictionary or descendant gives it, a dictionary written directly, each entry kept of one, and the codes an Encoding's Differences array names (SimpleEncoding `named`).
 * Measured under V8 in Node 26 as heap and ArrayBuffer bytes after a forced collection, over 1,000 fonts whose models and document were collected: a DrawFont of a simple font with a short BaseFont and no Encoding or descriptor held 630 bytes against the 1,166 it counts, one keeping a direct descriptor of five entries 2,615 against 3,470, one naming all 256 codes in its Differences 902 against 1,550, one of a Type 0 font keeping every direct dictionary and entry a DrawFont keeps 3,427 against 4,239, and one keeping a name or string of 2,000 bytes 2,812 to 3,460 against 3,161 to 3,934.
 */
export const DRAW_FONT_VALUE_BYTES = 384;

/**
 * What the renderer reads of a font for a glyph a draw handler is given, a text clip's included, copied out of the model when the font's first such glyph is made, so that a glyph keeps none of the model, which the content interpreter's font cache may drop: its key, identity and identity serial, what fontOutlines reads (`outline`), its BaseFont, the font dictionary's Subtype entry and the descendant CIDFont's CIDSystemInfo entry as written, a direct CIDSystemInfo dictionary kept as its Ordering entry alone, and its vertical extent and CapHeight.
 * A reference is kept as written and read when the renderer reads the entry, so a DrawFont gives every read the model gives; an edit made during the call makes the font cache give a new model, with its own DrawFont, and leaves what a DrawFont copied from an earlier model as that model holds it.
 * `counted` is what the content interpreter counts against `maxClipPathBytes` for each text object that adds the font's glyphs to a clip, so that the bytes a clip's fonts hold are bounded with its paths and glyphs: DRAW_FONT_BYTES, a byte for each character of its key, and of its outlines' key when that is not its key, and for each byte of its BaseFont, what each value it keeps of the font's entries counts (`keptBytes`): its Subtype and CIDSystemInfo entries and its outlines' descriptor entry, and DRAW_FONT_VALUE_BYTES for the codes its outlines' encoding holds that a Differences array names.
 */
export interface DrawFont {
  readonly key: string;
  readonly identity: object;
  readonly identitySerial: number;
  readonly outline: OutlineFont;
  readonly baseFont: Uint8Array | undefined;
  readonly subtype: PdfDirectObject | undefined;
  readonly cidSystemInfo: PdfDirectObject | undefined;
  readonly verticalExtent: VerticalExtent;
  readonly capHeight: number | undefined;
  readonly counted: number;
}

// The CIDSystemInfo entry as the renderer reads it: a reference as written, and a dictionary written directly as one of its Ordering entry, which is all that is read of it.
const systemInfoRead = (value: PdfDirectObject | undefined): PdfDirectObject | undefined => {
  if (value?.kind === 'reference') {
    return value;
  }
  return value?.kind === 'dictionary' ? entriesRead(value.entries, [ORDERING], (_, entry) => scalarOrReference(entry)) : undefined;
};

// The bytes a DrawFont counts for a value it keeps: DRAW_FONT_VALUE_BYTES, and besides, a byte for each byte of a name or string and what each entry of a dictionary counts.
const keptBytes = (value: PdfDirectObject | undefined): number => {
  if (value === undefined) {
    return 0;
  }
  if (value.kind === 'name' || value.kind === 'string' || value.kind === 'invalid') {
    return DRAW_FONT_VALUE_BYTES + value.bytes.length;
  }
  let bytes = DRAW_FONT_VALUE_BYTES;
  if (value.kind === 'dictionary') {
    forEachEntry(value.entries, (_, entry) => {
      bytes += keptBytes(entry);
    });
  }
  return bytes;
};

/** What the renderer reads of `font` for a glyph a draw handler is given, copied out of the model, reading nothing from the document. */
export const drawFont = (font: FontModel): DrawFont => {
  const outline = outlineFont(font);
  const written = font.dictionary.get(SUBTYPE);
  const subtype = written?.kind === 'reference' || written?.kind === 'name' ? written : undefined;
  const cidSystemInfo = systemInfoRead(font.descendant?.dictionary.get(CID_SYSTEM_INFO));
  const keys = font.key.length + (outline.instance === font.key ? 0 : outline.instance.length);
  const named = outline.encoding?.named === undefined ? 0 : DRAW_FONT_VALUE_BYTES;
  const values = keptBytes(subtype) + keptBytes(cidSystemInfo) + keptBytes(outline.descriptor) + named;
  return {
    key: font.key,
    identity: font.identity,
    identitySerial: font.identitySerial,
    outline,
    baseFont: font.baseFont,
    subtype,
    cidSystemInfo,
    verticalExtent: font.verticalExtent,
    capHeight: font.capHeight,
    counted: DRAW_FONT_BYTES + keys + (font.baseFont?.length ?? 0) + values,
  };
};
