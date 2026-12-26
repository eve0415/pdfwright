import type { EditedObjects } from '../document/editedObjects.ts';
import type { HeldCount } from '../error/heldCount.ts';
import type { PdfDirectObject } from '../object/pdfObject.ts';
import type { FontRead } from './boundedFonts.ts';
import type { CMapProvider } from './cmap/cmapProvider.ts';
import type { DirectFontComparisons } from './directFontValues.ts';
import type { FontDropListener } from './fontKeeping.ts';
import type { FontModel } from './fontModel.ts';
import type { FontSource } from './fontValues.ts';
import type { WholeCallCount } from './wholeCallFonts.ts';

import { BoundedFonts } from './boundedFonts.ts';
import { CMapResolver } from './cmap/cmapResolver.ts';
import { WholeCallFonts } from './wholeCallFonts.ts';

/**
 * What a FontCache keeps (see `FontCache`): `least-recently-used` keeps fonts up to MAX_FONT_CACHE_BYTES counted bytes and drops the least recently read first; `whole-call` keeps every font it reads, for a caller that reads the same fonts across the pages of a document, or keeps the models it reads to the end of the call, unless the held-bytes ledger it is held in asks it to drop some (FontCache `holdIn`).
 */
export type FontRetention = 'least-recently-used' | 'whole-call';

/**
 * What a FontCache's loads read beside the glyphs: `all` reads the ToUnicode CMap and the registry-ordering-UCS2 map and reports their problems; `rendering` reads them without reporting the ToUnicode CMap's problems; `glyph-outlines` reads neither, for a caller that reads no text, so that a model's `toUnicodeText` gives undefined, its `toUnicode` is `absent` and no CMap provider is asked for a `-UCS2` map (ISO 32000-1:2008, 9.10.2 and 9.10.3).
 */
export type FontDiagnostics = 'all' | 'rendering' | 'glyph-outlines';

/** The counts of a held-bytes ledger that a `least-recently-used` FontCache takes what it keeps through, each on its own: the W and W2 lookups of composite fonts, the kept models with the records of dropped fonts, and the decoded programs (see `releaseHeld`). */
export interface FontCacheHeld {
  readonly metrics?: HeldCount | undefined;
  readonly kept?: HeldCount | undefined;
  readonly programs?: HeldCount | undefined;
}

// The fonts a FontCache keeps under its retention: BoundedFonts for `least-recently-used`, WholeCallFonts for `whole-call`.
interface FontKeeping {
  font(value: PdfDirectObject, key: string, read: FontRead): FontModel;
  onDrop(listener: FontDropListener): () => void;
  releaseHeld(): void;
  readonly compared: DirectFontComparisons;
}

