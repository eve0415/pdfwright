import type { Matrix } from '../content/matrix.ts';
import type { EditedObjects } from '../document/editedObjects.ts';
import type { Found } from '../document/loadedPage.ts';
import type { PageEntry } from '../document/pageTree.ts';
import type { HeldCount } from '../error/heldCount.ts';
import type { PdfDirectObject, PdfObject, PdfReference } from '../object/pdfObject.ts';
import type { CMap, CodespaceBudget } from './cmap/cmap.ts';
import type { CMapProblem } from './cmap/cmapProblems.ts';
import type { CMapResolver, CMapResult } from './cmap/cmapResolver.ts';
import type { UnicodeText } from './cmap/codeMappings.ts';
import type { CMapCode } from './cmap/mappingTable.ts';
import type { EncodingTable } from './encoding/simpleEncodings.ts';
import type {
  DescendantFont,
  FontEncodingSummary,
  FontGlyph,
  FontModel,
  FontString,
  FontSubtype,
  FontWarning,
  Rectangle,
  Type3Parts,
  VerticalExtent,
  VerticalMetrics,
} from './fontModel.ts';
import type { FontSource } from './fontValues.ts';
import type { ReadSet } from './readSet.ts';
import type { SimpleWidths } from './simpleFont.ts';
import type { Standard14Metrics } from './standard14.ts';
import type { CmapReading } from './trueType/cmapTable.ts';
import type { GlyphBoundsReading } from './trueType/glyphBounds.ts';
import type { ProcedureSummary } from './type3Procedures.ts';

