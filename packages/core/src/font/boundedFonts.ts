import type { EditedObjects } from '../document/editedObjects.ts';
import type { HeldCount, HeldMultiplier } from '../error/heldCount.ts';
import type { PdfDirectObject } from '../object/pdfObject.ts';
import type { HeldBytes } from '../operation/heldBytes.ts';
import type { CMapResolver } from './cmap/cmapResolver.ts';
import type { DirectFontComparisons, KeptDirectValue } from './directFontValues.ts';
import type { FontCache, FontCacheHeld, FontDiagnostics } from './fontCache.ts';
import type { FontDropListener, SharedLoadContext } from './fontKeeping.ts';
import type { FontModel } from './fontModel.ts';
import type { FontSource } from './fontValues.ts';
import type { CidMetrics, LoadContext, MetricsSlot, ReadRecorder, Residency } from './loadContext.ts';

import { HeldMirror, TakenCount } from '../error/heldCount.ts';
import { currentMeter } from '../operation/operation.ts';

import { DirectFontValues } from './directFontValues.ts';
import { instanceKey } from './drawFont.ts';
import { DroppedFontRecords } from './droppedFontRecords.ts';
import { DropListeners, sharedLoadContext } from './fontKeeping.ts';
import { loadFont } from './loadFont.ts';
import { BYTES_OBJECT_BYTES } from './modelBytes.ts';
import { ReadSet } from './readSet.ts';

/** The counted bytes of fonts a FontCache keeps (see `FontCache`). */
export const MAX_FONT_CACHE_BYTES: number = 16 * 1024 * 1024;

/** What a held-bytes ledger with a bound of its own counts what a FontCache takes through FontCacheHeld `kept` at: 1.15 times what it takes, above the 18.3 MiB the kept models were measured to hold at 16 MiB counted, 1.03 times their count beside the ReadSet and entry of each, which their count leaves out and which add up to 1.9 MiB in a cache full of fonts (BoundedFonts; docs/rendering.md, Memory); the records of dropped fonts, measured at 1.03 times their count, are counted at the same figure, which covers them. */
export const FONT_CACHE_HELD: HeldMultiplier = { numerator: 115, denominator: 100 };

/** Has a `whole-call` cache take what it keeps through a call's ledger, as an elastic holder that drops fonts for the call's others, until the function returned is called; undefined without a ledger. */
export const holdWholeCallFonts = (fonts: Pick<FontCache, 'holdIn' | 'dropHeld'>, holding: HeldBytes | undefined): (() => void) | undefined => {
  if (holding === undefined) {
    return undefined;
  }
  const drop = (bytes: number): void => {
    fonts.dropHeld(bytes);
  };
  return fonts.holdIn(holding.elastic('The font cache', drop, 'call', FONT_CACHE_HELD));
};

/** Why a FontCache reads a font: `selection` for a selection by content and every other read, and `released` for the first read of a font again for a selection of the content interpreter after its reserve of dropped fonts let the font go, which the cache charges without the count of the font's record, since it makes again the reads of the Tf or gs that made the selection (see `FontCache`). */
export type FontRead = 'selection' | 'released';

// The counted bytes of one model, reported at load and as it grows.
interface Counted {
  bytes: number;
}

// A kept font with the object revision of its last check and what it keeps of the value it was read from (KeptDirectValue).
interface KeptFont extends KeptDirectValue {
  readonly model: FontModel;
  readonly counted: Counted;
  readonly residency: Residency;
  checked: number;
  // The arrays its count took as shared only because an edit held them (LoadContext `sharedByEdits`) and an edit still held at the last revision of the counts, a reference to each held outside the count.
  readonly sharedByEdits: Array<Uint8Array>;
}

/**
 * The fonts of a `least-recently-used` FontCache: kept up to MAX_FONT_CACHE_BYTES counted bytes, each checked against the edits made since its last read.
 * A model that grows past the bound drops other models, least recent first, and never itself, so the cache holds at most MAX_FONT_CACHE_BYTES plus its largest model, which the document's limits bound: at most MAX_CACHED_CODES glyphs, about 9 MiB; a CIDToGIDMap of at most `maxDecodedBytes`; the values of its dictionaries, each parsed object of at most `maxObjectValues` values; and in `extractText` the texts it reads, which are charged.
 *
 * A composite font's W and W2 lookups are built once for each identity serial of its key, each entry charged as it is built, and a TrueType program a model reads is decoded once for each identity serial of its key, its decoding charged.
 * The cache keeps for the call, outside the count, the lookups each font last built and every program it decoded, so that only those charges bound them, though a cache given a `programs` count takes each program it keeps through it as it decodes, each buffer the decode writes before it is allocated, and keeps it taken at its decoded length unless it is a view of a file held in memory.
 * The CMaps the resolver parses are kept for the call too, and charged as they are parsed.
 *
 * Beside what it counts, a model holds the ReadSet of the objects its reads decided it from, at most 336 bytes whatever it read and 96 bytes for one range, which a simple font's read gives, and its entry keeps the object revision of its last check and what it keeps of the value it was read from: measured on Node 26, these add about 140 bytes to a kept simple font whose set holds one range, 3 percent of its count, and about 370 to 400 bytes to a font whose set holds 16 ranges, 1.9 MiB in a cache full of such fonts.
 */