/**
 * The fonts of one document, read by key (see `fontKey`), with the CMaps they use resolved through one CMapResolver and the caller's provider.
 * Damage in a font becomes a warning on its model, never an exception; decoded streams past the document's `maxDecodedBytes` and CMaps past their entry limit throw ResourceLimitError. Except in the cache `renderPage` makes, each read of a model's warnings charges the running operation one byte for each UTF-16 code unit of the warning each problem it reads of a CMap the font uses gives, an Encoding CMap's prefix included, so that fonts sharing a CMap each pay for its problems.
 *
 * With `least-recently-used` retention the cache keeps models up to MAX_FONT_CACHE_BYTES counted bytes, dropping the least recently read first; a read of a kept font makes it the most recent. With `whole-call` retention it drops nothing unless the count `holdIn` attached asks it to, so it records no object a model read and reads no font again after an edit except one dropped, and walks no model's dictionaries for a count unless a count is attached.
 * A model's counted bytes are a fixed amount for its kind, 4,096 for a simple font and 2,048 for a Type 0 font, plus the direct values of the font dictionary, the descendant CIDFont except its W and W2 arrays, the CharProcs dictionary and a TrueType descriptor, each dictionary walked once without following references (`directBytes`). The count includes an indirect TrueType descriptor, of which the model keeps only the FontFile2 reference. A name value or dictionary key counts BYTES_OBJECT_BYTES and its length more when the document holds its byte array in neither its table of shared names, at most 4,096 names of at most 127 bytes in the order it first reads them, nor its edited objects (EditedObjects `sharesName`). After an edit, the next selection of any font adds those bytes to a kept model's count for each array its count took as shared only because an edited object held it and that no edited object holds any longer, and charges a processed byte for each such array it asks about (`revise`). The count also includes the glyph names its Differences give, its Widths, a CIDToGIDMap's decoded bytes, and as it grows the glyphs it keeps, each Type 3 procedure it summarises and the ToUnicode text of each code read. A composite font's W and W2 lookups are built once for each identity serial of its key, each entry charged as it is built, and a TrueType program a model reads is decoded once for each identity serial of its key, its decoding charged; the cache keeps for the call, outside the count, the lookups each font last built and every program it decoded, so that only those charges bound them, though with `least-recently-used` retention a cache given a `programs` count takes each program it keeps through it as it decodes, each buffer the decode writes before it is allocated, and keeps it taken at its decoded length unless it is a view of a file held in memory, as it keeps the CMaps the resolver parses, which are charged as they are parsed. A model keeps no W or W2 array: when its descendant holds one directly, the model keeps a copy of the descendant without them, and a copy of the font dictionary when its direct DescendantFonts array holds that descendant first (`withoutMetricArrays`) (FontModel `written`), so that the arrays are held only by what holds the objects they are written in: the document's cache of parsed objects, its edited objects or a content stream's resources.
 * Measured on Node 26 with the document's cache of parsed objects off, the bytes a model holds for each byte counted were at most: 1.01 for a simple font with Type, Subtype and BaseFont, which counts 4,891 bytes, so 3,430 such fonts fit, 1.00 with one glyph kept and 0.90 with 256; 0.81 for one whose Encoding has 256 Differences beside 256 Widths, and 0.87 for 256 Differences names of 127 bytes; 1.04 for a font whose dictionary holds 100 names of 8 bytes the document does not share, 0.96 for 100 names of 200 bytes, and 0.97 and 0.96 for a dictionary of 100 such keys of 8 and of 200 bytes; 0.89 for a Type 0 font, 0.85 with 16,384 codes kept and a ToUnicode CMap, and 0.84 with the text of each code read; 0.77 for a Type 3 font with 256 procedures summarised, 0.89 for one of 32,769 CharProcs entries; 0.83 for a simple TrueType font and 0.89 for a CIDFontType2 font, each with its program read, which the cache's store holds at about 1.07 bytes for each byte of the program; 0.93 for Widths entries; and 1.00 for a font dictionary holding unread entries: arrays of up to 99,000 values, 10,000 entries and strings up to 1,000,000 bytes. Beside what it counts, a model with `least-recently-used` retention holds the ReadSet of the objects its reads decided it from, at most 336 bytes whatever it read and 96 bytes for one range, which the simple font's read gives, and its entry keeps the object revision of its last check and what it keeps of the value it was read from: measured on Node 26, these add about 140 bytes to a kept simple font whose set holds one range, 3 percent of its count, and about 370 to 400 bytes to a font whose set holds 16 ranges, 1.9 MiB in a cache full of such fonts. An entry keeps the value itself when the model holds it, a reference or a font dictionary written directly that the model keeps; for a direct font dictionary that the model keeps a copy of, it keeps a mark (`marks`) and the canonical form of the dictionary as written (`fontDictionaryForm`). A direct value that is not a dictionary has only a mark. A form takes a byte for each value's tag, 1 to 8 more for a number or reference, and each key, name and string with its length, so about 36 KiB within MAX_COMPARED_FONT_STEPS steps, 35,317 bytes for a Type 0 font whose descendant's W holds -1 and 3,900 real numbers, and at most 9 bytes for each further step. The bytes of the form are counted with the model that holds its dictionary copy, and each step past MAX_COMPARED_FONT_STEPS of the walk that writes it is charged a processed byte. The cache drops both with the model. A `whole-call` cache builds no forms. Of the values a form holds, the W and W2 values, which the count leaves out, take at most 9 bytes each for the about 132 processed bytes the parse of each is charged, and an edit that sets them is charged nothing. A cmap's index from glyph to characters, which only text matching builds, after the call, is not counted.
 * A model that grows past the bound drops other models, least recent first, and never itself, so the cache holds at most MAX_FONT_CACHE_BYTES plus its largest model, which the document's limits bound: at most MAX_CACHED_CODES glyphs, about 9 MiB; a CIDToGIDMap of at most `maxDecodedBytes`; the values of its dictionaries, each parsed object of at most `maxObjectValues` values; and in `extractText` the texts it reads, which are charged.
 * A model dropped while the content still draws with it from a graphics state, a saved one or one of an enclosing content stream empties the glyphs and texts it kept and from then on keeps a glyph for the string that shows it alone, making it again, at no charge, for each string, and builds and charges each text it reads again; it keeps the Type 3 procedure summaries it read, since reading a procedure again is charged, and grows uncounted only by a summary for each further glyph name it shows, at most one for each of its 256 codes. Graphics states hold such models through the content interpreter's selections, which keep them at most to MAX_HELD_FONT_BYTES counted beside the one dropped last and let the oldest go past that, so that the font is read again at its next use through this cache: the first time for each selection a `released` read, which charges no count (FontRead), within the content interpreter's credit of what the selection's Tf or gs charged (see `FontSelection`), and each later time a read as at Tf. A text clip keeps no model: its glyphs hold only what drawFont copies out of the model (DrawFont).
 * With `least-recently-used` retention a model records in a ReadSet the indirect objects whose reads decided it: each object its load and its later reads of Type 3 procedures and of its program dereference, one that resolves to null included, since an object added later can make the reference resolve, the objects its ToUnicode and Encoding entries name, whose CMaps the cache's CMapResolver reads, and the program streams its font descriptor names (FontFile, FontFile2 and FontFile3), noted at load without reading them, so that an edit of a program is seen whether or not the model read it, and, for a Type 0 font, its descendant's CIDSystemInfo and the Ordering that entry names, whose value the renderer asks fontProvider with, the Ordering noted at load without reading it when the CMap's own CIDSystemInfo gives the font's text. Every model of an identity records into one set: a model that shares the identity of the model it replaces takes the set that model recorded into, which the record kept, since an earlier model of the identity may have read glyph procedures or its program after its load, which decided what the identity gives, and since it takes the W and W2 lookups and the program tables the cache keeps for its key and serial, built from reads recorded there. A model of serial 0 loaded once the cache has forgotten a record holds every object number from its load instead, since the lookups and tables of its serial may have been built by a model whose set it cannot take; no other load meets lookups or tables of its serial. A model the cache dropped while the content still draws with it holds every number from when it takes program tables that a model of its serial with another identity decoded. Beside the kept models, only the records of dropped fonts hold a ReadSet, counted with each record; the stores of lookups and tables hold none.
 * A read of a kept font after an edit made during the call asks the document whether an edit since the font's last check changed one of those objects and charges a processed byte for each entry of the document's edit log it reads (EditedObjects `changedSince`), at most twice the objects changed since the document's last trailer edit or adoption, however few of them were edited since the check. For a font written directly in a resource dictionary, a read whose value is not the object the model was read from also compares the two, references by object number and generation without following them, since the model's reads recorded what they name. The comparison goes on past MAX_COMPARED_FONT_STEPS, charging the running operation a processed byte for each further step, so that the operation's limit refuses a comparison past its room. A font that keeps a form in place of the value compares the later value with it (`compareWithForm`), with the steps past the bound of the walk that writes the later form charged after it, which stops past the operation's room. Each kept font remembers every value that compared equal in a weak set, made at the first, which keeps nothing of the values, so further selections with any of those objects reuse the comparison, however the selections alternate between them. So an indirect font is read as the document holds it at the selection, and a direct font as the resources its content stream's scope resolved hold it: the page's, resolved at the start of the call, a form's at its Do, and a Type 3 glyph's from the Type 3 model drawing it. When an object changed or the value differs, the model is dropped without a record and the font loaded again from the value given, charged its count first as a dropped font read again is, with a new identity; otherwise the read returns the kept model. A read in a call with no edit compares one number. The check starts from the object revision before the load's first read, so that an edit a CMap provider makes during the load is seen at the next read.
 * A dropped font read again is loaded again, its counted bytes from when it was dropped charged to the running operation first while the cache keeps its record, unless the read is `released`; a first read charges only what loading charges. The cache counts each record at 592 bytes beside the characters of the font's key, 336 of them for the ReadSet it keeps, and before it adds a record it forgets the oldest records until the new one fits within MAX_DROPPED_RECORD_BYTES, about 6,850 records of keys of 20 characters. If the new record does not fit even alone, the cache charges its count without keeping it. A forgotten record's count is charged as it is forgotten, and a font whose record was forgotten is read again as a first read is, charged only what loading charges, and takes a new identity.
 * A font read again while its record is kept shares the identity and identity serial of the model it replaces, the W and W2 lookups that model built and the program it decoded when no edit was made since that model's last check and, for a font written directly in a resource dictionary, none in the call; its glyphs, widths and warnings are then those of the first load, and its next read after an edit made since that changed an object a model of the identity read, or its value for a font written directly, reads it again with a new identity. Otherwise it reads the objects as they are, as every read of an object does, while the CMaps it uses stay as first resolved, and takes a new identity. A font whose record was forgotten shares the lookups and the program of the models of its key while no edit was made in the call. FontModel `identity` and `identitySerial` give when a model's identity and serial change.
 */
