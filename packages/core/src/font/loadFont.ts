import type { Matrix } from '../content/matrix.ts';
import type { EditedObjects } from '../document/editedObjects.ts';
import type { Found } from '../document/loadedPage.ts';
import type { PageEntry } from '../document/pageTree.ts';
import type { RecencyLinks } from '../document/recencyMap.ts';
import type { PdfDirectObject, PdfObject, PdfReference } from '../object/pdfObject.ts';
import type { CMap, CodespaceBudget } from './cmap/cmap.ts';
import type { CMapProvider } from './cmap/cmapProvider.ts';
import type { CMapResult } from './cmap/cmapResolver.ts';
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
import type { SimpleWidths } from './simpleFont.ts';
import type { Standard14Metrics } from './standard14.ts';
import type { CmapReading } from './trueType/cmapTable.ts';
import type { GlyphBoundsReading } from './trueType/glyphBounds.ts';
import type { ProcedureSummary } from './type3Procedures.ts';

import { unreadable } from '../content/unreadable.ts';
import { currentMeter } from '../document/operation.ts';
import { RecencyMap } from '../document/recencyMap.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { forEachEntry, nullEntriesOf, parsedDictionaryEntries, PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import { pdfName } from '../object/pdfObject.ts';
import { MAX_OBJECT_NUMBER } from '../xref/xrefSection.ts';

import { CMapResolver } from './cmap/cmapResolver.ts';
import { MAX_TO_UNICODE_UNITS } from './cmap/parseCMap.ts';
import { cidToGid, cidVertical, cidWidths, collectionOf, descendantOf } from './compositeFont.ts';
import { glyphNameText } from './encoding/glyphNames.ts';
import { readDescriptor, verticalExtent } from './fontDescriptor.ts';
import { decodedData, dictionaryOf, latin1, nameOf, numbersOf, withoutSubsetTag } from './fontValues.ts';
import { ReadSet } from './readSet.ts';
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
const BASE_ENCODING = pdfName('BaseEncoding').bytes;
const CMAP_NAME = pdfName('CMapName').bytes;
const WIDTH_ARRAY = pdfName('W').bytes;
const VERTICAL_ARRAY = pdfName('W2').bytes;
const DESCENDANT_FONTS = pdfName('DescendantFonts').bytes;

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

const DIRECT = 'direct:';

const referenceKey = (reference: PdfReference): string => `${String(reference.objectNumber)}.${String(reference.generation)}`;

const subtypeOf = (name: string | undefined): FontSubtype =>
  name === 'Type0' || name === 'Type1' || name === 'MMType1' || name === 'TrueType' || name === 'Type3' ? name : 'other';

/**
 * The key a font is cached and reported under: `objectNumber.generation` for an indirect font; for a font dictionary written directly in a resource dictionary, `direct:` followed by the caller's name for the resource dictionary's owner and the resource name in hexadecimal.
 */
export const fontKey = (value: PdfDirectObject, owner: string, name: Uint8Array): string =>
  value.kind === 'reference' ? referenceKey(value) : `${DIRECT}${owner}:${hex(name)}`;

/**
 * The owner that names direct fonts in a page's resource dictionary (see `fontKey`): the dictionary's own reference, else the page or page tree node it is written in, as `inherited` in `document/loadedPage.ts` found it.
 */
export const pageResourcesOwner = (found: Found | undefined, page: PageEntry): string =>
  found?.value.kind === 'reference' ? referenceKey(found.value) : referenceKey(found?.from ?? page.reference);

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
  owner: category?.kind === 'reference' ? referenceKey(category) : owner,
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
    return { owner: `${referenceKey(state)}:ExtGState`, name: NO_NAME };
  }
  return { owner: `${category?.kind === 'reference' ? referenceKey(category) : owner}:ExtGState`, name };
};

// The warnings of a CMap the font uses, read from the CMap's problems whenever the model's warnings are read, so that fonts sharing a CMap share what it keeps of its damage.
type CMapWarnings = () => Iterable<FontWarning>;

interface LoadContext {
  readonly source: FontSource;
  readonly cmaps: CMapResolver;
  readonly warnings: Array<FontWarning | CMapWarnings>;
  readonly includeToUnicodeWarnings: boolean;
  // Reports bytes the model keeps, counted as FontCache describes: at load, and as the model grows.
  readonly held: (bytes: number) => void;
  // Whether the cache reads the counts `held` reports; a whole-call cache, which drops nothing, does not, so the load does not walk the dictionaries for them.
  readonly counts: boolean;
  readonly retention: Retention;
  // The embedded tables of the fonts the cache has read, by font key and identity generation, and this model's key there.
  readonly tables: Map<string, StoredTables>;
  readonly tablesKey: string;
  // The objects whose reads decide the model, which the tables it stores are kept with.
  readonly reads: ReadSet;
  readonly metrics: MetricsSlot;
  // Records the objects whose reads decide the model, undefined with `whole-call` retention.
  readonly recorder: ReadRecorder | undefined;
}

// The tables of an embedded TrueType program, each read through the source of the model that calls.
interface EmbeddedTables {
  readonly embeddedCmap: (source: FontSource) => CmapReading | undefined;
  readonly embeddedGlyphBounds: (source: FontSource) => GlyphBoundsReading | undefined;
}

// Tables a FontCache keeps, with the objects the models that share them read.
interface StoredTables {
  readonly tables: EmbeddedTables;
  readonly reads: ReadSet;
}

// A CIDFont's widths from W and DW, and its writing mode 1 metrics from W2 and DW2.
interface CidMetrics {
  readonly widths: (cid: number) => number;
  readonly vertical: (cid: number, w0: number) => VerticalMetrics;
}

// The W and W2 lookups the cache kept for the font from an earlier load of the same identity, if any, and those this load built, which the cache keeps once the load succeeds.
interface MetricsSlot {
  readonly kept: CidMetrics | undefined;
  built: CidMetrics | undefined;
}

// Whether the model's FontCache keeps it. When the cache drops the model it sets `kept` to false and calls each function in `onDrop`, which empties a store of glyphs the model keeps for reuse; the model then keeps no glyph beyond the string that shows it.
interface Retention {
  kept: boolean;
  readonly onDrop: Array<() => void>;
}

/** The counted bytes of fonts a FontCache keeps (see `FontCache`). */
export const MAX_FONT_CACHE_BYTES: number = 16 * 1024 * 1024;

/** The counted bytes of the records a FontCache keeps of the fonts it dropped (see `FontCache`). */
export const MAX_DROPPED_RECORD_BYTES: number = 4 * 1024 * 1024;

// A dropped font's counted bytes when it was dropped, charged if it is read again or when its record is forgotten, with the identity and object revision of its model.
interface DroppedRecord extends RecencyLinks<DroppedRecord> {
  readonly key: string;
  readonly bytes: number;
  readonly identity: object;
  readonly generation: number;
  // The objects the dropped model read, which a record made after an edit in the call keeps and counts, and the object revision at which no edit had changed them yet.
  readonly reads: ReadSet | undefined;
  checked: number;
  // The same objects, kept uncounted by a record made in a call with no edit yet for a font whose models share the tables of its embedded program, which a model of the same identity may decode after the font is read again, recording what it reads there.
  readonly shared: ReadSet | undefined;
}