export class BoundedFonts implements ReadRecorder {
  private readonly source: FontSource & { readonly objects: EditedObjects };
  private readonly shared: SharedLoadContext;
  // In order of use, least recent first.
  private readonly fonts = new Map<string, KeptFont>();
  // Whether the cache forgot a record, or dropped a model without keeping its record, so that a font read with no record may have been read before.
  private forgot = false;
  private readonly records = new DroppedFontRecords(() => {
    this.forgot = true;
  });
  // The object revision when the cache was made, and the last serial it gave.
  private readonly firstRevision: number;
  private serials = 0;
  // The cache's source, which records each dereference into the ReadSet of the read in progress, and that set.
  private readonly recordingSource: FontSource;
  private current: ReadSet | undefined;
  // The W and W2 lookups of each composite font the cache has loaded, built at its last successful load, with the identity serial of that load.
  private readonly metrics = new Map<string, { readonly identitySerial: number; readonly metrics: CidMetrics }>();
  private readonly values = new DirectFontValues();
  private bytes = 0;
  // The object revision at the last revision of the kept models' counts (`revise`), and the kept fonts whose counts took an array as shared because an edit held it.
  private revised: number;
  private readonly sharing = new Set<KeptFont>();
  /** The comparisons of direct font values the cache has made (DirectFontValues `compared`). */
  readonly compared: DirectFontComparisons;
  private readonly dropListeners = new DropListeners();
  private readonly held: HeldCount | undefined;
  // The bytes taken through FontCacheHeld `metrics` for the W and W2 lookups of every load that succeeded, kept until releaseHeld, since a lookup the map no longer keeps can still be held by a model the content draws with.
  private heldMetrics = 0;
  // What is taken through FontCacheHeld `kept` for the kept models and the records of dropped fonts, moved to what they count as the cache grows and drops.
  private readonly heldKept: HeldMirror;
  // What is taken through FontCacheHeld `programs` for the TrueType programs the store of embedded tables keeps for the call.
  private readonly heldPrograms: TakenCount | undefined;