export class FontCache {
  private readonly keeping: FontKeeping;
  private readonly whole: WholeCallFonts | undefined;
  /** The comparisons of direct font values the cache has made, counted so that the work, free up to MAX_COMPARED_FONT_STEPS steps each, can be observed. */
  readonly compared: DirectFontComparisons;

  constructor(
    source: FontSource & { readonly objects: EditedObjects },
    provider: CMapProvider | undefined,
    retention: FontRetention,
    diagnostics?: FontDiagnostics,
  );
  /** Only a `least-recently-used` cache is made with counts; a `whole-call` one takes what it keeps through the count `holdIn` attaches. */
  constructor(
    source: FontSource & { readonly objects: EditedObjects },
    provider: CMapProvider | undefined,
    retention: 'least-recently-used',
    diagnostics: FontDiagnostics,
    held: FontCacheHeld,
  );
  constructor(
    source: FontSource & { readonly objects: EditedObjects },
    provider: CMapProvider | undefined,
    retention: FontRetention,
    diagnostics: FontDiagnostics = 'all',
    held: FontCacheHeld = {},
  ) {
    const cmaps = new CMapResolver(source, provider);
    this.whole = retention === 'whole-call' ? new WholeCallFonts(source, cmaps, diagnostics) : undefined;
    this.keeping = this.whole ?? new BoundedFonts(source, cmaps, diagnostics, held);
    this.compared = this.keeping.compared;
  }

