import type { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import type { PdfDirectObject, PdfObject } from '../object/pdfObject.ts';
import type { CMap, CodespaceBudget } from './cmap/cmap.ts';
import type { CMapResult } from './cmap/cmapResolver.ts';
import type { CMapCode } from './cmap/mappingTable.ts';
import type { DescendantFont, FontEncodingSummary, FontGlyph, FontModel, FontString, VerticalMetrics } from './fontModel.ts';
import type { FontSource } from './fontValues.ts';
import type { CidMetrics, LoadContext, Residency } from './loadContext.ts';
import type { Loaded, ModelParts } from './modelParts.ts';

import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { unreadable } from '../error/unreadable.ts';
import { latin1, latin1Bytes, nameOf, presentValue } from '../object/objectValues.ts';
import { pdfName } from '../object/pdfObject.ts';

import { cidToGid, cidVertical, cidWidths, collectionOf, descendantOf } from './compositeFont.ts';
import { embeddedTablesOf, noteProgram } from './embeddedTables.ts';
import { capHeight, readDescriptor, verticalExtent } from './fontDescriptor.ts';
import { cmapWarnings } from './loadContext.ts';
import { COMPOSITE_GLYPH_BYTES, STRING_COMPOSITE_GLYPH_BYTES, STRING_GLYPH_STORE_BYTES, Taken } from './modelBytes.ts';
import { THOUSANDTH } from './modelParts.ts';

const ENCODING = pdfName('Encoding').bytes;
const CMAP_NAME = pdfName('CMapName').bytes;
const CID_SYSTEM_INFO = pdfName('CIDSystemInfo').bytes;
const ORDERING = pdfName('Ordering').bytes;

// 9.10.2 names the character collections whose registry–ordering–UCS2 maps give text: "Adobe-GB1, Adobe-CNS1, Adobe-Japan1, or Adobe-Korea1".
const STANDARD_ORDERINGS = new Set(['GB1', 'CNS1', 'Japan1', 'Korea1']);

const codeBytes = (code: CMapCode): Uint8Array => {
  const bytes = new Uint8Array(code.length);
  let { value } = code;
  for (let index = code.length - 1; index >= 0; index--) {
    bytes[index] = value % 256;
    value = Math.floor(value / 256);
  }
  return bytes;
};

/** The codes whose glyphs a composite font keeps for reuse; a code shown past them is split again at each string that shows it. */
export const MAX_CACHED_CODES: number = 16_384;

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

/** The parts of the model of a Type 0 font. */
export const compositeModel = (context: LoadContext, loaded: Loaded): ModelParts => {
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