  constructor(source: FontSource & { readonly objects: EditedObjects }, cmaps: CMapResolver, diagnostics: FontDiagnostics, held: FontCacheHeld) {
    this.source = source;
    this.held = held.metrics;
    this.heldKept = new HeldMirror(held.kept);
    this.heldPrograms = held.programs === undefined ? undefined : new TakenCount(held.programs);
    this.shared = sharedLoadContext(source.objects, cmaps, diagnostics);
    this.compared = this.values.compared;
    this.firstRevision = source.objects.objectRevision;
    this.revised = this.firstRevision;
    const { objects } = source;
    // Each dereference is recorded before it is made, so that one that throws or resolves to null is recorded too: an object added later can make a reference that resolved to null resolve.
    this.recordingSource = {
      maxDecodedBytes: source.maxDecodedBytes,
      maxNesting: source.maxNesting,
      objects: {
        deref: value => {
          if (value?.kind === 'reference') {
            this.current?.add(value.objectNumber);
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

  /** Gives back what the cache took through the counts it was made with (FontCacheHeld), `metrics` for the W and W2 lookups it keeps, `kept` for its models and records and `programs` for the programs it keeps, when its call ends. */
  releaseHeld(): void {
    this.held?.release(this.heldMetrics);
    this.heldMetrics = 0;
    this.heldKept.to(0);
    this.heldPrograms?.release(this.heldPrograms.bytes);
  }

  /** Calls `listener` with each model the cache drops, and the bytes the model counted then, until the function returned is called. */
  onDrop(listener: FontDropListener): () => void {
    return this.dropListeners.add(listener);
  }

  /** Runs `read` on `args` with the dereferences of the cache's recording source recorded into `reads`. */
  recording<A extends ReadonlyArray<unknown>, T>(reads: ReadSet, read: (...args: A) => T, ...args: A): T {
    const previous = this.current;
    this.current = reads;
    try {
      return read(...args);
    } finally {
      this.current = previous;
    }
  }

  // Whether an edit since the entry's last check changed an object its model read; one that did not moves the check to the current object revision. It asks one question for each object edited since the last check, and none when no edit was made, and charges a processed byte for each entry of the edit log it reads (EditedObjects `changedSince`), at most twice the objects changed since the document's last trailer edit or adoption, however few of them were edited since the check.
  private stale(entry: KeptFont): boolean {
    const { objects } = this.source;
    const { reads } = entry.model;
    if (entry.checked === objects.objectRevision) {
      return false;
    }
    const changed = reads === undefined || objects.changedSince(entry.checked, number => reads.has(number), currentMeter());
    if (!changed) {
      entry.checked = objects.objectRevision;
    }
    return changed;
  }

  // After an edit, compare a new direct value with the one the font was read from and remember each equal value for this entry. References are compared by object number and generation without following them, since the model's reads recorded what they name.
  private sameValue(entry: KeptFont, value: PdfDirectObject): boolean {
    return value.kind === 'reference' || this.source.objects.objectRevision === this.firstRevision || this.values.same(entry, value);
  }

  // The serial of a font loaded with a new identity: 0 for a key's first identity, known while the cache has forgotten nothing, and for a font read again with no edit in the call; otherwise the next of the cache's count.
  private serialFor(known: boolean): number {
    if (!known && (!this.forgot || this.source.objects.objectRevision === this.firstRevision)) {
      return 0;
    }
    this.serials++;
    return this.serials;
  }

  // After an edit, adds to a kept model's count BYTES_OBJECT_BYTES and the length of each array its count took as shared because an edit held it, once no edit holds it, so that the count is what a load would count with the edits as they are; it charges a processed byte for each array it asks about, then, when a count grew, drops models past the bound other than `key`'s.
  private revise(key: string): void {
    const { objects } = this.source;
    const revision = objects.objectRevision;
    if (revision === this.revised) {
      return;
    }
    this.revised = revision;
    let asked = 0;
    let grown = 0;
    for (const kept of this.sharing) {
      const arrays = kept.sharedByEdits;
      asked += arrays.length;
      let held = 0;
      let added = 0;
      for (const bytes of arrays) {
        if (objects.sharesName(bytes)) {
          arrays[held] = bytes;
          held++;
        } else {
          added += BYTES_OBJECT_BYTES + bytes.length;
        }
      }
      arrays.length = held;
      if (held === 0) {
        this.sharing.delete(kept);
      }
      kept.counted.bytes += added;
      grown += added;
    }
    currentMeter().charge(asked);
    if (grown > 0) {
      this.bytes += grown;
      this.drop(key);
    }
  }

  font(value: PdfDirectObject, key: string, read: FontRead): FontModel {
    const kept = this.fonts.get(key);
    let changed = false;
    this.revise(key);
    if (kept !== undefined) {
      if (!this.stale(kept) && this.sameValue(kept, value)) {
        this.fonts.delete(key);
        this.fonts.set(key, kept);
        return kept.model;
      }
      // An edit changed an object the model read, or the font's value: the model is dropped without a record, which the load would take back at once, and the font loaded again, charged its count first as a dropped font read again is.
      currentMeter().charge(kept.counted.bytes);
      this.release(key, kept);
      changed = true;
    }
    // Taken before the load's first read, so that an edit made during the load, by a CMap provider, is seen by the next check.
    const checked = this.source.objects.objectRevision;
    const record = this.records.take(key, read === 'selection');
    // A record keeps the ReadSet of its identity but no value: it is the same font only with no edit at all since its model's last check, since the set can grow after the drop through a model the content still draws with, and a direct font only with no edit in the call, since the record keeps no value to compare the selection's dictionary with.
    const same = record !== undefined && record.checked === checked && (value.kind === 'reference' || checked === this.firstRevision);
    const identity = same ? record.identity : {};
    const identitySerial = same ? record.identitySerial : this.serialFor(record !== undefined || changed);
    const counted: Counted = { bytes: 0 };
    const held = (bytes: number): void => {
      counted.bytes += bytes;
      if (this.fonts.get(key)?.counted === counted) {
        this.bytes += bytes;
        this.drop(key);
      }
    };
    const residency: Residency = { kept: true, onDrop: [] };
    const earlier = this.metrics.get(key);
    const metrics: MetricsSlot = { kept: earlier?.identitySerial === identitySerial ? earlier.metrics : undefined, built: undefined };
    const tablesKey = instanceKey({ key, identitySerial });
    // A model that shares the identity of the one it replaces must give what that model gave, which the objects that model read after its load, such as its glyph procedures, decided too, and takes the lookups and tables earlier models of the identity built: it records into the ReadSet those models recorded into, which the record kept. Serial 0 once the cache has forgotten a record, which a model of its key read before may have had, takes the lookups and tables earlier models of the serial built, from reads no set it can share recorded, so its set holds every number. No other load meets lookups or tables of its serial: any other serial is new, and serial 0 without a forgotten record is the key's first, since a model of the key that left the cache either left a record, which makes the next load take the identity or a new serial, or set `forgot`, and a load that fails builds neither.
    const reads = (same ? record.reads : undefined) ?? new ReadSet();
    if (!same && identitySerial === 0 && this.forgot) {
      reads.everything();
    }
    const metricsHeld = this.held === undefined ? undefined : new TakenCount(this.held);
    const streamHeld = this.held === undefined ? undefined : new TakenCount(this.held);
    const context: LoadContext = {
      ...this.shared,
      source: this.recordingSource,
      warnings: [],
      held,
      counts: true,
      compares: true,
      sharedByEdits: [],
      residency,
      tablesKey,
      identity,
      metrics,
      metricsHeld,
      streamHeld,
      programsHeld: this.heldPrograms,
      recording: { reads, recorder: this },
    };
    const parts = { key, identity, identitySerial, reads, loadRevision: checked };
    let loaded = false;
    let model: FontModel;
    try {
      // No closure is made here, since one made in this method would keep its variables for as long as the model's `held` keeps them.
      model = this.recording(reads, loadFont, context, value, parts);
      loaded = true;
    } finally {
      // A load that fails after the font's kept model or record was let go leaves nothing of the serial it took, so a later load of the key takes a new one when the call was edited.
      if (!loaded && (record !== undefined || changed)) {
        this.forgot = true;
      }
      // A load that fails keeps none of the lookups it built, nor the CIDToGIDMap it decoded.
      if (metricsHeld !== undefined) {
        if (loaded) {
          this.heldMetrics += metricsHeld.bytes;
        } else {
          metricsHeld.release(metricsHeld.bytes);
        }
      }
      if (!loaded) {
        streamHeld?.release(streamHeld.bytes);
      }
    }
    if (metrics.built !== undefined) {
      this.metrics.set(key, { identitySerial, metrics: metrics.built });
    }
    const entry: KeptFont = {
      model,
      counted,
      residency,
      checked,
      value: this.values.keep(value, model),
      equal: undefined,
      sharedByEdits: context.sharedByEdits,
    };
    this.fonts.set(key, entry);
    if (entry.sharedByEdits.length > 0) {
      this.sharing.add(entry);
    }
    this.bytes += counted.bytes;
    // The CIDToGIDMap stays taken until here, where what the model counts, the map among it, is taken in its place.
    streamHeld?.release(streamHeld.bytes);
    this.drop(key);
    return model;
  }

  // Removes a kept model, keeping a record of it for the next read of its key, and empties what the model kept for reuse.
  private forget(key: string, kept: KeptFont): void {
    const { model, counted, checked } = kept;
    this.records.add({
      key,
      bytes: counted.bytes,
      identity: model.identity,
      identitySerial: model.identitySerial,
      reads: model.reads,
      checked,
      older: undefined,
      newer: undefined,
    });
    this.release(key, kept);
  }

  // Removes a kept model and empties what it kept for reuse.
  private release(key: string, kept: KeptFont): void {
    const { model, counted, residency } = kept;
    this.fonts.delete(key);
    this.sharing.delete(kept);
    kept.sharedByEdits.length = 0;
    this.bytes -= counted.bytes;
    // Given back before the drop listeners run, so that a model the selections' reserve takes is not counted by both at once.
    this.heldKept.to(this.bytes + this.records.size);
    this.dropListeners.drop(model, counted.bytes, residency);
  }

  // Drops the least recently read models other than `key` until the counted bytes are within the bound, then moves what is taken through FontCacheHeld `kept` to what the models and records count.
  private drop(key: string): void {
    for (const [oldest, kept] of this.fonts) {
      if (this.bytes <= MAX_FONT_CACHE_BYTES) {
        break;
      }
      if (oldest !== key) {
        this.forget(oldest, kept);
      }
    }
    this.heldKept.to(this.bytes + this.records.size);
  }
}