  /**
   * With `whole-call` retention, takes what each font loaded from now on counts, its W and W2 lookups included, through `count`, an elastic count of the call's held-bytes ledger, until the function returned is called, which gives it back; with `least-recently-used` retention, which takes through the counts the cache was made with, it takes nothing.
   * A model is taken at its load and as it grows, making the count's other elastic holders drop what they keep for it and then, past what they can give back, dropping the models read least recently, other than that one; a model that does not fit alone is refused and not kept. The ledger asks the cache to drop models for another holder through `dropHeld`. A model dropped is charged its count to the running operation as it is dropped, then emptied of what it kept for reuse, given to the drop listeners, and read again, charged what loading charges, at its next read.
   */
  holdIn(count: WholeCallCount): () => void {
    return this.whole?.holdIn(count) ?? (() => undefined);
  }

  /** With `whole-call` retention, drops the models read least recently until the count `holdIn` attached holds `bytes` fewer, as it counts them, or none, as `holdIn` says a drop goes. */
  dropHeld(bytes: number): void {
    this.whole?.dropHeld(bytes);
  }

  /**
   * Gives back what the cache took through the counts it was made with (FontCacheHeld `metrics`, `kept` and `programs`), which its maker calls when the call ends.
   * With `least-recently-used` retention it takes, for each successful load of a composite font that builds its W and W2 lookups, the bytes cidMetrics takes for them (ISO 32000-1:2008, 9.7.4.3), and keeps them taken until this is called, since a lookup the cache keeps for the font's identity, or one a dropped model the content still draws with holds, stays held for the call. While a load decodes a CIDToGIDMap stream it takes each buffer the decode writes before it is allocated, and keeps the decoded map taken until the cache takes the model's count, which includes the map, in its place; a load that fails gives back what it took. Through `kept` it takes what the kept models and the records of dropped fonts count, once a load or a model's growth has added to them and the models past MAX_FONT_CACHE_BYTES are dropped, so a load is counted once read, since what a load holds is known only as it reads. Through `programs` it takes each embedded TrueType program it decodes as it decodes, each buffer the decode writes before it is allocated, and keeps the decoded program taken until this is called, since its store of embedded tables keeps the program for the call. With `whole-call` retention it gives back what it took through the count `holdIn` attached.
   */
  releaseHeld(): void {
    this.keeping.releaseHeld();
  }

  /** Calls `listener` with each model the cache drops, and the bytes the model counted then, until the function returned is called. */
  onDrop(listener: FontDropListener): () => void {
    return this.keeping.onDrop(listener);
  }

  /** The model of the font `value` gives, kept under `key` (see `fontKey`). */
  font(value: PdfDirectObject, key: string, read: FontRead = 'selection'): FontModel {
    return this.keeping.font(value, key, read);
  }
}