// What a record holds, in counted bytes: RECORD_OBJECT_BYTES for the record with its links, its identity object, its key's header and its other fields, RECORD_SLOT_BYTES for its place in the cache's map, whose table keeps two to four places of 28 bytes for each record as records are added and forgotten, one byte for each character of the key, and the objects its model read (`readSetBytes`), which a record made after an edit in the call keeps once the model is gone.
const RECORD_OBJECT_BYTES = 128;
const RECORD_SLOT_BYTES = 128;
const droppedRecordBytes = ({ key, reads }: Pick<DroppedRecord, 'key' | 'reads'>): number =>
  RECORD_OBJECT_BYTES + RECORD_SLOT_BYTES + key.length + (reads?.bytes ?? 0);

/**
 * What a FontCache keeps (see `FontCache`): `least-recently-used` keeps fonts up to MAX_FONT_CACHE_BYTES counted bytes and drops the least recently read first; `whole-call` keeps every font it reads, for a caller that reads the same fonts across the pages of a document, or keeps the models it reads to the end of the call.
 */
export type FontRetention = 'least-recently-used' | 'whole-call';

/** The codes whose glyphs a composite font keeps for reuse; a code shown past them is split again at each string that shows it. */
export const MAX_CACHED_CODES: number = 16_384;

// What a model keeps, in counted bytes, measured on Node 26 with the document's cache of parsed objects off, where a model holds its dictionaries alone; FontCache states the ratio of bytes held to bytes counted.
const FONT_BYTES = 4096;
const COMPOSITE_FONT_BYTES = 2048;
const VALUE_BYTES = 72;
const CONTAINER_BYTES = 224;
const BYTES_OBJECT_BYTES = 224;
const ENTRY_BYTES = 112;
const WIDTH_BYTES = 12;
const NAME_BYTES = 32;
const SIMPLE_GLYPH_BYTES = 448;
const GLYPH_STORE_BYTES = 256;
const COMPOSITE_GLYPH_BYTES = 576;
const PROCEDURE_BYTES = 256;

const sameBytes = (left: Uint8Array, right: Uint8Array): boolean => left.length === right.length && left.every((byte, index) => byte === right[index]);

// The counted bytes of the direct values under `roots`, each dictionary walked once and no reference followed, leaving out the entries of `skipped` with the given keys: what a model keeps of the dictionaries it holds when the document's cache of parsed objects has dropped them. A name value counts as a value alone, and a key as an entry and its length, when its bytes are the array the document shares for every name so spelled (`shared`, ObjectStore `sharesName`); a name or key with bytes of its own, one longer than 127 bytes or read once the document shared all the names it keeps, counts BYTES_OBJECT_BYTES and its length more. A null entry is stored, and counted, though no read sees it.
const directBytes = (
  roots: ReadonlyArray<PdfDictionaryEntries | undefined>,
  skipped: { readonly entries: PdfDictionaryEntries | undefined; readonly keys: ReadonlyArray<Uint8Array> },
  shared: (bytes: Uint8Array) => boolean,
): number => {
  const seen = new Set<PdfDictionaryEntries>();
  const pending: Array<PdfDirectObject> = [];
  let bytes = 0;
  const enter = (entries: PdfDictionaryEntries | undefined): void => {
    if (entries === undefined || seen.has(entries)) {
      return;
    }
    seen.add(entries);
    bytes += CONTAINER_BYTES + nullEntriesOf(entries) * (ENTRY_BYTES + VALUE_BYTES);
    // The stored keys, not copies, so that a key the document shares is seen to be shared.
    forEachEntry(entries, (key, value) => {
      if (entries !== skipped.entries || !skipped.keys.some(name => sameBytes(name, key))) {
        bytes += ENTRY_BYTES + key.length + (shared(key) ? 0 : BYTES_OBJECT_BYTES + key.length);
        pending.push(value);
      }
    });
  };
  for (const root of roots) {
    enter(root);
  }
  for (let value = pending.pop(); value !== undefined; value = pending.pop()) {
    bytes += VALUE_BYTES;
    if (value.kind === 'string' || value.kind === 'invalid' || (value.kind === 'name' && !shared(value.bytes))) {
      bytes += BYTES_OBJECT_BYTES + value.bytes.length;
    } else if (value.kind === 'array') {
      bytes += CONTAINER_BYTES;
      for (const item of value.items) {
        pending.push(item);
      }
    } else if (value.kind === 'dictionary') {
      enter(value.entries);
    }
  }
  return bytes;
};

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
  if (value === undefined) {
    return { toUnicode: undefined, toUnicodeState: 'absent' };
  }
  // The resolver reads the CMap through the document, not through this font's source, and keeps it as first parsed; the stream's own object is what an edit that replaces it with another kind of value changes.
  if (value.kind === 'reference') {
    context.recorder?.note(value.objectNumber);
  }
  const result = context.cmaps.stream(value);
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
    context.warnings.push(function* (): Generator<FontWarning> {
      for (const problem of problems) {
        yield { code: problem.kind === 'range-overflow' ? 'to-unicode-range-overflow' : 'to-unicode-unreadable', detail: problem.detail };
      }
    });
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
  const numbers = numbersOf(context.source, dictionary.get(FONT_MATRIX));
  const [a, b, c, d, e, f] = numbers ?? [];
  const complete = numbers?.length === 6 && a !== undefined && b !== undefined && c !== undefined && d !== undefined && e !== undefined && f !== undefined;
  if (complete) {
    return [a, b, c, d, e, f];
  }
  context.warnings.push({ code: 'font-unreadable', detail: 'the Type 3 FontMatrix is not an array of six numbers' });
  return THOUSANDTH;
};