import { sameBytes } from '../bytes/compareBytes.ts';
import { TakenCount } from '../error/heldCount.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { unreadable } from '../error/unreadable.ts';
import { decodedData } from '../filter/readStream.ts';
import { dictionaryOf, dottedReferenceKey, latin1, nameOf, numbersOf, presentValue } from '../object/objectValues.ts';
import { forEachEntry, nullEntriesOf, parsedDictionaryEntries, PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import { pdfName } from '../object/pdfObject.ts';
import { chargeItems, operationMemo } from '../operation/itemWork.ts';
import { currentMeter } from '../operation/operation.ts';

import { MAX_TO_UNICODE_UNITS } from './cmap/parseCMap.ts';
import { cidToGid, cidVertical, cidWidths, collectionOf, descendantOf } from './compositeFont.ts';
import { glyphNameText } from './encoding/glyphNames.ts';
import { isPredefinedEncodingName } from './encoding/simpleEncodings.ts';
import { ESTIMATED_EXTENT, capHeight, readDescriptor, verticalExtent } from './fontDescriptor.ts';
import { keepWrittenForm } from './fontValueComparison.ts';
import { withoutSubsetTag } from './fontValues.ts';
import { simpleGlyphNames, simpleWidths } from './simpleFont.ts';
import { standard14Metrics } from './standard14.ts';
import { readTrueTypeCmap } from './trueType/cmapTable.ts';
import { readTrueTypeGlyphBounds } from './trueType/glyphBounds.ts';
import { normalised, readProcedure } from './type3Procedures.ts';

const SUBTYPE = pdfName('Subtype').bytes;
const BASE_FONT = pdfName('BaseFont').bytes;
const ENCODING = pdfName('Encoding').bytes;
const TO_UNICODE = pdfName('ToUnicode').bytes;
const FONT_MATRIX = pdfName('FontMatrix').bytes;
const FONT_BBOX = pdfName('FontBBox').bytes;
const CHAR_PROCS = pdfName('CharProcs').bytes;
const RESOURCES = pdfName('Resources').bytes;
const FONT_FILE_2 = pdfName('FontFile2').bytes;
const PROGRAM_KEYS = [pdfName('FontFile').bytes, FONT_FILE_2, pdfName('FontFile3').bytes];
const BASE_ENCODING = pdfName('BaseEncoding').bytes;
const CMAP_NAME = pdfName('CMapName').bytes;
const WIDTH_ARRAY = pdfName('W').bytes;
const VERTICAL_ARRAY = pdfName('W2').bytes;
const DESCENDANT_FONTS = pdfName('DescendantFonts').bytes;
const CID_SYSTEM_INFO = pdfName('CIDSystemInfo').bytes;
const ORDERING = pdfName('Ordering').bytes;

// ISO 32000-1:2008, 9.2.4: glyph space units are 1/1000 of text space for every font type but Type 3, whose FontMatrix maps glyph space to text space.
const THOUSANDTH = [0.001, 0, 0, 0.001, 0, 0] as const satisfies Matrix;

// 9.10.2 names the character collections whose registry–ordering–UCS2 maps give text: "Adobe-GB1, Adobe-CNS1, Adobe-Japan1, or Adobe-Korea1".
const STANDARD_ORDERINGS = new Set(['GB1', 'CNS1', 'Japan1', 'Korea1']);

const latin1Bytes = (text: string): Uint8Array => Uint8Array.from(text, character => character.codePointAt(0) ?? 0);

const hex = (bytes: Uint8Array): string => [...bytes].map(byte => byte.toString(16).padStart(2, '0')).join('');

const codeBytes = (code: CMapCode): Uint8Array => {
  const bytes = new Uint8Array(code.length);
  let { value } = code;
  for (let index = code.length - 1; index >= 0; index--) {
    bytes[index] = value % 256;
    value = Math.floor(value / 256);
  }
  return bytes;
};

const subtypeOf = (name: string | undefined): FontSubtype =>
  name === 'Type0' || name === 'Type1' || name === 'MMType1' || name === 'TrueType' || name === 'Type3' ? name : 'other';

/**
 * The key a font is cached and reported under: `objectNumber.generation` for an indirect font; for a font dictionary written directly in a resource dictionary, `direct:` followed by the caller's name for the resource dictionary's owner and the resource name in hexadecimal.
 */
export const fontKey = (value: PdfDirectObject, owner: string, name: Uint8Array): string =>
  value.kind === 'reference' ? dottedReferenceKey(value) : `direct:${owner}:${hex(name)}`;

/**
 * The owner that names direct fonts in a page's resource dictionary (see `fontKey`): the dictionary's own reference, else the page or page tree node it is written in, as `inherited` in `document/loadedPage.ts` found it.
 */
export const pageResourcesOwner = (found: Found | undefined, page: PageEntry): string =>
  found?.value.kind === 'reference' ? dottedReferenceKey(found.value) : dottedReferenceKey(found?.from ?? page.reference);

/** The owner and name that key a direct font (see `fontKey`). */
export interface FontOwner {
  readonly owner: string;
  readonly name: Uint8Array;
}

const NO_NAME = new Uint8Array();

/**
 * The owner and name of a direct font in a resource dictionary's Font subdictionary: the nearest indirect object holding the font dictionary, the subdictionary itself when it is indirect or else the resource dictionary's owner, and the font's resource name.
 * Keying by the nearest indirect holder gives a font dictionary one key however many resource dictionaries share its holder.
 */
export const fontResourceOwner = (category: PdfDirectObject | undefined, owner: string, name: Uint8Array): FontOwner => ({
  owner: category?.kind === 'reference' ? dottedReferenceKey(category) : owner,
  name,
});

/**
 * The owner and name of a direct font in a graphics state parameter dictionary's Font entry (ISO 32000-1:2008, 8.4.5, Table 58): the parameter dictionary when it is indirect, which holds one font and so needs no name; else the ExtGState subdictionary when it is indirect, or the resource dictionary's owner, with the parameter dictionary's resource name.
 */
export const graphicsStateFontOwner = (
  { category, state }: { category: PdfDirectObject | undefined; state: PdfDirectObject | undefined },
  owner: string,
  name: Uint8Array,
): FontOwner => {
  if (state?.kind === 'reference') {
    return { owner: `${dottedReferenceKey(state)}:ExtGState`, name: NO_NAME };
  }
  return { owner: `${category?.kind === 'reference' ? dottedReferenceKey(category) : owner}:ExtGState`, name };
};

// The warnings of a CMap the font uses, read from the CMap's problems whenever the model's warnings are read, so that fonts sharing a CMap share what it keeps of its damage.
type CMapWarnings = () => Iterable<FontWarning>;

// A CMap's problems as the warnings of one font, each charged as it is read when `context` charges them (LoadContext `chargesCMapProblems`), so that every read of every font's warnings pays for the problems it walks.
function* cmapWarnings(context: LoadContext, problems: Iterable<CMapProblem>, warning: (problem: CMapProblem) => FontWarning): Generator<FontWarning> {
  for (const problem of problems) {
    const read = warning(problem);
    if (context.chargesCMapProblems) {
      currentMeter().charge(read.detail.length);
    }
    yield read;
  }
}

/** What one load reads with and reports to, from the FontCache that loads the font. */
export interface LoadContext {
  readonly source: FontSource;
  readonly cmaps: CMapResolver;
  readonly warnings: Array<FontWarning | CMapWarnings>;
  readonly includeToUnicodeWarnings: boolean;
  // Whether the load reads the ToUnicode CMap and the registry-ordering-UCS2 map, which a cache that reads glyph outlines alone skips (FontCache `glyph-outlines`).
  readonly unicodeMaps: 'read' | 'skip';
  // Whether reading the model's warnings charges one byte for each UTF-16 code unit of the warning each CMap problem it reads gives; renderPage's cache does not, since renderPage reads no ToUnicode problem and charges each Encoding CMap problem as the warning it reads it as.
  readonly chargesCMapProblems: boolean;
  // Reports bytes the model keeps, counted as the constants below describe (`FONT_BYTES`): at load, and as the model grows.
  readonly held: (bytes: number) => void;
  // Whether the cache reads the counts `held` reports; a whole-call cache does only under a held-bytes ledger, which can ask it to drop models, so that otherwise the load does not walk the dictionaries for them.
  readonly counts: boolean;
  // Whether the cache compares a font with the value it was read from, for which a direct font whose model keeps a copy of its dictionary keeps the canonical form of the dictionary as written; a whole-call cache, which reads no font again after an edit, does not.
  readonly compares: boolean;
  readonly sharesName: EditedObjects['sharesName'];
  // The name and key arrays the load counted as shared only because an edit held them, one for each place the model holds one, which the cache asks about again after a later edit (BoundedFonts `revise`).
  readonly sharedByEdits: Array<Uint8Array>;
  readonly residency: Residency;
  // The embedded tables of the fonts the cache has read, by font key and identity serial, each with the identity of the model that put it there, and this model's key there and identity.
  readonly tables: Map<string, StoredTables>;
  // The mark (FontModel `written`) the models of the cache share for each font dictionary written with its descendant holding a direct W or W2 array, of which they keep a copy (`withoutMetricArrays`).
  readonly origins: WeakMap<PdfDictionaryEntries, object>;
  readonly tablesKey: string;
  readonly identity: object;
  readonly metrics: MetricsSlot;
  // Takes the bytes of the W and W2 lookups the load builds as cidMetrics takes them, for a cache that counts what it holds; undefined counts nothing.
  readonly metricsHeld: HeldCount | undefined;
  // Takes each buffer a CIDToGIDMap stream's decode writes before it is allocated, as cidToGid takes them, and keeps the decoded map taken for the cache to give back once its count of the model, which includes the map, takes it; and what reading a Type 3 glyph procedure for its summary holds, given back once it is read; undefined counts nothing.
  readonly streamHeld: HeldCount | undefined;
  // Takes the decoded bytes of each embedded TrueType program the load decodes and the cache's store keeps for the call, for a cache that counts them; undefined counts nothing.
  readonly programsHeld: HeldCount | undefined;
  // The objects whose reads decide the model and the cache that records the model's later reads into them, undefined with `whole-call` retention.
  readonly recording: Recording | undefined;
}

/** Runs `read` on `args` with the dereferences of a FontCache's recording source recorded into `reads`. */
export interface ReadRecorder {
  recording<A extends ReadonlyArray<unknown>, T>(reads: ReadSet, read: (...args: A) => T, ...args: A): T;
}

/**
 * The ReadSet a model records the objects its reads decide it from into, and the cache that records them.
 * Those are each object its load and its later reads of Type 3 procedures and of its program dereference, one that resolves to null included, since an object added later can make the reference resolve; the objects its ToUnicode and Encoding entries name, whose CMaps the cache's CMapResolver reads; and the program streams its font descriptor names (FontFile, FontFile2 and FontFile3), noted at load without reading them, so that an edit of a program is seen whether or not the model read it.
 * For a Type 0 font they include its descendant's CIDSystemInfo and the Ordering that entry names, whose value the renderer asks fontProvider with, the Ordering noted at load without reading it when the CMap's own CIDSystemInfo gives the font's text.
 */
export interface Recording {
  readonly reads: ReadSet;
  readonly recorder: ReadRecorder;
}

/** The tables of an embedded TrueType program, each read through the source of the model that calls. */
export interface EmbeddedTables {
  readonly embeddedCmap: (source: FontSource) => CmapReading | undefined;
  readonly embeddedGlyphBounds: (source: FontSource) => GlyphBoundsReading | undefined;
}

/** Embedded tables in the cache's store, with the identity of the model that put them there, whose models share the ReadSet that records the reads that decode its program. */
export interface StoredTables {
  readonly tables: EmbeddedTables;
  readonly identity: object;
}

/** A CIDFont's widths from W and DW, and its writing mode 1 metrics from W2 and DW2. */
export interface CidMetrics {
  readonly widths: (cid: number) => number;
  readonly vertical: (cid: number, w0: number) => VerticalMetrics;
}

/** The W and W2 lookups the cache kept for the font from an earlier load of the same identity, if any, and those this load built, which the cache keeps once the load succeeds. */
export interface MetricsSlot {
  readonly kept: CidMetrics | undefined;
  built: CidMetrics | undefined;
}

/**
 * Whether the model's FontCache keeps it. When the cache drops the model it sets `kept` to false and calls each function in `onDrop`, which empties the glyphs and texts the model keeps for reuse.
 * A dropped model the content still draws with then keeps a glyph for the string that shows it alone, making it again, at no charge, for each string, and builds and charges each text it reads again.
 * It keeps the Type 3 procedure summaries it read, since reading a procedure again is charged, and grows uncounted only by a summary for each further glyph name it shows, at most one for each of its 256 codes.
 */
export interface Residency {
  kept: boolean;
  readonly onDrop: Array<() => void>;
}

/** The codes whose glyphs a composite font keeps for reuse; a code shown past them is split again at each string that shows it. */
export const MAX_CACHED_CODES: number = 16_384;

// A model's counted bytes are a fixed amount for its kind, 4,096 for a simple font and 2,048 for a Type 0 font, plus the direct values of the font dictionary, the descendant CIDFont except its W and W2 arrays, the CharProcs dictionary and a TrueType descriptor, each dictionary walked once without following references (`directBytes`).
// The count includes an indirect TrueType descriptor, of which the model keeps only the FontFile2 reference.
// A name value or dictionary key counts BYTES_OBJECT_BYTES and its length more when the document holds its byte array in neither its table of shared names, at most 4,096 names of at most 127 bytes in the order it first reads them, nor its edited objects (EditedObjects `sharesName`); BoundedFonts `revise` adds them once an edit stops holding an array.
// The count also includes the glyph names its Differences give, its Widths, a CIDToGIDMap's decoded bytes, and as it grows the glyphs it keeps, each Type 3 procedure it summarises and the ToUnicode text of each code read.
// The 8,192 bytes in which a cmap keeps the set of the glyphs it maps, which only text matching builds, after the call, are not counted.
//
// Measured on Node 26 with the document's cache of parsed objects off, where a model holds its dictionaries alone, the bytes a model holds for each byte counted were at most:
// - 1.01 for a simple font with Type, Subtype and BaseFont, which counts 4,891 bytes, so 3,430 such fonts fit in MAX_FONT_CACHE_BYTES, 1.00 with one glyph kept and 0.90 with 256;
// - 0.81 for a simple font whose Encoding has 256 Differences beside 256 Widths, and 0.87 for 256 Differences names of 127 bytes;
// - 1.04 for a font whose dictionary holds 100 names of 8 bytes the document does not share, 0.96 for 100 names of 200 bytes, and 0.97 and 0.96 for a dictionary of 100 such keys of 8 and of 200 bytes;
// - 0.89 for a Type 0 font, 0.85 with 16,384 codes kept and a ToUnicode CMap, and 0.84 with the text of each code read;
// - 0.77 for a Type 3 font with 256 procedures summarised, and 0.89 for one of 32,769 CharProcs entries;
// - 0.83 for a simple TrueType font and 0.89 for a CIDFontType2 font, each with its program read, which the cache's store holds at about 1.07 bytes for each byte of the program;
// - 0.93 for Widths entries;
// - 1.00 for a font dictionary holding unread entries: arrays of up to 99,000 values, 10,000 entries and strings up to 1,000,000 bytes.
const FONT_BYTES = 4096;
const COMPOSITE_FONT_BYTES = 2048;
const VALUE_BYTES = 72;
const CONTAINER_BYTES = 224;
export const BYTES_OBJECT_BYTES: number = 224;
const ENTRY_BYTES = 112;
const WIDTH_BYTES = 12;
const NAME_BYTES = 32;
const SIMPLE_GLYPH_BYTES = 448;
const GLYPH_STORE_BYTES = 256;
// A composite glyph's count also covers the layout in which V8 keeps a CompositeGlyph's fields in a property array apart from the object, which a process can reach depending on what it ran before: there each glyph held up to 587 bytes once its text was read, against up to 552 with its fields in the object.
const COMPOSITE_GLYPH_BYTES = 624;
const PROCEDURE_BYTES = 256;

/** The bytes a glyph a simple font makes for one string alone holds, counted through the `held` a split is given: SIMPLE_GLYPH_BYTES, which counts a kept glyph, and its entry in the string's own map of glyphs by code. */
export const STRING_SIMPLE_GLYPH_BYTES: number = SIMPLE_GLYPH_BYTES + 64;

/** The bytes a glyph a composite font makes for one string alone holds, counted through the `held` a split is given: COMPOSITE_GLYPH_BYTES, which counts a kept glyph, and its entry in the string's own map of glyphs by code, whose key is a string of the code's length and value. */
export const STRING_COMPOSITE_GLYPH_BYTES: number = COMPOSITE_GLYPH_BYTES + 96;

/** The bytes the map of glyphs one string alone keeps holds beside its entries, counted through the `held` a split is given when the string makes its first such glyph: GLYPH_STORE_BYTES. On Node 26 a glyph made for one string alone held at most about 430 bytes in a Type 3 font and 452 in a Type 0 font, its share of the map included. */
export const STRING_GLYPH_STORE_BYTES: number = GLYPH_STORE_BYTES;

// The bytes one split takes through `held` for the glyphs it makes for the string alone: given back at once if the split throws, else handed to the caller with the glyphs (FontString `held`).
class Taken {
  private readonly held: HeldCount;
  bytes = 0;

  constructor(held: HeldCount) {
    this.held = held;
  }

  take(bytes: number): void {
    this.held.reserve(bytes);
    this.bytes += bytes;
  }

  during<T>(split: () => T): T {
    try {
      return split();
    } catch (error: unknown) {
      this.held.release(this.bytes);
      this.bytes = 0;
      throw error;
    }
  }
}

// What the direct values under one dictionary count: their bytes, the name and key arrays counted as shared only because an edit holds them, one for each place, and the dictionaries among them, the root included.
interface DirectCount {
  readonly bytes: number;
  readonly sharedByEdits: ReadonlyArray<Uint8Array>;
  readonly dictionaries: ReadonlySet<PdfDictionaryEntries>;
}

// The entries and items a load walks for nothing of a dictionary other than its own, about as much work as the rest of the load: past them, each is charged as chargeItems charges it.
const FREE_ITEMS = 256;

// Counts the direct values under `root`, no reference followed, leaving out the entries of `skipped` with the given keys, and charges each entry and item it walks past the first `free`, before it walks the dictionary or array that holds it.
// A name value counts as a value alone and a key as an entry and its length when the document holds its byte array in its name table or edited objects.
// Every other name or key counts BYTES_OBJECT_BYTES and its length more. A null entry is stored and counted.
const countDirect = (
  context: LoadContext,
  root: PdfDictionaryEntries,
  skipped: { readonly entries: PdfDictionaryEntries | undefined; readonly keys: ReadonlyArray<Uint8Array> },
  free: number,
): DirectCount => {
  const dictionaries = new Set<PdfDictionaryEntries>();
  const sharedByEdits: Array<Uint8Array> = [];
  const pending: Array<PdfDirectObject> = [];
  let bytes = 0;
  let walked = 0;
  const walk = (count: number): void => {
    chargeItems(Math.max(0, walked + count - Math.max(walked, free)));
    walked += count;
  };
  const shared = (name: Uint8Array): boolean => {
    if (context.source.objects.store.sharesName(name)) {
      return true;
    }
    const held = context.sharesName(name);
    if (held) {
      sharedByEdits.push(name);
    }
    return held;
  };
  const enter = (entries: PdfDictionaryEntries): void => {
    if (dictionaries.has(entries)) {
      return;
    }
    dictionaries.add(entries);
    walk(entries.size + nullEntriesOf(entries));
    bytes += CONTAINER_BYTES + nullEntriesOf(entries) * (ENTRY_BYTES + VALUE_BYTES);
    // The stored keys, not copies, so that a key the document shares is seen to be shared.
    forEachEntry(entries, (key, value) => {
      if (entries !== skipped.entries || !skipped.keys.some(name => sameBytes(name, key))) {
        bytes += ENTRY_BYTES + key.length + (shared(key) ? 0 : BYTES_OBJECT_BYTES + key.length);
        pending.push(value);
      }
    });
  };
  enter(root);
  for (let value = pending.pop(); value !== undefined; value = pending.pop()) {
    bytes += VALUE_BYTES;
    if (value.kind === 'string' || value.kind === 'invalid' || (value.kind === 'name' && !shared(value.bytes))) {
      bytes += BYTES_OBJECT_BYTES + value.bytes.length;
    } else if (value.kind === 'array') {
      bytes += CONTAINER_BYTES;
      walk(value.items.length);
      for (const item of value.items) {
        pending.push(item);
      }
    } else if (value.kind === 'dictionary') {
      enter(value.entries);
    }
  }
  return { bytes, sharedByEdits, dictionaries };
};

// What a DirectCount kept for an operation holds: a slot of its set for each dictionary, and one of its array for each name.
const directCountBytes = ({ sharedByEdits, dictionaries }: DirectCount): number => 32 * dictionaries.size + 8 * sharedByEdits.length;

// The counts of the descendants, whose W and W2 are left out, and of the other dictionaries fonts name, each walked once for the operation however many fonts name it.
const descendantCounts = operationMemo(directCountBytes);
const namedCounts = operationMemo(directCountBytes);

// The bytes the direct values of a model's dictionaries count: its font dictionary, its descendant's without the W and W2 arrays, which are left out as the lookups built from them are (`withoutMetricArrays`), and those of `named`, a dictionary that lies in one before it counted with that one alone.
// The font dictionary is walked for each load, its size being that of what the load reads; any number of fonts can name the others.
const directBytes = (
  context: LoadContext,
  dictionary: PdfDictionaryEntries,
  descendant: PdfDictionaryEntries | undefined,
  named: ReadonlyArray<PdfDictionaryEntries | undefined>,
): number => {
  const skipped = { entries: descendant, keys: [WIDTH_ARRAY, VERTICAL_ARRAY] };
  const { objects } = context.source;
  const own = countDirect(context, dictionary, skipped, Number.POSITIVE_INFINITY);
  const counts = [own];
  const add = (entries: PdfDictionaryEntries | undefined, count: (entries: PdfDictionaryEntries) => DirectCount): void => {
    if (entries !== undefined && !counts.some(({ dictionaries }) => dictionaries.has(entries))) {
      counts.push(count(entries));
    }
  };
  add(descendant, entries => descendantCounts(entries, objects, () => countDirect(context, entries, skipped, FREE_ITEMS)));
  for (const root of named) {
    add(root, entries => namedCounts(entries, objects, () => countDirect(context, entries, { entries: undefined, keys: [] }, FREE_ITEMS)));
  }
  let bytes = 0;
  for (const count of counts) {
    bytes += count.bytes;
    // Each load keeps its own list of these arrays. Those of a dictionary other fonts can name are charged a processed byte each past the first FREE_ITEMS, as a revision of the counts charges asking about each.
    currentMeter().charge(count === own ? 0 : Math.max(0, count.sharedByEdits.length - FREE_ITEMS));
    for (const name of count.sharedByEdits) {
      context.sharedByEdits.push(name);
    }
  }
  return bytes;
};

// Runs a read a model makes after its load with the objects it dereferences recorded into the model's ReadSet.
const laterWith = <T>(recording: Recording | undefined, read: () => T): T =>
  recording === undefined ? read() : recording.recorder.recording(recording.reads, read);

interface Loaded {
  readonly key: string;
  readonly reference: PdfReference | undefined;
  readonly dictionary: PdfDictionaryEntries;
  readonly subtype: FontSubtype;
  readonly baseFont: Uint8Array | undefined;
  readonly toUnicode: CMap | undefined;
  readonly toUnicodeState: FontModel['toUnicode'];
}

// ISO 32000-1:2008, 9.10.3: a ToUnicode CMap is a stream; any other value is not defined there and reads as unreadable.
const readToUnicode = (context: LoadContext, dictionary: PdfDictionaryEntries): Pick<Loaded, 'toUnicode' | 'toUnicodeState'> => {
  const value = dictionary.get(TO_UNICODE);
  if (value === undefined || context.unicodeMaps === 'skip') {
    return { toUnicode: undefined, toUnicodeState: 'absent' };
  }
  // The resolver reads the CMap through the document, not through this font's source, and keeps it as first parsed; the stream's own object is what an edit that replaces it with another kind of value changes.
  if (value.kind === 'reference') {
    context.recording?.reads.add(value.objectNumber);
  }
  const result = context.cmaps.stream(value);
  if (result.kind !== 'cmap' && presentValue(context.source.objects.deref(value)) === undefined) {
    return { toUnicode: undefined, toUnicodeState: 'absent' };
  }
  const loaded: Pick<Loaded, 'toUnicode' | 'toUnicodeState'> =
    result.kind === 'cmap' ? { toUnicode: result.cmap, toUnicodeState: 'present' } : { toUnicode: undefined, toUnicodeState: 'unreadable' };
  if (!context.includeToUnicodeWarnings) {
    return loaded;
  }
  if (result.kind !== 'cmap') {
    context.warnings.push({
      code: 'to-unicode-unreadable',
      detail: result.kind === 'unreadable' ? result.reason : `the CMap ${result.name} is not available`,
    });
    return loaded;
  }
  const { cmap, problems } = result;
  if (!problems.empty) {
    context.warnings.push(() =>
      cmapWarnings(context, problems, problem => ({
        code: problem.kind === 'range-overflow' ? 'to-unicode-range-overflow' : 'to-unicode-unreadable',
        detail: problem.detail,
      })),
    );
  }
  const { truncated } = cmap;
  if (truncated > 0) {
    context.warnings.push({
      code: 'to-unicode-unreadable',
      detail: `${String(truncated)} ${truncated === 1 ? 'destination is' : 'destinations are'} longer than ${String(MAX_TO_UNICODE_UNITS)} code units and cut to ${truncated === 1 ? 'its' : 'their'} first ${String(MAX_TO_UNICODE_UNITS)}`,
    });
  }
  return loaded;
};

const fontMatrixOf = (context: LoadContext, dictionary: PdfDictionaryEntries): Matrix => {
  const [a, b, c, d, e, f] = numbersOf(context.source, dictionary.get(FONT_MATRIX), 6) ?? [];
  const complete = a !== undefined && b !== undefined && c !== undefined && d !== undefined && e !== undefined && f !== undefined;
  if (complete) {
    return [a, b, c, d, e, f];
  }
  context.warnings.push({ code: 'font-unreadable', detail: 'the Type 3 FontMatrix is not an array of six numbers' });
  return THOUSANDTH;
};

// Table 112, FontBBox: "If all four elements of the rectangle are zero, a conforming reader shall make no assumptions about glyph sizes based on the font bounding box."
const fontBBoxOf = (context: LoadContext, dictionary: PdfDictionaryEntries): Rectangle | undefined => {
  const [x1, y1, x2, y2] = numbersOf(context.source, dictionary.get(FONT_BBOX), 4) ?? [];
  const complete = x1 !== undefined && y1 !== undefined && x2 !== undefined && y2 !== undefined;
  return complete && [x1, y1, x2, y2].some(value => value !== 0) ? normalised([x1, y1, x2, y2]) : undefined;
};

const standardWidths = (metrics: Standard14Metrics | undefined, names: EncodingTable): SimpleWidths => {
  if (metrics === undefined) {
    return undefined;
  }
  return {
    width: code => {
      const name = names[code];
      return name === undefined ? undefined : metrics.width(name);
    },
    entries: 0,
    problems: [],
    widest: 0,
  };
};

// A standard 14 font without a descriptor takes its vertical extent from the FontBBox of its bundled metrics.
const extentWithMetrics = (extent: VerticalExtent, metrics: Standard14Metrics | undefined): VerticalExtent =>
  extent.estimated && metrics !== undefined ? { descent: metrics.bbox[1], ascent: metrics.bbox[3], estimated: false } : extent;

// The processed bytes reading one code's ToUnicode text charges: 2 for each UTF-16 code unit of the text and 96 for the string's headers and the entry that keeps it.
// Measured in Node 26 over 8,192 to 65,536 distinct codes of one bfrange, and over 16,384 codes mapped one bfchar each or by bfranges of two codes, a text of one two-byte code unit held at most 84 bytes with its entry and a text of 512, flattened or not, at most 1,113 bytes: at most 0.86 and 0.99 bytes held for each byte charged.
const TEXT_UNIT_BYTES = 2;
const TEXT_ENTRY_BYTES = 96;
const MISS_BYTES = 80;

// The length of a simple font's codes, single bytes (ISO 32000-1:2008, 9.6.1), as CMap `codeLengths` gives lengths.
const SINGLE_BYTE = 1;

// The lengths in bytes that `lengths`, as CMap `codeLengths` gives them, holds.
const byteLengths = (lengths: number): ReadonlyArray<number> => [1, 2, 3, 4].filter(length => (lengths & (1 << (length - 1))) !== 0);

// The text a ToUnicode CMap maps a code to. ISO 32000-1:2008, 9.10.3 has the CMap map the font's codes, and codes of different lengths are different codes (9.7.6.2), but some producers write the 1-byte codes of a simple font as 2-byte codes, or the reverse, and other readers look a code up by its value alone. So where the CMap maps no code of the code's length, a code of another length with the same value, the shortest first, gives the text.
const unicodeTextOf = (cmap: CMap, { code, bytes }: FontGlyph): UnicodeText | undefined => {
  if (cmap.unicodeLengths === 0 || (cmap.unicodeLengths & (1 << (bytes.length - 1))) !== 0) {
    return cmap.unicodeText({ value: code, length: bytes.length });
  }
  for (const length of byteLengths(cmap.unicodeLengths)) {
    const text = cmap.unicodeText({ value: code, length });
    if (text !== undefined) {
      return text;
    }
  }
  return undefined;
};

// Warns of a ToUnicode CMap that maps codes, but none of a length the font's codes have, so that every text it gives is found by value alone (`unicodeTextOf`).
const checkToUnicodeLengths = (context: LoadContext, cmap: CMap | undefined, codeLengths: number): void => {
  const mapped = cmap?.unicodeLengths ?? 0;
  if (!context.includeToUnicodeWarnings || mapped === 0 || codeLengths === 0 || (mapped & codeLengths) !== 0) {
    return;
  }
  context.warnings.push({
    code: 'to-unicode-unreadable',
    detail: `the CMap maps codes of length ${byteLengths(mapped).join(' or ')} and the font's codes have length ${byteLengths(codeLengths).join(' or ')}, so they are matched by value`,
  });
};

// Each distinct code's ToUnicode text, charged when first asked for and built then from a string destination. While the model is kept, the text is kept with it and reported to `held` at the bytes it was charged; a code the CMap does not map is kept as null, uncharged, and reported at MISS_BYTES: measured in Node 26 over 1,000 to 1,000,000 distinct codes of one to four bytes, such an entry held at most 73 bytes. Once the model is dropped, the texts are emptied and each read builds and charges its text again.
const toUnicodeTextOf = (context: LoadContext, cmap: CMap | undefined): FontModel['toUnicodeText'] => {
  const kept = new Map<number, string | null>();
  context.residency.onDrop.push(() => {
    kept.clear();
  });
  return glyph => {
    if (cmap === undefined) {
      return undefined;
    }
    // Codes of different lengths are different codes (9.7.6.2), so the key carries the length, 1 to 4, below the value.
    const key = glyph.code * 4 + glyph.bytes.length - 1;
    const found = kept.get(key);
    if (found !== undefined) {
      return found ?? undefined;
    }
    const mapped = unicodeTextOf(cmap, glyph);
    if (mapped === undefined) {
      if (context.residency.kept) {
        kept.set(key, null);
        context.held(MISS_BYTES);
      }
      return undefined;
    }
    const charge = TEXT_UNIT_BYTES * mapped.units + TEXT_ENTRY_BYTES;
    currentMeter().charge(charge);
    const text = mapped.text();
    if (context.residency.kept) {
      kept.set(key, text);
      context.held(charge);
    }
    return text;
  };
};

// A value computed on the first call, from the source of that call, and kept.
const onceFrom = <T>(compute: (source: FontSource) => T): ((source: FontSource) => T) => {
  let kept: { readonly value: T } | undefined;
  return source => {
    kept ??= { value: compute(source) };
    return kept.value;
  };
};

// Table 122, FontFile2: "(Optional; PDF 1.1) A stream containing a TrueType font program". The program is decoded once, on the first call that reads it, through the source of the model that calls, and each table is read once. `fontFile` is the descriptor's FontFile2 entry when it is a reference: a stream is always an indirect object (7.3.8.1), so a direct entry names no program.
// The decode takes through `held`, before each is allocated, every buffer it writes as decodedData takes them, so that a program past the room left is refused before its bytes are, and the decoded program, kept for the call, stays taken at its length; unfiltered data already in one array is taken at its length unless it is a view of a file held in memory. A refusal, or a program that cannot be decoded, keeps nothing, so the next read decodes it again.
const readEmbeddedTables = (fontFile: PdfReference | undefined, held: HeldCount | undefined): EmbeddedTables => {
  const program = onceFrom((source): Uint8Array | string | undefined => {
    const stream = source.objects.deref(fontFile);
    if (stream?.kind !== 'stream') {
      return undefined;
    }
    if (held === undefined) {
      return decodedData(source, stream);
    }
    const taken = new TakenCount(held);
    let data: Uint8Array | string;
    try {
      data = decodedData(source, stream, taken);
    } catch (error) {
      taken.release(taken.bytes);
      throw error;
    }
    if (typeof data === 'string') {
      taken.release(taken.bytes);
      return data;
    }
    const bytes = source.objects.store.source;
    if (taken.bytes === 0 && !(bytes.pages === undefined && bytes.holds(data))) {
      taken.reserve(data.byteLength);
    }
    return data;
  });
  return {
    embeddedCmap: onceFrom((source): CmapReading | undefined => {
      const data = program(source);
      if (data === undefined) {
        return undefined;
      }
      return typeof data === 'string' ? { kind: 'unreadable', reason: data } : readTrueTypeCmap(data);
    }),
    embeddedGlyphBounds: onceFrom((source): GlyphBoundsReading | undefined => {
      const data = program(source);
      if (data === undefined) {
        return undefined;
      }
      return typeof data === 'string' ? { kind: 'unreadable', reason: data } : readTrueTypeGlyphBounds(data);
    }),
  };
};

const NO_TABLES: Pick<FontModel, 'embeddedCmap' | 'embeddedGlyphBounds'> = { embeddedCmap: () => undefined, embeddedGlyphBounds: () => undefined };

// The tables of the program `descriptor` embeds, taken from the cache's store, where they are put on the first read of either, so that a model of the same identity read again after its cache dropped it decodes nothing again. A program is charged its decode, once for each identity serial of a key, and the store counts its programs only through the load's `programsHeld`.
// The functions keep the descriptor's FontFile2 reference and what finding the tables in the store and recording the reads need, not the descriptor or the load's context, so that what reads a model's tables after its cache dropped it, such as extractText's list of shown fonts, keeps no dictionary of the font.
const embeddedTablesOf = (context: LoadContext, descriptor?: PdfDictionaryEntries): Pick<FontModel, 'embeddedCmap' | 'embeddedGlyphBounds'> => {
  if (descriptor === undefined) {
    return NO_TABLES;
  }
  const entry = descriptor.get(FONT_FILE_2);
  const fontFile = entry?.kind === 'reference' ? entry : undefined;
  const { source, tables: store, tablesKey, identity, recording, programsHeld } = context;
  const tables = onceFrom((): EmbeddedTables => {
    const stored = store.get(tablesKey);
    if (stored === undefined) {
      const read = readEmbeddedTables(fontFile, programsHeld);
      store.set(tablesKey, { tables: read, identity });
      return read;
    }
    // A model of another identity with the same serial, which only serial 0 can have once the cache forgot a record, decoded the program from objects this model's reads did not record, so this model's set holds every number from now on. That other model holds every number from its load already; this reaches a model the cache dropped while the content still draws with it, whose set `extractText` may keep for the key it showed first. A model of the same identity shares the set that recorded the decode.
    if (stored.identity !== identity) {
      recording?.reads.everything();
    }
    return stored.tables;
  });
  return {
    embeddedCmap: () => laterWith(recording, () => tables(source).embeddedCmap(source)),
    embeddedGlyphBounds: () => laterWith(recording, () => tables(source).embeddedGlyphBounds(source)),
  };
};

// ISO 32000-1:2008, Table 111, Encoding: "a name or dictionary"; Table 114 gives the dictionary's BaseEncoding and Differences.
// A name other than the three predefined encodings is `other`, StandardEncoding included: Annex D, Table D.1, "Conforming readers shall not have a predefined encoding named StandardEncoding".
const simpleEncoding = (source: FontSource, value: PdfDirectObject | undefined, differences: number): FontEncodingSummary => {
  const encoding = presentValue(source.objects.deref(value));
  if (encoding === undefined) {
    return { kind: 'font-program' };
  }
  if (encoding.kind === 'name') {
    const text = latin1(encoding.bytes);
    const name = isPredefinedEncodingName(text) ? text : 'other';
    return { kind: 'named', name, bytes: encoding.bytes };
  }
  if (encoding.kind !== 'dictionary') {
    return { kind: 'unreadable', reason: 'the Encoding entry is not a name or a dictionary' };
  }
  const base = source.objects.deref(encoding.entries.get(BASE_ENCODING));
  return { kind: 'differences', base: base?.kind === 'name' ? base.bytes : undefined, differences };
};

// ISO 32000-1:2008, 9.8.1, Table 122: FontFile, FontFile2 and FontFile3 name the stream of the font's program. The number of each that is a reference goes into the model's ReadSet at load, neither dereferenced nor decoded, so that an edit of the program is seen whether or not the model read it before the edit.
const noteProgram = (context: LoadContext, descriptor: PdfDictionaryEntries | undefined): void => {
  for (const key of PROGRAM_KEYS) {
    const entry = descriptor?.get(key);
    if (entry?.kind === 'reference') {
      context.recording?.reads.add(entry.objectNumber);
    }
  }
};

// The parts of a model its subtype decides, and the font descriptor its embedded tables keep.
interface ModelParts {
  readonly parts: Omit<
    FontModel,
    keyof Loaded | 'toUnicode' | 'toUnicodeText' | 'warnings' | 'identity' | 'identitySerial' | 'reads' | 'loadRevision' | 'written'
  >;
  readonly descriptor: PdfDictionaryEntries | undefined;
  /** The lengths of the codes the font's strings split into, as CMap `codeLengths` gives them, 0 when its Encoding CMap is not available. */
  readonly codeLengths: number;
}

const simpleModel = (context: LoadContext, loaded: Loaded): ModelParts => {
  const { source } = context;
  const { dictionary, subtype } = loaded;
  const descriptor = readDescriptor(source, dictionary);
  noteProgram(context, descriptor.dictionary);
  const input = { source, font: dictionary, subtype, descriptor };
  const { names, encoding, differences, glyphIndexNames, kept: keptNames, problems } = simpleGlyphNames(input);
  context.held(keptNames.names * NAME_BYTES + keptNames.characters);
  for (const detail of problems) {
    context.warnings.push({ code: 'font-unreadable', detail });
  }
  // Table 111 exempts the standard 14 fonts from Widths, and their widths then come from the bundled AFM metrics by glyph name; a Widths array, when present, is used as it is, and the metrics fill in what is damaged in it.
  const standard = subtype === 'Type1' && loaded.baseFont !== undefined ? standard14Metrics(latin1(loaded.baseFont)) : undefined;
  const metricWidths = standardWidths(standard, names);
  const widths = simpleWidths(input, metricWidths?.width) ?? metricWidths;
  for (const detail of widths?.problems ?? ['the font has no Widths array that holds a number']) {
    context.warnings.push({ code: 'widths-unknown', detail });
  }
  context.held((widths?.entries ?? 0) * WIDTH_BYTES);
  const glyphMatrix = subtype === 'Type3' ? fontMatrixOf(context, dictionary) : THOUSANDTH;
  const charProcs = dictionaryOf(source.objects.deref(dictionary.get(CHAR_PROCS)));
  const type3: Type3Parts | undefined =
    subtype === 'Type3'
      ? {
          charProcs,
          resources: dictionary.get(RESOURCES),
          // The shape of the Type 3 fonts Chromium prints, whose glyph `g0` is taken to be the source font's .notdef glyph as a house rule, since the file does not say so: a FontDescriptor, and every Differences name `g` followed by uppercase hexadecimal digits, the source font's glyph index.
          chromium: glyphIndexNames && descriptor.dictionary !== undefined,
          fontBBox: fontBBoxOf(context, dictionary),
          widest: Math.abs((widths?.widest ?? 0) * glyphMatrix[0]),
        }
      : undefined;
  const fontName = loaded.baseFont === undefined ? undefined : withoutSubsetTag(latin1(loaded.baseFont));
  const procedures = new Map<string, ProcedureSummary | undefined>();
  // A Type 3 glyph's procedure, read once per name; undefined when the name has none. 9.6.5: "If the name is not present as a key in CharProcs, no glyph shall be painted".
  const procedureOf = (name: string): ProcedureSummary | undefined => {
    if (!procedures.has(name)) {
      const summary = laterWith(context.recording, () => {
        const procedure = source.objects.deref(charProcs?.get(latin1Bytes(name)));
        return procedure?.kind === 'stream' ? readProcedure(source, procedure, context.streamHeld) : undefined;
      });
      procedures.set(name, summary);
      context.held(PROCEDURE_BYTES);
    }
    return procedures.get(name);
  };
  const glyphOf = (code: number): FontGlyph => {
    const name = names[code];
    const summary = type3 === undefined || name === undefined ? undefined : procedureOf(name);
    const missing = type3 !== undefined && (summary === undefined || (type3.chromium && name === 'g0'));
    const width = widths?.width(code);
    return {
      bytes: Uint8Array.of(code),
      code,
      valid: true,
      cid: undefined,
      gid: undefined,
      glyphName: name,
      notdef: name === '.notdef' || missing,
      empty: summary?.paints === false,
      type3Box: summary?.box,
      encodingText: name === undefined ? undefined : glyphNameText(name, fontName),
      // Table 112: Type 3 widths "shall be interpreted in glyph space as specified by FontMatrix"; "If FontMatrix specifies a rotation, only the horizontal component of the transformed width shall be used."
      width: width === undefined ? undefined : width * glyphMatrix[0],
      vertical: undefined,
      wordSpace: code === 32,
      cmapUnavailable: undefined,
    };
  };
  // A map rather than an array indexed by code, whose storage would follow the highest code shown rather than the glyphs kept, made when the first glyph is kept.
  let glyphs: Map<number, FontGlyph> | undefined;
  context.residency.onDrop.push(() => {
    glyphs = undefined;
  });
  // A glyph made for the string alone, outside `glyphs`, is taken through `taken` before it is made.
  const glyphFor = (store: Map<number, FontGlyph>, code: number, taken: Taken | undefined): FontGlyph => {
    let glyph = store.get(code);
    if (glyph === undefined) {
      if (store === glyphs) {
        glyph = glyphOf(code);
        context.held(SIMPLE_GLYPH_BYTES);
      } else {
        taken?.take(store.size === 0 ? STRING_GLYPH_STORE_BYTES + STRING_SIMPLE_GLYPH_BYTES : STRING_SIMPLE_GLYPH_BYTES);
        glyph = glyphOf(code);
      }
      store.set(code, glyph);
    }
    return glyph;
  };
  const kept = subtype === 'TrueType' ? descriptor.dictionary : undefined;
  return {
    descriptor: kept,
    codeLengths: SINGLE_BYTE,
    parts: {
      descendant: undefined,
      encoding: simpleEncoding(source, dictionary.get(ENCODING), differences),
      glyphEncoding: encoding,
      writingMode: 0,
      glyphMatrix,
      verticalExtent: extentWithMetrics(verticalExtent(source, descriptor.dictionary, subtype === 'Type3' ? dictionary.get(FONT_BBOX) : undefined), standard),
      capHeight: capHeight(source, descriptor.dictionary),
      collectionMap: undefined,
      type3,
      ...embeddedTablesOf(context, kept),
      glyphs: (string, maxGlyphs, _codespace, held): FontString => {
        if (string.length > maxGlyphs) {
          throw new ResourceLimitError('max-glyphs', `the shown string exceeds its remaining glyph budget (${String(maxGlyphs)})`);
        }
        let store = context.residency.kept ? glyphs : new Map<number, FontGlyph>();
        if (store === undefined) {
          store = new Map();
          glyphs = store;
          context.held(GLYPH_STORE_BYTES);
        }
        const taken = held === undefined || store === glyphs ? undefined : new Taken(held);
        const shown =
          taken === undefined
            ? [...string].map(code => glyphFor(store, code, undefined))
            : taken.during(() => [...string].map(code => glyphFor(store, code, taken)));
        return { kind: 'glyphs', glyphs: shown, held: taken?.bytes ?? 0 };
      },
    },
  };
};

const cmapProblems = (context: LoadContext, result: CMapResult): void => {
  if (result.kind === 'cmap') {
    const { cmap, problems } = result;
    if (!problems.empty) {
      context.warnings.push(() => cmapWarnings(context, problems, problem => ({ code: 'font-unreadable', detail: `the Encoding CMap: ${problem.detail}` })));
    }
    const { unavailableParent } = cmap;
    if (unavailableParent !== undefined) {
      context.warnings.push({ code: 'cmap-unavailable', detail: `the predefined CMap ${unavailableParent} that the Encoding CMap uses is not available` });
    }
  } else if (result.kind === 'unavailable') {
    context.warnings.push({ code: 'cmap-unavailable', detail: `the predefined CMap ${result.name} is not available` });
  } else {
    context.warnings.push({ code: 'font-unreadable', detail: `the Encoding CMap cannot be read: ${result.reason}` });
  }
};

// 9.7.5.2, NOTE 1: "CMaps whose names end in H specify horizontal writing mode; those ending in V specify vertical writing mode."
const writingModeOf = (result: CMapResult, name: string | undefined): 0 | 1 => {
  if (result.kind === 'cmap') {
    return result.cmap.writingMode;
  }
  return name?.endsWith('V') === true ? 1 : 0;
};

interface CollectionSources {
  readonly result: CMapResult;
  readonly encodingName: string | undefined;
  readonly descendant: DescendantFont | undefined;
}

// ISO 32000-1:2008, 9.7.4.1, Table 117: the descendant's CIDSystemInfo entry, whose Ordering (9.7.3, Table 116) the renderer asks fontProvider with, also when the CMap's own CIDSystemInfo gives the font's text. The entry is read and its Ordering's number goes into the model's ReadSet at load, the Ordering not read, so that an edit of either is an edit of the font.
const noteOrdering = (context: LoadContext, descendant: DescendantFont | undefined): void => {
  let info: PdfObject | undefined;
  try {
    info = context.source.objects.deref(descendant?.dictionary.get(CID_SYSTEM_INFO));
  } catch (error: unknown) {
    // Nothing the model holds is read from the entry; the renderer reads it again when it asks, and asks without an Ordering when the entry cannot be read.
    if (!unreadable(error)) {
      throw error;
    }
  }
  const ordering = info?.kind === 'dictionary' ? info.entries.get(ORDERING) : undefined;
  if (ordering?.kind === 'reference') {
    context.recording?.reads.add(ordering.objectNumber);
  }
};

// 9.10.2: a predefined CMap other than Identity-H and Identity-V, or a descendant in one of the four Adobe collections, gives text through "registry–ordering–UCS2", with the registry and ordering "used by the font’s CMap".
const collectionMapName = (context: LoadContext, { result, encodingName, descendant }: CollectionSources): string | undefined => {
  const predefined = encodingName !== undefined && encodingName !== 'Identity-H' && encodingName !== 'Identity-V';
  const info = result.kind === 'cmap' && predefined ? result.cmap.cidSystemInfo : undefined;
  if (info?.registry !== undefined && info.ordering !== undefined) {
    noteOrdering(context, descendant);
    return `${latin1(info.registry)}-${latin1(info.ordering)}-UCS2`;
  }
  const described = collectionOf(context.source, descendant?.dictionary);
  if (described === undefined || !(predefined || (described.registry === 'Adobe' && STANDARD_ORDERINGS.has(described.ordering)))) {
    return undefined;
  }
  return `${described.registry}-${described.ordering}-UCS2`;
};

interface CompositeParts {
  readonly cmap: CMap;
  readonly widths: ((cid: number) => number) | undefined;
  readonly vertical: ((cid: number, w0: number) => VerticalMetrics) | undefined;
  readonly gids: ((cid: number) => number) | undefined;
  readonly ucs2: CMap | undefined;
}

// A code whose CID depends on a usecmap CMap no provider supplied has no known CID: one the CMap here does not map, or one outside its codespace ranges, which may lie in the other CMap's. 9.7.6.3: an invalid code takes "a substitute glyph …as just described", its notdef mapping or CID 0.
const cidOf = (cmap: CMap, code: CMapCode, valid: boolean): number | undefined => {
  if (!valid) {
    return cmap.unavailableParent === undefined ? (cmap.notdef(code) ?? 0) : undefined;
  }
  const mapped = cmap.mapped(code) ?? cmap.notdef(code);
  // 9.7.6.3: "If the CMap does not contain either a character mapping or a notdef mapping for the code, descendant 0 shall be selected and the glyph for CID 0 shall be substituted".
  if (mapped === undefined && cmap.unavailableParent !== undefined) {
    return undefined;
  }
  return mapped ?? 0;
};

// A composite font's glyph. The text a collection map gives its CID (9.10.2) is built when first read, which rendering never does, and kept with the glyph; until then the glyph holds the map, not the font's other parts.
// The getter is on the prototype, so that every glyph has the same fields in the same order: an accessor of each glyph's own took about 2.3 times the bytes COMPOSITE_GLYPH_BYTES counts.
class CompositeGlyph implements FontGlyph {
  readonly bytes: Uint8Array;
  readonly code: number;
  readonly valid: boolean;
  readonly cid: number | undefined;
  readonly gid: number | undefined;
  readonly glyphName: undefined = undefined;
  readonly type3Box: undefined = undefined;
  readonly notdef: boolean;
  readonly empty: boolean = false;
  readonly width: number | undefined;
  readonly vertical: VerticalMetrics | undefined;
  readonly wordSpace: boolean;
  readonly cmapUnavailable: string | undefined;
  // The collection map until the text is read, then the text.
  #text: CMap | string | undefined;

  constructor(parts: CompositeParts, code: CMapCode, valid: boolean) {
    const cid = cidOf(parts.cmap, code, valid);
    const gid = cid === undefined ? undefined : parts.gids?.(cid);
    const width = cid === undefined ? undefined : parts.widths?.(cid);
    const vertical = cid === undefined || width === undefined ? undefined : parts.vertical?.(cid, width);
    this.bytes = codeBytes(code);
    this.code = code.value;
    this.valid = valid;
    this.cid = cid;
    this.gid = gid;
    // 9.7.6.3: "the glyph for CID 0 (which shall be present)" is the substitute; in a CIDFontType2 font glyph index 0 is the TrueType .notdef glyph.
    this.notdef = cid === 0 || gid === 0;
    this.width = width === undefined ? undefined : width / 1000;
    this.vertical = vertical === undefined ? undefined : { w1: vertical.w1 / 1000, vx: vertical.vx / 1000, vy: vertical.vy / 1000 };
    // 9.3.3: word spacing applies to code 32 in "a composite font that defines code 32 as a single-byte code".
    this.wordSpace = code.length === 1 && code.value === 32;
    this.cmapUnavailable = cid === undefined ? parts.cmap.unavailableParent : undefined;
    this.#text = cid === undefined ? undefined : parts.ucs2;
  }

  get encodingText(): string | undefined {
    if (typeof this.#text === 'object') {
      this.#text = this.cid === undefined ? undefined : this.#text.unicode({ value: this.cid, length: 2 });
    }
    return this.#text;
  }
}

// A glyph is kept in `cache` for reuse while the model is kept and the cache holds fewer than MAX_CACHED_CODES codes, each reported to `held`; otherwise a glyph is kept for the string alone, taken through `taken` before it is made.
const splitComposite = (
  parts: CompositeParts,
  { cache, held, residency }: { readonly cache: Map<string, FontGlyph>; readonly held: (bytes: number) => void; readonly residency: Residency },
  input: { readonly string: Uint8Array; readonly codespace: CodespaceBudget; readonly maxGlyphs: number },
  taken: Taken | undefined,
): Array<FontGlyph> => {
  const { string, codespace, maxGlyphs } = input;
  const shown: Array<FontGlyph> = [];
  let uncached: Map<string, FontGlyph> | undefined;
  for (let offset = 0; offset < string.length;) {
    if (shown.length >= maxGlyphs) {
      throw new ResourceLimitError('max-glyphs', `the shown string exceeds its remaining glyph budget (${String(maxGlyphs)})`);
    }
    const { code, valid } = parts.cmap.read(string, offset, codespace);
    const key = `${valid ? '' : '!'}${String(code.length)}:${String(code.value)}`;
    let glyph = cache.get(key) ?? uncached?.get(key);
    if (glyph === undefined) {
      if (residency.kept && cache.size < MAX_CACHED_CODES) {
        glyph = new CompositeGlyph(parts, code, valid);
        cache.set(key, glyph);
        held(COMPOSITE_GLYPH_BYTES);
      } else {
        taken?.take(uncached === undefined ? STRING_GLYPH_STORE_BYTES + STRING_COMPOSITE_GLYPH_BYTES : STRING_COMPOSITE_GLYPH_BYTES);
        glyph = new CompositeGlyph(parts, code, valid);
        uncached ??= new Map();
        uncached.set(key, glyph);
      }
    }
    shown.push(glyph);
    offset += code.length;
  }
  return shown;
};

// The W and W2 lookups of `descendant`: those the cache kept from an earlier load of the font with the same identity, so that a model read again after its cache dropped it builds and charges neither again, else built, each entry charged as it is built.
const metricsOf = (context: LoadContext, descendant: PdfDictionaryEntries): CidMetrics => {
  if (context.metrics.kept !== undefined) {
    return context.metrics.kept;
  }
  const built = { widths: cidWidths(context.source, descendant, context.metricsHeld), vertical: cidVertical(context.source, descendant, context.metricsHeld) };
  context.metrics.built = built;
  return built;
};

const gidsOf = (context: LoadContext, descendant: DescendantFont | undefined): ((cid: number) => number) | undefined => {
  if (descendant?.subtype !== 'CIDFontType2') {
    return undefined;
  }
  const gids = cidToGid(context.source, descendant.dictionary, context.streamHeld);
  if (typeof gids !== 'string') {
    context.held(gids.bytes);
    return gids.gid;
  }
  context.warnings.push({ code: 'font-unreadable', detail: gids });
  return undefined;
};

// The registry–ordering–UCS2 map from the provider; its absence is worth a warning only when no ToUnicode CMap gives the text first (9.10.2).
const unicodeMapOf = (context: LoadContext, name: string, toUnicode: FontModel['toUnicode']): CMap | undefined => {
  const map = context.cmaps.named(name);
  if (map.kind === 'cmap') {
    return map.cmap;
  }
  if (toUnicode !== 'present') {
    context.warnings.push({ code: 'cmap-unavailable', detail: `the CID-to-Unicode map ${name} is not available`, textOnly: true });
  }
  return undefined;
};

// Table 121, Encoding: "The name of a predefined CMap, or a stream containing a CMap that maps character codes to font numbers and CIDs"; Table 120, CMapName names an embedded one.
const compositeEncoding = (
  source: FontSource,
  { value, result, writingMode }: { value: PdfDirectObject | undefined; result: CMapResult; writingMode: 0 | 1 },
): FontEncodingSummary => {
  if (result.kind === 'unreadable') {
    return { kind: 'unreadable', reason: result.reason };
  }
  const encoding = source.objects.deref(value);
  const available = result.kind === 'cmap' && result.cmap.unavailableParent === undefined;
  if (encoding?.kind === 'name') {
    return { kind: 'cmap', name: encoding.bytes, predefined: true, embedded: false, writingMode, available };
  }
  let stored: PdfObject | undefined;
  try {
    stored = encoding?.kind === 'stream' ? source.objects.deref(encoding.dictionary.get(CMAP_NAME)) : undefined;
  } catch (error: unknown) {
    // The CMap was read from its stream; a CMapName entry that cannot be read leaves the name the program defines.
    if (!unreadable(error)) {
      throw error;
    }
  }
  const parsed = result.kind === 'cmap' ? result.cmap.name : undefined;
  const name = stored?.kind === 'name' ? stored.bytes : latin1Bytes(parsed ?? '');
  return { kind: 'cmap', name, predefined: false, embedded: true, writingMode, available };
};

const compositeModel = (context: LoadContext, loaded: Loaded): ModelParts => {
  const { source } = context;
  const encodingValue = loaded.dictionary.get(ENCODING);
  const encoding = presentValue(source.objects.deref(encodingValue));
  const encodingName = nameOf(encoding);
  const result: CMapResult = encoding === undefined ? { kind: 'unreadable', reason: 'the Type 0 font has no Encoding' } : context.cmaps.encoding(encodingValue);
  cmapProblems(context, result);
  const descendant = descendantOf(source, loaded.dictionary);
  if (descendant === undefined) {
    context.warnings.push({ code: 'font-unreadable', detail: 'the Type 0 font has no descendant CIDFont dictionary' });
  }
  const gids = gidsOf(context, descendant);
  const mapName = collectionMapName(context, { result, encodingName, descendant });
  const ucs2 = mapName === undefined || context.unicodeMaps === 'skip' ? undefined : unicodeMapOf(context, mapName, loaded.toUnicodeState);
  let parts: CompositeParts | undefined;
  if (result.kind === 'cmap') {
    const metrics = descendant === undefined ? undefined : metricsOf(context, descendant.dictionary);
    parts = { cmap: result.cmap, widths: metrics?.widths, vertical: metrics?.vertical, gids, ucs2 };
  }
  const cache = { cache: new Map<string, FontGlyph>(), held: context.held, residency: context.residency };
  context.residency.onDrop.push(() => {
    cache.cache.clear();
  });
  const descriptorDictionary = descendant === undefined ? undefined : readDescriptor(source, descendant.dictionary).dictionary;
  noteProgram(context, descriptorDictionary);
  const kept = descendant?.subtype === 'CIDFontType2' ? descriptorDictionary : undefined;
  const writingMode = writingModeOf(result, encodingName);
  return {
    descriptor: kept,
    codeLengths: result.kind === 'cmap' ? result.cmap.codeLengths : 0,
    parts: {
      descendant,
      encoding: compositeEncoding(source, { value: encodingValue, result, writingMode }),
      glyphEncoding: undefined,
      writingMode,
      glyphMatrix: THOUSANDTH,
      verticalExtent: verticalExtent(source, descriptorDictionary),
      capHeight: capHeight(source, descriptorDictionary),
      collectionMap: mapName === undefined ? undefined : { name: mapName, available: ucs2 !== undefined },
      type3: undefined,
      ...embeddedTablesOf(context, kept),
      glyphs: (string, maxGlyphs, codespace, held): FontString => {
        if (result.kind === 'unavailable') {
          return { kind: 'cmap-unavailable', cmap: result.name };
        }
        if (result.kind === 'unreadable') {
          return { kind: 'undecodable', reason: result.reason };
        }
        if (parts === undefined) {
          return { kind: 'undecodable', reason: 'the CMap cannot be read' };
        }
        if (held === undefined) {
          return { kind: 'glyphs', glyphs: splitComposite(parts, cache, { string, codespace, maxGlyphs }, undefined), held: 0 };
        }
        const taken = new Taken(held);
        const shown = taken.during(() => splitComposite(parts, cache, { string, codespace, maxGlyphs }, taken));
        return { kind: 'glyphs', glyphs: shown, held: taken.bytes };
      },
    },
  };
};

// The copies `withoutDirect` makes for the descendants, each made once for the operation however many fonts name its descendant.
const descendantCopies = operationMemo((entries: PdfDictionaryEntries) => (entries.size + nullEntriesOf(entries)) * ENTRY_BYTES);

// A shallow copy of `entries` without the entries under `keys`, sharing its stored keys and its values, or undefined when no such entry holds a direct value. Null entries are left out, since no read sees them.
const withoutDirect = (context: LoadContext, entries: PdfDictionaryEntries, keys: ReadonlyArray<Uint8Array>): PdfDictionaryEntries | undefined => {
  if (keys.every(name => (entries.get(name)?.kind ?? 'reference') === 'reference')) {
    return undefined;
  }
  return descendantCopies(entries, context.source.objects, () => {
    chargeItems(Math.max(0, entries.size + nullEntriesOf(entries) - FREE_ITEMS));
    const kept: Array<readonly [Uint8Array, PdfDirectObject]> = [];
    forEachEntry(entries, (name, value) => {
      if (!keys.some(skipped => sameBytes(skipped, name))) {
        kept.push([name, value]);
      }
    });
    return parsedDictionaryEntries(kept);
  });
};

// The font dictionary and descendant a model keeps: when the descendant holds a direct W or W2 array, which no read uses once its lookups are built (`metricsOf`), a copy of it without them, and, when the font dictionary's DescendantFonts is a direct array whose first item is that descendant written directly, a copy of the font dictionary whose DescendantFonts holds the copy there. The model's count is taken from the dictionaries as written, where W and W2 are left out too. A model so keeps no W or W2 array, and the arrays are held only by what holds the objects they are written in: the document's cache of parsed objects, its edited objects or a content stream's resources.
interface KeptDictionaries {
  readonly dictionary: PdfDictionaryEntries;
  readonly descendant: DescendantFont | undefined;
}

const withoutMetricArrays = (
  context: LoadContext,
  { dictionary, descendant, direct }: { readonly dictionary: PdfDictionaryEntries; readonly descendant: DescendantFont | undefined; readonly direct: boolean },
): KeptDictionaries & Pick<FontModel, 'written'> => {
  const copy = descendant === undefined ? undefined : withoutDirect(context, descendant.dictionary, [WIDTH_ARRAY, VERTICAL_ARRAY]);
  if (descendant === undefined || copy === undefined) {
    return { dictionary, descendant, written: dictionary };
  }
  const array = dictionary.get(DESCENDANT_FONTS);
  const [first, ...rest] = array?.kind === 'array' ? array.items : [];
  if (first?.kind !== 'dictionary' || first.entries !== descendant.dictionary) {
    return { dictionary, descendant: { ...descendant, dictionary: copy }, written: dictionary };
  }
  const entries: Array<readonly [Uint8Array, PdfDirectObject]> = [];
  forEachEntry(dictionary, (name, value) => {
    entries.push([name, sameBytes(name, DESCENDANT_FONTS) ? { kind: 'array', items: [{ kind: 'dictionary', entries: copy }, ...rest] } : value]);
  });
  const fontCopy = parsedDictionaryEntries(entries);
  // Only a least-recently-used cache compares a font with the value it was read from; the form is counted with the model that holds it, and the steps past MAX_COMPARED_FONT_STEPS of the walk that writes it are charged, the walk stopping past the operation's room.
  if (direct && context.compares) {
    const form = keepWrittenForm(fontCopy, dictionary);
    context.held(form.bytes?.length ?? 0);
  }
  let written = context.origins.get(dictionary);
  if (written === undefined) {
    written = {};
    context.origins.set(dictionary, written);
  }
  return { dictionary: fontCopy, descendant: { ...descendant, dictionary: copy }, written };
};

/** Loads the font `value` gives, as `context` reads and counts it; damage becomes a warning on the model. */
export const loadFont = (
  context: LoadContext,
  value: PdfDirectObject,
  { key, identity, identitySerial, reads, loadRevision }: Pick<FontModel, 'key' | 'identity' | 'identitySerial' | 'reads' | 'loadRevision'>,
): FontModel => {
  const { source } = context;
  const reference = value.kind === 'reference' ? value : undefined;
  const dictionary = dictionaryOf(source.objects.deref(value));
  if (dictionary === undefined) {
    const reason = 'the font is not a dictionary';
    context.held(FONT_BYTES);
    const empty = new PdfDictionaryEntries();
    return {
      key,
      reference,
      dictionary: empty,
      written: empty,
      subtype: 'other',
      descendant: undefined,
      baseFont: undefined,
      writingMode: 0,
      glyphMatrix: THOUSANDTH,
      verticalExtent: ESTIMATED_EXTENT,
      capHeight: undefined,
      toUnicode: 'absent',
      encoding: { kind: 'unreadable', reason },
      glyphEncoding: undefined,
      collectionMap: undefined,
      type3: undefined,
      ...embeddedTablesOf(context),
      warnings: [{ code: 'font-unreadable', detail: reason }],
      identity,
      identitySerial,
      reads,
      loadRevision,
      toUnicodeText: () => undefined,
      glyphs: () => ({ kind: 'undecodable', reason }),
    };
  }
  const baseFont = source.objects.deref(dictionary.get(BASE_FONT));
  const subtypeName = nameOf(source.objects.deref(dictionary.get(SUBTYPE)));
  const subtype = subtypeOf(subtypeName);
  const loaded: Loaded = {
    key,
    reference,
    dictionary,
    subtype,
    baseFont: baseFont?.kind === 'name' ? baseFont.bytes : undefined,
    ...readToUnicode(context, dictionary),
  };
  const { parts, descriptor, codeLengths } = subtype === 'Type0' ? compositeModel(context, loaded) : simpleModel(context, loaded);
  checkToUnicodeLengths(context, loaded.toUnicode, codeLengths);
  if (context.counts) {
    context.held(
      (subtype === 'Type0' ? COMPOSITE_FONT_BYTES : FONT_BYTES) +
        directBytes(context, dictionary, parts.descendant?.dictionary, [parts.type3?.charProcs, descriptor]),
    );
  }
  const fields = {
    key,
    reference,
    subtype,
    baseFont: loaded.baseFont,
    toUnicode: loaded.toUnicodeState,
    toUnicodeText: toUnicodeTextOf(context, loaded.toUnicode),
    identity,
    identitySerial,
    reads,
    loadRevision,
    ...parts,
    ...withoutMetricArrays(context, { dictionary, descendant: parts.descendant, direct: reference === undefined }),
  };
  const own = context.warnings.filter(warning => typeof warning !== 'function');
  if (own.length === context.warnings.length) {
    return { ...fields, warnings: own };
  }
  return {
    ...fields,
    get warnings(): ReadonlyArray<FontWarning> {
      return context.warnings.flatMap(warning => (typeof warning === 'function' ? [...warning()] : [warning]));
    },
  };
};
