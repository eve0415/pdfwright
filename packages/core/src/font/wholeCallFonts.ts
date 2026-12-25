import type { EditedObjects } from '../document/editedObjects.ts';
import type { HeldCount } from '../error/heldCount.ts';
import type { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import type { PdfDirectObject } from '../object/pdfObject.ts';
import type { FontDropListener } from './boundedFonts.ts';
import type { CMapResolver } from './cmap/cmapResolver.ts';
import type { DirectFontComparisons } from './directFontValues.ts';
import type { FontDiagnostics } from './fontCache.ts';
import type { FontModel } from './fontModel.ts';
import type { FontSource } from './fontValues.ts';
import type { Residency, StoredTables } from './loadFont.ts';

import { TakenCount } from '../error/heldCount.ts';
import { currentMeter } from '../operation/operation.ts';

import { instanceKey } from './drawFont.ts';
import { loadFont } from './loadFont.ts';

// What a model reports to `held` with no count to take it through.
const nothing = (): void => undefined;

/** The count a `whole-call` FontCache takes what its kept models count through, an elastic holder of the call's own in its held-bytes ledger (HeldAccount), counting at a multiplier. */
export interface WholeCallCount extends HeldCount {
  /** What the ledger counts for the bytes taken, after the multiplier. */
  readonly countedBytes: number;
  /** Whether bytes more fit once the ledger's other elastic holders have dropped what they keep. */
  fitsAfterDropping(bytes: number): boolean;
}

// A kept model, its counted bytes, reported at load and as it grows, and what it keeps for reuse.
interface KeptModel {
  readonly model: FontModel;
  readonly counted: { bytes: number };
  readonly residency: Residency;
}

/** The fonts of a `whole-call` FontCache: every font it reads, kept to the end of the call and read once for each key, unless the count it holds them in asks it to drop some (see `FontCache`). */
export class WholeCallFonts {
  private readonly source: FontSource & { readonly objects: EditedObjects };
  private readonly cmaps: CMapResolver;
  private readonly includeToUnicodeWarnings: boolean;
  private readonly unicodeMaps: 'read' | 'skip';
  // In order of use, least recent first.
  private readonly fonts = new Map<string, KeptModel>();
  // The embedded tables of each font, by key.
  private readonly tables = new Map<string, StoredTables>();
  // The mark the models of each font dictionary written with a direct W or W2 array in its descendant share (FontModel `written`).
  private readonly origins = new WeakMap<PdfDictionaryEntries, object>();
  private readonly dropListeners = new Set<FontDropListener>();
  // The count the kept models are taken through, and the bytes taken.
  private holding: WholeCallCount | undefined = undefined;
  private taken = 0;
  // The key of the model whose bytes are being taken, which a drop the ledger asks for meanwhile leaves alone, since its bytes are not all taken yet.
  private taking: string | undefined = undefined;
  /** No comparison: a whole-call cache reads no font again after an edit. */
  readonly compared: DirectFontComparisons = { comparisons: 0, steps: 0 };

  constructor(source: FontSource & { readonly objects: EditedObjects }, cmaps: CMapResolver, diagnostics: FontDiagnostics) {
    this.source = source;
    this.cmaps = cmaps;
    this.includeToUnicodeWarnings = diagnostics === 'all';
    this.unicodeMaps = diagnostics === 'glyph-outlines' ? 'skip' : 'read';
  }

  /** Calls `listener` with each model the cache drops, and the bytes the model counted then, until the function returned is called. */
  onDrop(listener: FontDropListener): () => void {
    this.dropListeners.add(listener);
    return () => {
      this.dropListeners.delete(listener);
    };
  }

  /** Gives back what the cache took through the count it holds its models in. */
  releaseHeld(): void {
    this.holding?.release(this.taken);
    this.taken = 0;
  }

  /**
   * Takes what each font loaded from now on counts through `count`, until the function returned is called, which gives it back: at its load, the W and W2 lookups as the load builds them and a CIDToGIDMap stream as the load decodes it, each buffer before it is allocated, until the model's count, which includes them, is taken in their place, and as the model grows, reserving it, which makes the ledger's other elastic holders drop what they keep for it, after dropping the models read least recently, other than the one growing, that it does not fit beside once they have; the count refuses a model that does not fit alone. `dropHeld` drops models another holder needs room for.
   */
  holdIn(count: WholeCallCount): () => void {
    this.holding = count;
    return () => {
      this.releaseHeld();
      this.holding = undefined;
    };
  }

  /** Drops the models read least recently, other than one whose bytes are being taken, until the count holds `bytes` fewer, as it counts them, or none is left. */
  dropHeld(bytes: number): void {
    const holding = this.holding;
    if (holding === undefined) {
      return;
    }
    const target = holding.countedBytes - bytes;
    for (const [key, kept] of this.fonts) {
      if (holding.countedBytes <= target) {
        return;
      }
      if (key !== this.taking) {
        this.drop(key, kept);
      }
    }
  }

  // Drops a kept model, gives back what it counted, empties what it kept for reuse and charges the running operation its count, so that a font dropped and read again in turn is charged for each load.
  private drop(key: string, { model, counted, residency }: KeptModel): void {
    this.fonts.delete(key);
    this.taken -= counted.bytes;
    // Given back before the drop listeners run, so that a model the selections' reserve takes is not counted by both at once.
    this.holding?.release(counted.bytes);
    residency.kept = false;
    for (const empty of residency.onDrop) {
      empty();
    }
    for (const listener of this.dropListeners) {
      listener(model, counted.bytes);
    }
    currentMeter().charge(counted.bytes);
  }

  // Gives back `bytes` that `take` took through the count.
  private give(bytes: number): void {
    this.holding?.release(bytes);
    this.taken -= bytes;
  }

  // Takes `bytes` more of the model of `key` through the count, which makes the ledger's other elastic holders drop what they keep for them, first dropping the models read least recently, other than that one, past what those can give back.
  private take(key: string, bytes: number): void {
    const holding = this.holding;
    if (holding === undefined) {
      return;
    }
    const previous = this.taking;
    this.taking = key;
    try {
      for (const [other, kept] of this.fonts) {
        if (holding.fitsAfterDropping(bytes)) {
          break;
        }
        if (other !== key) {
          this.drop(other, kept);
        }
      }
      holding.reserve(bytes);
      this.taken += bytes;
    } finally {
      this.taking = previous;
    }
  }

  font(value: PdfDirectObject, key: string): FontModel {
    const kept = this.fonts.get(key);
    if (kept !== undefined) {
      this.fonts.delete(key);
      this.fonts.set(key, kept);
      return kept.model;
    }
    const counted = { bytes: 0 };
    const residency: Residency = { kept: true, onDrop: [] };
    const held = (bytes: number): void => {
      if (this.fonts.get(key)?.counted === counted) {
        this.take(key, bytes);
      }
      counted.bytes += bytes;
    };
    const counts = this.holding !== undefined;
    // What the load takes before its model is counted: the W and W2 lookups as it builds them and a CIDToGIDMap stream as its decoder writes it, each buffer before it is allocated, taken as `take` takes the model's bytes, and given back below, right before the model's count, which includes them, is taken in their place.
    const loadHeld = counts
      ? new TakenCount({
          reserve: bytes => {
            this.take(key, bytes);
          },
          release: bytes => {
            this.give(bytes);
          },
        })
      : undefined;
    // The W and W2 lookups a load builds are held by its model alone, so they are counted with it.
    const metricsHeld: HeldCount = {
      reserve: bytes => {
        loadHeld?.reserve(bytes);
        counted.bytes += bytes;
      },
      release: bytes => {
        loadHeld?.release(bytes);
        counted.bytes -= bytes;
      },
    };
    const identity = {};
    let model: FontModel;
    try {
      model = loadFont(
        {
          source: this.source,
          cmaps: this.cmaps,
          warnings: [],
          includeToUnicodeWarnings: this.includeToUnicodeWarnings,
          unicodeMaps: this.unicodeMaps,
          chargesCMapProblems: this.includeToUnicodeWarnings,
          held: counts ? held : nothing,
          counts,
          compares: false,
          sharesName: this.source.objects.sharesName,
          sharedByEdits: [],
          residency,
          tables: this.tables,
          tablesKey: instanceKey({ key, identitySerial: 0 }),
          identity,
          origins: this.origins,
          metrics: { kept: undefined, built: undefined },
          metricsHeld: counts ? metricsHeld : undefined,
          mapHeld: loadHeld,
          programsHeld: undefined,
          recording: undefined,
        },
        value,
        { key, identity, identitySerial: 0, reads: undefined, loadRevision: this.source.objects.objectRevision },
      );
    } finally {
      // A load that fails keeps nothing it took.
      loadHeld?.release(loadHeld.bytes);
    }
    const entry: KeptModel = { model, counted, residency };
    this.fonts.set(key, entry);
    try {
      this.take(key, counted.bytes);
    } catch (error: unknown) {
      // A model refused is not kept, and is read again at its next use.
      this.fonts.delete(key);
      residency.kept = false;
      throw error;
    }
    return model;
  }
}