// Table 112, FontBBox: "If all four elements of the rectangle are zero, a conforming reader shall make no assumptions about glyph sizes based on the font bounding box."
const fontBBoxOf = (context: LoadContext, dictionary: PdfDictionaryEntries): Rectangle | undefined => {
  const [x1, y1, x2, y2, ...rest] = numbersOf(context.source, dictionary.get(FONT_BBOX)) ?? [];
  const complete = x1 !== undefined && y1 !== undefined && x2 !== undefined && y2 !== undefined && rest.length === 0;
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

// Each distinct code's ToUnicode text, charged when first asked for and built then from a string destination. While the model is kept, the text is kept with it and reported to `held` at the bytes it was charged; a code the CMap does not map is kept as null, uncharged, and reported at MISS_BYTES: measured in Node 26 over 1,000 to 1,000,000 distinct codes of one to four bytes, such an entry held at most 73 bytes. Once the model is dropped, the texts are emptied and each read builds and charges its text again.
const toUnicodeTextOf = (context: LoadContext, cmap: CMap | undefined): FontModel['toUnicodeText'] => {
  const kept = new Map<number, string | null>();
  context.retention.onDrop.push(() => {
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
    const mapped = cmap.unicodeText({ value: glyph.code, length: glyph.bytes.length });
    if (mapped === undefined) {
      if (context.retention.kept) {
        kept.set(key, null);
        context.held(MISS_BYTES);
      }
      return undefined;
    }
    const charge = TEXT_UNIT_BYTES * mapped.units + TEXT_ENTRY_BYTES;
    currentMeter().charge(charge);
    const text = mapped.text();
    if (context.retention.kept) {
      kept.set(key, text);
      context.held(charge);
    }
    return text;
  };
};

// A value computed on the first call and kept.
const once = <T>(compute: () => T): (() => T) => {
  let kept: { readonly value: T } | undefined;
  return () => {
    kept ??= { value: compute() };
    return kept.value;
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
const readEmbeddedTables = (fontFile: PdfReference | undefined): EmbeddedTables => {
  const program = onceFrom((source): Uint8Array | string | undefined => {
    const stream = source.objects.deref(fontFile);
    return stream?.kind === 'stream' ? decodedData(source, stream) : undefined;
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

// The tables of the program `descriptor` embeds, taken from the cache's store, where they are put on the first read of either, so that a model of the same identity read again after its cache dropped it decodes nothing again. The store is not counted: a program is charged its decode, once for each identity of a key.
// The functions keep the descriptor's FontFile2 reference and what finding the tables in the store needs, not the descriptor or the load's context, so that what reads a model's tables after its cache dropped it, such as extractText's list of shown fonts, keeps no dictionary of the font; each reads through the source of its own model, so that the program is recorded among the objects that model read.
const embeddedTablesOf = (context: LoadContext, descriptor?: PdfDictionaryEntries): Pick<FontModel, 'embeddedCmap' | 'embeddedGlyphBounds'> => {
  if (descriptor === undefined) {
    return NO_TABLES;
  }
  const entry = descriptor.get(FONT_FILE_2);
  const fontFile = entry?.kind === 'reference' ? entry : undefined;
  const { source, tables: store, tablesKey, reads, recorder } = context;
  const tables = once((): EmbeddedTables => {
    let stored = store.get(tablesKey)?.tables;
    if (stored === undefined) {
      stored = readEmbeddedTables(fontFile);
      store.set(tablesKey, { tables: stored, reads });
    }
    return stored;
  });
  return {
    embeddedCmap: () => laterThrough(recorder, () => tables().embeddedCmap(source)),
    embeddedGlyphBounds: () => laterThrough(recorder, () => tables().embeddedGlyphBounds(source)),
  };
};

// ISO 32000-1:2008, Table 111, Encoding: "a name or dictionary"; Table 114 gives the dictionary's BaseEncoding and Differences.
// A name other than the three predefined encodings is `other`, StandardEncoding included: Annex D, Table D.1, "Conforming readers shall not have a predefined encoding named StandardEncoding".
const simpleEncoding = (source: FontSource, value: PdfDirectObject | undefined, differences: number): FontEncodingSummary => {
  const encoding = source.objects.deref(value);
  if (encoding === undefined || encoding.kind === 'null') {
    return { kind: 'font-program' };
  }
  if (encoding.kind === 'name') {
    const text = latin1(encoding.bytes);
    const name = text === 'MacRomanEncoding' || text === 'WinAnsiEncoding' || text === 'MacExpertEncoding' ? text : 'other';
    return { kind: 'named', name, bytes: encoding.bytes };
  }
  if (encoding.kind !== 'dictionary') {
    return { kind: 'unreadable', reason: 'the Encoding entry is not a name or a dictionary' };
  }
  const base = source.objects.deref(encoding.entries.get(BASE_ENCODING));
  return { kind: 'differences', base: base?.kind === 'name' ? base.bytes : undefined, differences };
};

// The parts of a model its subtype decides, and the font descriptor its embedded tables keep.
interface ModelParts {
  readonly parts: Omit<FontModel, keyof Loaded | 'toUnicode' | 'toUnicodeText' | 'warnings' | 'identity' | 'generation' | 'reads' | 'loadRevision'>;
  readonly descriptor: PdfDictionaryEntries | undefined;
}

const simpleModel = (context: LoadContext, loaded: Loaded): ModelParts => {
  const { source } = context;
  const { dictionary, subtype } = loaded;
  const descriptor = readDescriptor(source, dictionary);
  const input = { source, font: dictionary, subtype, descriptor };
  const { names, differences, glyphIndexNames, kept: keptNames, problems } = simpleGlyphNames(input);
  context.held(keptNames.names * NAME_BYTES + keptNames.characters);
  for (const detail of problems) {
    context.warnings.push({ code: 'font-unreadable', detail });
  }
  // Table 111 exempts the standard 14 fonts from Widths, and their widths then come from the bundled AFM metrics by glyph name; a Widths array, when present, is used as it is.
  const standard = subtype === 'Type1' && loaded.baseFont !== undefined ? standard14Metrics(latin1(loaded.baseFont)) : undefined;
  const widths = simpleWidths(input) ?? standardWidths(standard, names);
  if (widths === undefined) {
    context.warnings.push({ code: 'widths-unknown', detail: 'the font has no Widths array with a FirstChar' });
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
        }
      : undefined;
  const fontName = loaded.baseFont === undefined ? undefined : withoutSubsetTag(latin1(loaded.baseFont));
  const procedures = new Map<string, ProcedureSummary | undefined>();
  // A Type 3 glyph's procedure, read once per name; undefined when the name has none. 9.6.5: "If the name is not present as a key in CharProcs, no glyph shall be painted".
  const procedureOf = (name: string): ProcedureSummary | undefined => {
    if (!procedures.has(name)) {
      const summary = later(context, () => {
        const procedure = source.objects.deref(charProcs?.get(latin1Bytes(name)));
        return procedure?.kind === 'stream' ? readProcedure(source, procedure) : undefined;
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
  context.retention.onDrop.push(() => {
    glyphs = undefined;
  });
  const glyphFor = (store: Map<number, FontGlyph>, code: number): FontGlyph => {
    let glyph = store.get(code);
    if (glyph === undefined) {
      glyph = glyphOf(code);
      store.set(code, glyph);
      if (store === glyphs) {
        context.held(SIMPLE_GLYPH_BYTES);
      }
    }
    return glyph;
  };
  const kept = subtype === 'TrueType' ? descriptor.dictionary : undefined;
  return {
    descriptor: kept,
    parts: {
      descendant: undefined,
      encoding: simpleEncoding(source, dictionary.get(ENCODING), differences),
      writingMode: 0,
      glyphMatrix,
      verticalExtent: extentWithMetrics(verticalExtent(source, descriptor.dictionary, subtype === 'Type3' ? dictionary.get(FONT_BBOX) : undefined), standard),
      collectionMap: undefined,
      type3,
      ...embeddedTablesOf(context, kept),
      glyphs: (string, maxGlyphs): FontString => {
        if (string.length > maxGlyphs) {
          throw new ResourceLimitError('max-glyphs', `the shown string exceeds its remaining glyph budget (${String(maxGlyphs)})`);
        }
        let store = context.retention.kept ? glyphs : new Map<number, FontGlyph>();
        if (store === undefined) {
          store = new Map();
          glyphs = store;
          context.held(GLYPH_STORE_BYTES);
        }
        return { kind: 'glyphs', glyphs: [...string].map(code => glyphFor(store, code)) };
      },
    },
  };
};

const cmapProblems = (context: LoadContext, result: CMapResult): void => {
  if (result.kind === 'cmap') {
    const { cmap, problems } = result;
    if (!problems.empty) {
      context.warnings.push(function* (): Generator<FontWarning> {
        for (const problem of problems) {
          yield { code: 'font-unreadable', detail: `the Encoding CMap: ${problem.detail}` };
        }
      });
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

// 9.10.2: a predefined CMap other than Identity-H and Identity-V, or a descendant in one of the four Adobe collections, gives text through "registry–ordering–UCS2", with the registry and ordering "used by the font’s CMap".
const collectionMapName = (source: FontSource, { result, encodingName, descendant }: CollectionSources): string | undefined => {
  const predefined = encodingName !== undefined && encodingName !== 'Identity-H' && encodingName !== 'Identity-V';
  const info = result.kind === 'cmap' && predefined ? result.cmap.cidSystemInfo : undefined;
  if (info?.registry !== undefined && info.ordering !== undefined) {
    return `${latin1(info.registry)}-${latin1(info.ordering)}-UCS2`;
  }
  const described = collectionOf(source, descendant?.dictionary);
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
  if (mapped === undefined && cmap.unavailableParent !== undefined) {
    return undefined;
  }
  return mapped ?? 0;
};

const compositeGlyph = (parts: CompositeParts, code: CMapCode, valid: boolean): FontGlyph => {
  const cid = cidOf(parts.cmap, code, valid);
  const gid = cid === undefined ? undefined : parts.gids?.(cid);
  const width = cid === undefined ? undefined : parts.widths?.(cid);
  const vertical = cid === undefined || width === undefined ? undefined : parts.vertical?.(cid, width);
  return {
    bytes: codeBytes(code),
    code: code.value,
    valid,
    cid,
    gid,
    glyphName: undefined,
    type3Box: undefined,
    // 9.7.6.3: "the glyph for CID 0 (which shall be present)" is the substitute; in a CIDFontType2 font glyph index 0 is the TrueType .notdef glyph.
    notdef: cid === 0 || gid === 0,
    empty: false,
    encodingText: cid === undefined ? undefined : parts.ucs2?.unicode({ value: cid, length: 2 }),
    width: width === undefined ? undefined : width / 1000,
    vertical: vertical === undefined ? undefined : { w1: vertical.w1 / 1000, vx: vertical.vx / 1000, vy: vertical.vy / 1000 },
    // 9.3.3: word spacing applies to code 32 in "a composite font that defines code 32 as a single-byte code".
    wordSpace: code.length === 1 && code.value === 32,
    cmapUnavailable: cid === undefined ? parts.cmap.unavailableParent : undefined,
  };
};

// A glyph is kept in `cache` for reuse while the model is kept and the cache holds fewer than MAX_CACHED_CODES codes, each reported to `held`; otherwise a glyph is kept for the string alone.
const splitComposite = (
  parts: CompositeParts,
  { cache, held, retention }: { readonly cache: Map<string, FontGlyph>; readonly held: (bytes: number) => void; readonly retention: Retention },
  input: { readonly string: Uint8Array; readonly codespace: CodespaceBudget; readonly maxGlyphs: number },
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
      glyph = compositeGlyph(parts, code, valid);
      if (retention.kept && cache.size < MAX_CACHED_CODES) {
        cache.set(key, glyph);
        held(COMPOSITE_GLYPH_BYTES);
      } else {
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
  const built = { widths: cidWidths(context.source, descendant), vertical: cidVertical(context.source, descendant) };
  context.metrics.built = built;
  return built;
};

const gidsOf = (context: LoadContext, descendant: DescendantFont | undefined): ((cid: number) => number) | undefined => {
  if (descendant?.subtype !== 'CIDFontType2') {
    return undefined;
  }
  const gids = cidToGid(context.source, descendant.dictionary);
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
    context.warnings.push({ code: 'cmap-unavailable', detail: `the CID-to-Unicode map ${name} is not available` });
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
  const encodingName = nameOf(source.objects.deref(encodingValue));
  const result: CMapResult =
    encodingValue === undefined ? { kind: 'unreadable', reason: 'the Type 0 font has no Encoding' } : context.cmaps.encoding(encodingValue);
  cmapProblems(context, result);
  const descendant = descendantOf(source, loaded.dictionary);
  if (descendant === undefined) {
    context.warnings.push({ code: 'font-unreadable', detail: 'the Type 0 font has no descendant CIDFont dictionary' });
  }
  const gids = gidsOf(context, descendant);
  const mapName = collectionMapName(source, { result, encodingName, descendant });
  const ucs2 = mapName === undefined ? undefined : unicodeMapOf(context, mapName, loaded.toUnicodeState);
  let parts: CompositeParts | undefined;
  if (result.kind === 'cmap') {
    const metrics = descendant === undefined ? undefined : metricsOf(context, descendant.dictionary);
    parts = { cmap: result.cmap, widths: metrics?.widths, vertical: metrics?.vertical, gids, ucs2 };
  }
  const cache = { cache: new Map<string, FontGlyph>(), held: context.held, retention: context.retention };
  context.retention.onDrop.push(() => {
    cache.cache.clear();
  });
  const descriptorDictionary = descendant === undefined ? undefined : readDescriptor(source, descendant.dictionary).dictionary;
  const kept = descendant?.subtype === 'CIDFontType2' ? descriptorDictionary : undefined;
  const writingMode = writingModeOf(result, encodingName);
  return {
    descriptor: kept,
    parts: {
      descendant,
      encoding: compositeEncoding(source, { value: encodingValue, result, writingMode }),
      writingMode,
      glyphMatrix: THOUSANDTH,
      verticalExtent: verticalExtent(source, descriptorDictionary),
      collectionMap: mapName === undefined ? undefined : { name: mapName, available: ucs2 !== undefined },
      type3: undefined,
      ...embeddedTablesOf(context, kept),
      glyphs: (string, maxGlyphs, codespace): FontString => {
        if (result.kind === 'unavailable') {
          return { kind: 'cmap-unavailable', cmap: result.name };
        }
        if (result.kind === 'unreadable') {
          return { kind: 'undecodable', reason: result.reason };
        }
        if (parts === undefined) {
          return { kind: 'undecodable', reason: 'the CMap cannot be read' };
        }
        return { kind: 'glyphs', glyphs: splitComposite(parts, cache, { string, codespace, maxGlyphs }) };
      },
    },
  };
};

// A shallow copy of `entries` without the entries under `keys`, sharing its stored keys and its values, or undefined when no such entry holds a direct value. Null entries are left out, since no read sees them.
const withoutDirect = (entries: PdfDictionaryEntries, keys: ReadonlyArray<Uint8Array>): PdfDictionaryEntries | undefined => {
  if (keys.every(name => (entries.get(name)?.kind ?? 'reference') === 'reference')) {
    return undefined;
  }
  const kept: Array<readonly [Uint8Array, PdfDirectObject]> = [];
  forEachEntry(entries, (name, value) => {
    if (!keys.some(skipped => sameBytes(skipped, name))) {
      kept.push([name, value]);
    }
  });
  return parsedDictionaryEntries(kept);
};

// The font dictionary and descendant a model keeps: when the descendant holds a direct W or W2 array, which no read uses once its lookups are built (`metricsOf`), a copy of it without them, and, when the font dictionary's DescendantFonts is a direct array whose first item is that descendant written directly, a copy of the font dictionary whose DescendantFonts holds the copy there. The model's count is taken from the dictionaries as written, where W and W2 are left out too.
interface KeptDictionaries {
  readonly dictionary: PdfDictionaryEntries;
  readonly descendant: DescendantFont | undefined;
}

const withoutMetricArrays = (dictionary: PdfDictionaryEntries, descendant: DescendantFont | undefined): KeptDictionaries => {
  const copy = descendant === undefined ? undefined : withoutDirect(descendant.dictionary, [WIDTH_ARRAY, VERTICAL_ARRAY]);
  if (descendant === undefined || copy === undefined) {
    return { dictionary, descendant };
  }
  const array = dictionary.get(DESCENDANT_FONTS);
  const [first, ...rest] = array?.kind === 'array' ? array.items : [];
  if (first?.kind !== 'dictionary' || first.entries !== descendant.dictionary) {
    return { dictionary, descendant: { ...descendant, dictionary: copy } };
  }
  const entries: Array<readonly [Uint8Array, PdfDirectObject]> = [];
  forEachEntry(dictionary, (name, value) => {
    entries.push([name, sameBytes(name, DESCENDANT_FONTS) ? { kind: 'array', items: [{ kind: 'dictionary', entries: copy }, ...rest] } : value]);
  });
  return { dictionary: parsedDictionaryEntries(entries), descendant: { ...descendant, dictionary: copy } };
};

const loadFont = (
  context: LoadContext,
  value: PdfDirectObject,
  { key, identity, generation, reads, loadRevision }: Pick<FontModel, 'key' | 'identity' | 'generation' | 'reads' | 'loadRevision'>,
): FontModel => {
  const { source } = context;
  const reference = value.kind === 'reference' ? value : undefined;
  const dictionary = dictionaryOf(source.objects.deref(value));
  if (dictionary === undefined) {
    const reason = 'the font is not a dictionary';
    context.held(FONT_BYTES);
    return {
      key,
      reference,
      dictionary: new PdfDictionaryEntries(),
      subtype: 'other',
      descendant: undefined,
      baseFont: undefined,
      writingMode: 0,
      glyphMatrix: THOUSANDTH,
      verticalExtent: { descent: -200, ascent: 800, estimated: true },
      toUnicode: 'absent',
      encoding: { kind: 'unreadable', reason },
      collectionMap: undefined,
      type3: undefined,
      ...embeddedTablesOf(context),
      warnings: [{ code: 'font-unreadable', detail: reason }],
      identity,
      generation,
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
  const { parts, descriptor } = subtype === 'Type0' ? compositeModel(context, loaded) : simpleModel(context, loaded);
  if (context.counts) {
    context.held(
      (subtype === 'Type0' ? COMPOSITE_FONT_BYTES : FONT_BYTES) +
        // The descendant's W and W2 arrays are left out, as the lookups built from them are (see FontCache).
        directBytes(
          [dictionary, parts.descendant?.dictionary, parts.type3?.charProcs, descriptor],
          {
            entries: parts.descendant?.dictionary,
            keys: [WIDTH_ARRAY, VERTICAL_ARRAY],
          },
          bytes => source.objects.store.sharesName(bytes),
        ),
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
    generation,
    reads,
    loadRevision,
    ...parts,
    ...withoutMetricArrays(dictionary, parts.descendant),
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

// The counted bytes of one model, reported at load and as it grows.
interface Counted {
  bytes: number;
}

// The object revision at which no edit had changed the objects a model's reads decided it from.
interface Checked {
  checked: number;
}

// A kept model, whose `reads` and `generation` are those the model gives.
interface KeptFont extends Checked {
  readonly model: FontModel;
  readonly counted: Counted;
  readonly retention: Retention;
}

// Records the indirect objects a model's reads dereference into its ReadSet: those of its load, and afterwards those of each later read of the model (a Type 3 procedure, its embedded program), each gathered into a set and added at once when the read ends, so that a read of many objects merges them into the set once; the cache is told what the set counted for a model before each addition after the load. The cache's recording source notes each dereference into the recorder of the read in progress.
// An object number past MAX_OBJECT_NUMBER, which a dangling reference can name, is left out: no edit can change it, since set and delete need an object in use, the cross-reference data names none past MAX_OBJECT_NUMBER, and add would have to add more than two billion objects to reach one.
class ReadRecorder {
  readonly reads: ReadSet;
  private readonly cache: FontCache;
  private readonly key: string;
  private loading: Set<number> | undefined = new Set();

  constructor(cache: FontCache, key: string, reads: ReadSet) {
    this.cache = cache;
    this.key = key;
    this.reads = reads;
  }

  note(number: number): void {
    if (number < 0 || number > MAX_OBJECT_NUMBER) {
      return;
    }
    if (this.loading !== undefined) {
      this.loading.add(number);
    } else {
      this.add([number]);
    }
  }

  private add(numbers: Iterable<number>): void {
    const fresh = [...numbers].filter(number => !this.reads.has(number));
    if (fresh.length > 0) {
      const before = { modelBytes: this.reads.modelBytes, bytes: this.reads.bytes };
      this.reads.addAll(fresh);
      this.cache.grown(this.key, this.reads, before);
    }
  }

  // Runs one later read of the model, gathering the objects it reads and adding them once it ends, a throw included.
  batch<T>(read: () => T): T {
    if (this.loading !== undefined) {
      return this.cache.recording(this, read);
    }
    const gathered = new Set<number>();
    this.loading = gathered;
    try {
      return this.cache.recording(this, read);
    } finally {
      this.loading = undefined;
      this.add(gathered);
    }
  }

  seal(): void {
    if (this.loading !== undefined) {
      this.reads.addAll(this.loading);
      this.loading = undefined;
    }
  }
}

// Runs a read a model makes after its load, adding the objects it reads to the model's at once when it ends.
const laterThrough = <T>(recorder: ReadRecorder | undefined, read: () => T): T => (recorder === undefined ? read() : recorder.batch(read));
const later = <T>(context: LoadContext, read: () => T): T => laterThrough(context.recorder, read);

// The objects a model of a whole-call cache read, which the cache does not record, since it reads no font again.
const NO_READS = new ReadSet();

// The keys of the direct fonts a direct font's key names as its holders, nearest first, through the keys of the direct Type 3 fonts whose glyph procedures hold it (see `fontKey`), and the number of the indirect object the innermost names; for an indirect font, whose own object its load reads, none.
interface Holders {
  readonly fonts: ReadonlyArray<string>;
  readonly object: number | undefined;
}

const holdersOf = (key: string): Holders => {
  const fonts: Array<string> = [];
  let owner = key;
  while (owner.startsWith(DIRECT)) {
    // A direct font's key is DIRECT, its holder's owner and the resource name in hexadecimal, which holds no colon.
    owner = owner.slice(DIRECT.length, owner.lastIndexOf(':'));
    if (owner.startsWith(DIRECT)) {
      fonts.push(owner);
    }
  }
  if (owner === key) {
    return { fonts, object: undefined };
  }
  const end = owner.indexOf('.');
  const number = end > 0 ? Number(owner.slice(0, end)) : Number.NaN;
  return { fonts, object: Number.isInteger(number) ? number : undefined };
};

/**
 * The fonts of one document, read by key (see `fontKey`), with the CMaps they use resolved through one CMapResolver and the caller's provider.
 * Damage in a font becomes a warning on its model, never an exception; decoded streams past the document's `maxDecodedBytes` and CMaps past their entry limit throw ResourceLimitError.
 *
 * With `least-recently-used` retention the cache keeps models up to MAX_FONT_CACHE_BYTES counted bytes, dropping the least recently read first; a read of a kept font makes it the most recent. With `whole-call` retention it drops nothing, so it neither counts a model nor records the objects a model read, and reads no font again after an edit.
 * A model's counted bytes are a fixed amount for its kind, 4,096 for a simple font and 2,048 for a Type 0 font, plus what the model keeps of the dictionaries it holds (the font dictionary, the descendant CIDFont but its W and W2 arrays, the CharProcs dictionary and a TrueType descriptor, walked once without following references, a name or key counted with its bytes when they are its own rather than the array the document shares for its spelling, ObjectStore `sharesName`), the glyph names its Differences give, its Widths, a CIDToGIDMap's decoded bytes, the objects its reads decided it from past the first 16 (`modelReadSetBytes`), and as it grows the glyphs it keeps, each Type 3 procedure it summarises and the ToUnicode text of each code read. A composite font's W and W2 lookups are built once for each identity of its key, each entry charged as it is built, and a TrueType program a model reads is decoded once for each identity of its key, its decoding charged; the cache keeps for the call, outside the count, the lookups each font last built and every program it decoded, each with the objects the models that share it read, so that only those charges bound them, as it keeps the CMaps the resolver parses, which are charged as they are parsed. A model keeps no W or W2 array: when its descendant holds one directly, the model keeps a copy of the descendant without them (`withoutMetricArrays`), so that the arrays are held only by what holds the objects they are written in, the document's cache of parsed objects or a content stream's resources.
 * Measured on Node 26 with the document's cache of parsed objects off, the bytes a model holds for each byte counted were at most: 0.97 for a simple font with Type, Subtype and BaseFont, which counts 4,891 bytes, so 3,430 such fonts fit, 0.95 with one glyph kept and 0.90 with 256; 0.81 for one whose Encoding has 256 Differences beside 256 Widths, and 0.87 for 256 Differences names of 127 bytes; 1.04 for a font whose dictionary holds 100 names of 8 bytes the document does not share, 0.96 for 100 names of 200 bytes, and 0.97 and 0.96 for a dictionary of 100 such keys of 8 and of 200 bytes; 0.89 for a Type 0 font, 0.85 with 16,384 codes kept and a ToUnicode CMap, and 0.84 with the text of each code read; 0.77 for a Type 3 font with 256 procedures summarised, 0.89 for one of 32,769 CharProcs entries; 0.83 for a simple TrueType font and 0.89 for a CIDFontType2 font, each with its program read, which the cache's store holds at about 1.07 bytes for each byte of the program; 0.93 for Widths entries; and 1.00 for a font dictionary holding unread entries: arrays of up to 99,000 values, 10,000 entries and strings up to 1,000,000 bytes. Beside those, the objects a model's reads decided it from, which it does not count up to 16 objects (`modelReadSetBytes`), and their recording held about 210 bytes more for the simple font, about 4 percent of its count. A cmap's index from glyph to characters, which only text matching builds, after the call, is not counted.
 * A model that grows past the bound drops other models, least recent first, and never itself, so the cache holds at most MAX_FONT_CACHE_BYTES plus its largest model, which the document's limits bound: at most MAX_CACHED_CODES glyphs, about 9 MiB; a CIDToGIDMap of at most `maxDecodedBytes`; the values of its dictionaries, each parsed object of at most `maxObjectValues` values; and in `extractText` the texts it reads, which are charged.
 * A model dropped while the content still draws with it, from a saved graphics state, an enclosing content stream or a text clip, empties the glyphs and texts it kept and from then on keeps a glyph for the string that shows it alone, making it again, at no charge, for each string, and builds and charges each text it reads again; it keeps the Type 3 procedure summaries it read, since reading a procedure again is charged, and grows uncounted only by a summary for each further glyph name it shows, at most one for each of its 256 codes.
 * With `least-recently-used` retention a model records the indirect objects whose reads decided it, in a ReadSet: each object its load and its later reads of Type 3 procedures and of its program dereference, one that resolves to null included, since an object added later can make the reference resolve; the objects its ToUnicode and Encoding entries name, whose CMaps the cache's CMapResolver reads; and for a direct font the indirect object holding it, which its key names (`fontKey`), through the keys of the direct Type 3 fonts whose glyph procedures hold it, and an indirect ExtGState Font array, which the caller gives, also for the direct fonts the resources of a direct Type 3 font from such an array hold. The objects one later read dereferences are added at once when it ends, one merge however many there are, and an object number past MAX_OBJECT_NUMBER, which no edit can change, is left out. What a dropped model's later reads add is counted with its record, the oldest records forgotten, each charged its count, until the records count no more than MAX_DROPPED_RECORD_BYTES. A model that keeps the identity of the model it replaces, or takes the W and W2 lookups or the program an earlier model built, takes that model's objects too, since what it shares was built from reads it does not make again.
 * A read of a kept font after an edit made during the call asks the document whether an edit since the font's last check changed one of those objects (EditedObjects `changedSince`), one question for each object edited since then and none when nothing was edited, a trailer edit or an adoption changing them all. When one changed, the model is dropped and the font loaded again, charged its count first as a dropped font read again is, with a new identity; otherwise the read returns the kept model. An edit that changes no object a font read, such as an edit from `walkPaints`' `visit` of another object, reads no indirect font again, while a direct font is read again after an edit of the object holding it, such as a form whose Resources hold it directly. The check starts from the object revision before the load's first read, so that an edit a CMap provider makes during the load is seen at the next read.
 * A dropped font read again is loaded again, its counted bytes from when it was dropped charged to the running operation first while the cache keeps its record; a first read charges only what loading charges. The cache counts each record at 256 bytes beside the characters of the font's key, about 15,200 records of keys of 20 characters within MAX_DROPPED_RECORD_BYTES, and a record made after an edit in the call also at what the objects its model read count (`readSetBytes`, 112 bytes for one object); before it adds a record it forgets the oldest records until the new one fits. A record made before the first edit of a font whose models share the tables of an embedded TrueType program keeps those objects uncounted, about 110 bytes for one object beside what it counts, bounded by the charge for loading the font, so that a model of its identity read again shares them and an edit of the program, which the model read first may decode later, is seen. If the new record does not fit even alone, the cache charges its count without keeping it. A forgotten record's count is charged as it is forgotten, and a font whose record was forgotten is read again as a first read is, charged only what loading charges, and takes a new identity.
 * When its record is kept and no edit since its model's last check changed an object that model read, it shares the identity of the model it replaces, the W and W2 lookups that model built and the program it decoded, and its glyphs, widths and warnings are those of the first load; otherwise it reads the changed objects, as every read of an object does, while the CMaps it uses stay as first resolved, and takes a new identity. A font whose record was forgotten shares the lookups and the program of the models of its key while no edit was made in the call.
 * Each new identity of a key after its first takes a generation (FontModel `generation`) the cache gives no other identity: the next of one count for the cache, from 1; a font whose record was forgotten, read again in a call in which no edit was made, keeps generation 0, since it reads what its first load read.
 */
export class FontCache {
  private readonly source: FontSource & { readonly objects: EditedObjects };
  private readonly cmaps: CMapResolver;
  private readonly retention: FontRetention;
  private readonly diagnostics: 'all' | 'rendering';
  // In order of use, least recent first.
  private readonly fonts = new Map<string, KeptFont>();
  // The record of each dropped font, in the order the fonts were dropped, oldest first, and the bytes the records count together.
  private readonly dropped = new RecencyMap<string, DroppedRecord>(record => record.key);
  private droppedBytes = 0;
  // Whether the cache forgot a record, or dropped a model without keeping its record, so that a font read with no record may have been read before.
  private forgot = false;
  // The object revision when the cache was made, and the last generation it gave.
  private readonly firstRevision: number;
  private generations = 0;
  // The cache's source, which notes each dereference into the recorder of the read in progress, and that recorder.
  private readonly recordingSource: FontSource;
  private current: ReadRecorder | undefined;
  // The indirect ExtGState Font array holding each direct font that one holds, last given, so that the direct fonts of its glyph procedures' resources record it too.
  private readonly arrays = new Map<string, number>();
  // The embedded tables of each font, by key and identity generation, with the objects the models that share them read.
  private readonly tables = new Map<string, StoredTables>();
  // The W and W2 lookups of each composite font the cache has loaded, built at its last successful load, with the identity generation of that load and the objects the models that share them read.
  private readonly metrics = new Map<string, { readonly generation: number; readonly metrics: CidMetrics; readonly reads: ReadSet }>();
  private bytes = 0;

  constructor(
    source: FontSource & { readonly objects: EditedObjects },
    provider: CMapProvider | undefined,
    retention: FontRetention,
    diagnostics: 'all' | 'rendering' = 'all',
  ) {
    this.source = source;
    this.cmaps = new CMapResolver(source, provider);
    this.retention = retention;
    this.diagnostics = diagnostics;
    this.firstRevision = source.objects.objectRevision;
    const { objects } = source;
    // Each dereference is noted before it is made, so that one that throws or resolves to null is recorded too: an object added later can make a reference that resolved to null resolve.
    this.recordingSource = {
      maxDecodedBytes: source.maxDecodedBytes,
      maxNesting: source.maxNesting,
      objects: {
        deref: value => {
          if (value?.kind === 'reference') {
            this.current?.note(value.objectNumber);
          }
          return objects.deref(value);
        },
        get objectRevision(): number {
          return objects.objectRevision;
        },
        store: objects.store,
      },
    };
  }

  /** Runs `read` on `args` with the reads of the cache's recording source noted into `recorder`. */
  recording<A extends ReadonlyArray<unknown>, T>(recorder: ReadRecorder, read: (...args: A) => T, ...args: A): T {
    const previous = this.current;
    this.current = recorder;
    try {
      return read(...args);
    } finally {
      this.current = previous;
    }
  }

  // Whether an edit since the entry's last check changed an object its model read; one that did not moves the check to the current object revision. It reads one number of the read set for each object edited since the last check, and nothing when no edit was made.
  // Without the objects, any edit since the last check counts as one that changed them.
  private stale(entry: Checked, reads: ReadSet | undefined): boolean {
    const { objects } = this.source;
    if (entry.checked === objects.objectRevision) {
      return false;
    }
    const changed = reads === undefined || objects.changedSince(entry.checked, number => reads.has(number));
    if (!changed) {
      entry.checked = objects.objectRevision;
    }
    return changed;
  }

  // Records the objects holding the direct font under `key`: the indirect object its key names, an indirect ExtGState Font array, given as `holder`, and the arrays given for the direct fonts that hold it.
  private noteHolders(recorder: ReadRecorder, key: string, holder: number | undefined): void {
    const { fonts, object } = holdersOf(key);
    if (object === undefined) {
      return;
    }
    recorder.note(object);
    if (holder === undefined) {
      this.arrays.delete(key);
    } else {
      this.arrays.set(key, holder);
      recorder.note(holder);
    }
    for (const font of fonts) {
      const array = this.arrays.get(font);
      if (array !== undefined) {
        recorder.note(array);
      }
    }
  }

  /** Counts what the objects a model of `key` read add once it has loaded (see ReadRecorder): to the model while the cache keeps it, or to its record while the cache keeps that, forgetting the oldest records, each charged its count, until the records count no more than MAX_DROPPED_RECORD_BYTES. */
  grown(key: string, reads: ReadSet, before: { readonly modelBytes: number; readonly bytes: number }): void {
    const kept = this.fonts.get(key);
    if (kept?.model.reads === reads) {
      const added = reads.modelBytes - before.modelBytes;
      kept.counted.bytes += added;
      this.bytes += added;
      this.drop(key);
      return;
    }
    const record = this.dropped.get(key);
    if (record?.reads !== reads) {
      return;
    }
    this.droppedBytes += reads.bytes - before.bytes;
    for (let oldest = this.dropped.oldest(); oldest !== undefined && this.droppedBytes > MAX_DROPPED_RECORD_BYTES; oldest = this.dropped.oldest()) {
      this.forgot = true;
      currentMeter().charge(oldest.bytes);
      this.dropped.delete(oldest.key);
      this.droppedBytes -= droppedRecordBytes(oldest);
    }
  }

  // The objects the W and W2 lookups or the tables the cache keeps for `key` were built from by the identity of generation `generation`, if it keeps any.
  private lineage(key: string, generation: number): ReadSet | undefined {
    const metrics = this.metrics.get(key);
    return metrics?.generation === generation ? metrics.reads : this.tables.get(`${key}@${String(generation)}`)?.reads;
  }

  // The generation of a font loaded with a new identity: 0 for a key's first identity, known while the cache has forgotten nothing, and for a font read again with no edit in the call; otherwise the next of the cache's count.
  private generationFor(known: boolean): number {
    if (!known && (!this.forgot || this.source.objects.objectRevision === this.firstRevision)) {
      return 0;
    }
    this.generations++;
    return this.generations;
  }

  /**
   * The model of the font `value` under `key`; `holder` is the number of an indirect object holding a direct `value` that the key does not name, an indirect ExtGState Font array.
   */
  font(value: PdfDirectObject, key: string, holder?: number): FontModel {
    const kept = this.fonts.get(key);
    let changed = false;
    if (kept !== undefined) {
      if (this.retention === 'whole-call') {
        return kept.model;
      }
      if (!this.stale(kept, kept.model.reads)) {
        this.fonts.delete(key);
        this.fonts.set(key, kept);
        return kept.model;
      }
      // An edit changed an object the model read: the model is dropped without a record, which the load would take back at once, and the font loaded again, charged its count first as a dropped font read again is.
      currentMeter().charge(kept.counted.bytes);
      this.release(key, kept);
      changed = true;
    }
    // Taken before the load's first read, so that an edit made during the load, by a CMap provider, is seen by the next check.
    const checked = this.source.objects.objectRevision;
    const dropped = this.dropped.get(key);
    if (dropped !== undefined) {
      currentMeter().charge(dropped.bytes);
      this.dropped.delete(key);
      this.droppedBytes -= droppedRecordBytes(dropped);
    }
    // A record that keeps none of the objects its model read is checked against those the cache's W and W2 lookups or tables built by its identity keep, if any.
    const same = dropped !== undefined && !changed && !this.stale(dropped, dropped.reads ?? dropped.shared ?? this.lineage(key, dropped.generation));
    const identity = same ? dropped.identity : {};
    const generation = same ? dropped.generation : this.generationFor(dropped !== undefined || changed);
    const counted: Counted = { bytes: 0 };
    const held = (bytes: number): void => {
      counted.bytes += bytes;
      if (this.fonts.get(key)?.counted === counted) {
        this.bytes += bytes;
        this.drop(key);
      }
    };
    const retention: Retention = { kept: true, onDrop: [] };
    const earlier = this.metrics.get(key);
    const metrics: MetricsSlot = { kept: earlier?.generation === generation ? earlier.metrics : undefined, built: undefined };
    const tablesKey = `${key}@${String(generation)}`;
    // A model takes the objects the models whose identity, lookups or tables it shares read, since what it shares was built from reads it does not repeat.
    const whole = this.retention === 'whole-call';
    const shared = (same ? (dropped.reads ?? dropped.shared) : undefined) ?? (metrics.kept === undefined ? this.tables.get(tablesKey)?.reads : earlier?.reads);
    const reads = shared ?? (whole ? NO_READS : new ReadSet());
    const recorder = whole ? undefined : new ReadRecorder(this, key, reads);
    if (recorder !== undefined) {
      this.noteHolders(recorder, key, holder);
    }
    const context: LoadContext = {
      source: recorder === undefined ? this.source : this.recordingSource,
      cmaps: this.cmaps,
      warnings: [],
      includeToUnicodeWarnings: this.diagnostics === 'all',
      held,
      counts: !whole,
      retention,
      tables: this.tables,
      tablesKey,
      metrics,
      reads,
      recorder,
    };
    const parts = { key, identity, generation, reads, loadRevision: checked };
    let loaded = false;
    let model: FontModel;
    try {
      // No closure is made here, since one made in this method would keep its variables for as long as the model's `held` keeps them.
      model = recorder === undefined ? loadFont(context, value, parts) : this.recording(recorder, loadFont, context, value, parts);
      loaded = true;
    } finally {
      // A load that fails after the font's kept model or record was let go leaves nothing of the generation it took, so a later load of the key takes a new one when the call was edited.
      if (!loaded && (dropped !== undefined || changed)) {
        this.forgot = true;
      }
    }
    if (recorder !== undefined) {
      recorder.seal();
      held(reads.modelBytes);
    }
    if (metrics.built !== undefined) {
      this.metrics.set(key, { generation, metrics: metrics.built, reads });
    }
    this.fonts.set(key, { model, counted, retention, checked });
    this.bytes += counted.bytes;
    this.drop(key);
    return model;
  }

  // Removes a kept model, keeping a record of it for the next read of its key, and empties what the model kept for reuse.
  // A record made in a call no edit was made in counts none of the objects its model read: with no edit since, it is the same font whatever it read, and after a later edit it is checked against those objects, which it keeps uncounted for a font whose models share decoded tables, or against what the cache's W and W2 lookups of the font keep, or else read again as a new font.
  private forget(key: string, kept: KeptFont): void {
    const { model, counted, checked } = kept;
    const edited = this.source.objects.objectRevision !== this.firstRevision;
    this.recordDrop({
      key,
      bytes: counted.bytes,
      identity: model.identity,
      generation: model.generation,
      reads: edited ? model.reads : undefined,
      checked,
      shared: edited || model.embeddedCmap === NO_TABLES.embeddedCmap ? undefined : model.reads,
      older: undefined,
      newer: undefined,
    });
    this.release(key, kept);
  }

  // Removes a kept model and empties what it kept for reuse.
  private release(key: string, { counted, retention }: KeptFont): void {
    this.fonts.delete(key);
    this.bytes -= counted.bytes;
    retention.kept = false;
    for (const empty of retention.onDrop) {
      empty();
    }
  }

  // Drops the least recently read models other than `key` until the counted bytes are within the bound.
  private drop(key: string): void {
    if (this.retention === 'whole-call') {
      return;
    }
    for (const [oldest, kept] of this.fonts) {
      if (this.bytes <= MAX_FONT_CACHE_BYTES) {
        break;
      }
      if (oldest !== key) {
        this.forget(oldest, kept);
      }
    }
  }

  // Makes room before storing the record, charging each forgotten count so that a later reload charges only the load and takes a new identity.
  private recordDrop(record: DroppedRecord): void {
    const size = droppedRecordBytes(record);
    while (this.droppedBytes + size > MAX_DROPPED_RECORD_BYTES) {
      const oldest = this.dropped.oldest();
      this.forgot = true;
      if (oldest === undefined) {
        currentMeter().charge(record.bytes);
        return;
      }
      currentMeter().charge(oldest.bytes);
      this.dropped.delete(oldest.key);
      this.droppedBytes -= droppedRecordBytes(oldest);
    }
    this.dropped.set(record);
    this.droppedBytes += size;
  }
}
