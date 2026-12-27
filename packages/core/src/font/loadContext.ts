import type { EditedObjects } from '../document/editedObjects.ts';
import type { HeldCount } from '../error/heldCount.ts';
import type { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import type { CMapProblem } from './cmap/cmapProblems.ts';
import type { CMapResolver } from './cmap/cmapResolver.ts';
import type { FontWarning, VerticalMetrics } from './fontModel.ts';
import type { FontSource } from './fontValues.ts';
import type { ReadSet } from './readSet.ts';
import type { CmapReading } from './trueType/cmapTable.ts';
import type { GlyphBoundsReading } from './trueType/glyphBounds.ts';

import { currentMeter } from '../operation/operation.ts';

/** The warnings of a CMap the font uses, read from the CMap's problems whenever the model's warnings are read, so that fonts sharing a CMap share what it keeps of its damage. */
export type CMapWarnings = () => Iterable<FontWarning>;

/** A CMap's problems as the warnings of one font, each charged as it is read when `context` charges them (LoadContext `chargesCMapProblems`), so that every read of every font's warnings pays for the problems it walks. */
export function* cmapWarnings(context: LoadContext, problems: Iterable<CMapProblem>, warning: (problem: CMapProblem) => FontWarning): Generator<FontWarning> {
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
  // Reports bytes the model keeps, counted as the constants of modelBytes.ts describe (`FONT_BYTES`): at load, and as the model grows.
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

/** Runs a read a model makes after its load with the objects it dereferences recorded into the model's ReadSet. */
export const laterWith = <T>(recording: Recording | undefined, read: () => T): T =>
  recording === undefined ? read() : recording.recorder.recording(recording.reads, read);
