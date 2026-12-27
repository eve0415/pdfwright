import type { ElasticCount } from '../error/heldCount.ts';
import type { PdfDirectObject } from '../object/pdfObject.ts';
import type { HeldAccount } from '../operation/heldBytes.ts';
import type { ByteSource } from '../parse/byteSource.ts';
import type { DocumentInternals } from './documentInternals.ts';
import type { EditedObjects, ObjectChange } from './editedObjects.ts';

import { isUint8Array } from '../bytes/isUint8Array.ts';
import { forEachStoredEntry } from '../object/pdfDictionaryEntries.ts';
import { isSourceStreamBytes, streamDescriptorBytes } from '../object/streamBytes.ts';
import { HeldBytes } from '../operation/heldBytes.ts';
import {
  OPERAND_ARRAY_BYTES,
  OPERAND_BYTE_ARRAY_BYTES,
  OPERAND_DICTIONARY_BYTES,
  OPERAND_ENTRY_BYTES,
  OPERAND_REFERENCE_BYTES,
  OPERAND_SCALAR_BYTES,
  OPERAND_SLOT_BYTES,
} from '../parse/contentOperations.ts';
import { LOAD_WARNING_BYTES } from '../xref/loadHeld.ts';

/** The bytes an edited object's entry is counted at beside its value: its slot in the map of changes and the change object, which holds the generation and the value. */
export const EDIT_ENTRY_BYTES = 128;

// What one edited object is counted at beside its value, or its stream's dictionary, and that value: a stream's data is counted here and not kept.
interface CountedEdit {
  readonly bytes: number;
  readonly value: PdfDirectObject | undefined;
}

const countedEdit = (change: ObjectChange, source: ByteSource): CountedEdit => {
  if ('deleted' in change) {
    return { bytes: EDIT_ENTRY_BYTES, value: undefined };
  }
  const { value } = change;
  if (value.kind !== 'stream') {
    return { bytes: EDIT_ENTRY_BYTES, value };
  }
  const { data } = value;
  const kept = isUint8Array(data)
    ? source.holds(data)
      ? 0
      : data.byteLength
    : streamDescriptorBytes(isSourceStreamBytes(data) ? data.spanCount : data.spans.length);
  return { bytes: EDIT_ENTRY_BYTES + kept, value: { kind: 'dictionary', entries: value.dictionary } };
};

// The figure of one document's edited objects, brought up to date at each question from the objects changed since the last, so that a call costs what was edited since the call before and not every edit.
class EditedObjectsFigure {
  private bytes = 0;
  private revision = 0;
  private edits = new Map<number, CountedEdit>();
  // The number of places the counted values hold each array's items and each dictionary's entries at.
  private places = new WeakMap<object, number>();

  at(objects: EditedObjects): number {
    const { changes, store } = objects;
    const changed = new Set<number>();
    const all = objects.changedSince(this.revision, number => {
      changed.add(number);
      return false;
    });
    this.revision = objects.latestRevision;
    if (all) {
      this.bytes = 0;
      this.edits = new Map();
      this.places = new WeakMap();
    }
    for (const number of all ? changes.keys() : changed) {
      const change = changes.get(number);
      const earlier = this.edits.get(number);
      // The new value is counted before the earlier one is taken off, so that what the two share is walked for neither.
      if (change === undefined) {
        this.edits.delete(number);
      } else {
        const edit = countedEdit(change, store.source);
        this.edits.set(number, edit);
        this.count(edit, 1);
      }
      if (earlier !== undefined) {
        this.count(earlier, -1);
      }
    }
    return this.bytes;
  }

  // Counts the edit, or takes it off. Its values are walked with a stack of its own, the parts of an array or a dictionary only when it takes the first place or leaves the last.
  private count(edit: CountedEdit, places: 1 | -1): void {
    let bytes = edit.bytes;
    const pending = edit.value === undefined ? [] : [edit.value];
    for (let item = pending.pop(); item !== undefined; item = pending.pop()) {
      bytes += OPERAND_SLOT_BYTES;
      switch (item.kind) {
        case 'null':
        case 'boolean':
        case 'integer':
        case 'real':
          bytes += OPERAND_SCALAR_BYTES;
          break;
        case 'reference':
          bytes += OPERAND_REFERENCE_BYTES;
          break;
        case 'name':
        case 'string':
        case 'invalid':
          bytes += OPERAND_BYTE_ARRAY_BYTES + item.bytes.length;
          break;
        case 'array':
          if (this.moved(item.items, places)) {
            bytes += OPERAND_ARRAY_BYTES + item.items.length * OPERAND_SLOT_BYTES;
            for (const entry of item.items) {
              pending.push(entry);
            }
          }
          break;
        case 'dictionary':
          if (this.moved(item.entries, places)) {
            bytes += OPERAND_DICTIONARY_BYTES;
            forEachStoredEntry(item.entries, (key, entry) => {
              bytes += OPERAND_ENTRY_BYTES + OPERAND_BYTE_ARRAY_BYTES + 2 * key.length;
              pending.push(entry);
            });
          }
          break;
      }
    }
    this.bytes += places * bytes;
  }

  // Adds a place that holds the container or takes one away, and whether it is the first or the last.
  private moved(container: object, places: 1 | -1): boolean {
    const before = this.places.get(container) ?? 0;
    if (before + places === 0) {
      this.places.delete(container);
      return true;
    }
    this.places.set(container, before + places);
    return before === 0;
  }
}

const figures = new WeakMap<EditedObjects, EditedObjectsFigure>();

/**
 * The bytes the document's edited objects are counted at: EDIT_ENTRY_BYTES each, a deletion included, and each value as the content interpreter counts an operand (`operandHeldBytes`), a stream as its dictionary and its data, the data's bytes unless it is a view of the source, which the document holds anyway, or the views a segmented one keeps.
 * An array's items or a dictionary's entries that several values share are counted once, so that values sharing their parts cannot make the walk longer than the parts it counts.
 */
export const editedObjectsHeldBytes = (objects: EditedObjects): number => {
  let figure = figures.get(objects);
  if (figure === undefined) {
    figure = new EditedObjectsFigure();
    figures.set(objects, figure);
  }
  return figure.at(objects);
};

// The innermost ledger of a bounded call running on each document, which a call on the document started inside it nests its own ledger in.
const running = new WeakMap<DocumentInternals, HeldBytes>();

/**
 * The holders of the document that no earlier call changes, each with what it is named in a refusal and its size now: the cross-reference index, at the bytes of its slots (ObjectIndex.heldBytes); the warnings the document kept when loading returned, at LOAD_WARNING_BYTES each, those later operations added being left out, as the 1,024 the document keeps at most bound them; and the edited objects, as editedObjectsHeldBytes counts them.
 */
export const documentHolders = (parts: DocumentInternals): ReadonlyArray<readonly [string, number]> => {
  const { store } = parts.objects;
  return [
    ['The cross-reference index', store.index.heldBytes],
    ['The document warnings', LOAD_WARNING_BYTES * parts.loadWarnings],
    ['The edited objects', editedObjectsHeldBytes(parts.objects)],
  ];
};

/**
 * Throws ResourceLimitError with the reason of the first bound it does not fit, naming `holder`, when `bytes` more would not fit the bound of the innermost bounded call running on the document or of a call it runs inside, once their elastic holders have dropped what they keep, as a reservation of that call's own holders is checked (HeldBytes.ensure); counts nothing, and checks nothing when no bounded call runs.
 */
export const ensureEnclosingHeld = (parts: DocumentInternals, bytes: number, holder: string): void => {
  running.get(parts)?.ensure(bytes, holder);
};

/**
 * Nests `held`, the ledger of a call on the document that has counted nothing yet, in the ledger of the bounded call running on the document, if there is one, as processed-bytes caps chain through the operations they enclose (CWE-770), until the function returned is called; the call is then bounded by that ledger even without a bound of its own.
 */
export const nestHeld = (parts: DocumentInternals, held: HeldBytes): (() => void) => {
  const outer = running.get(parts);
  if (outer === undefined) {
    return () => undefined;
  }
  held.nestIn(outer);
  return () => {
    held.unnest();
  };
};

/**
 * Takes through `held`, the call's ledger, what the document holds while the call runs and, when it is given, the page buffer's `pageBytes`, until the function returned is called, which gives it all back; until then a call on the document started inside this one nests its ledger in `held` (nestHeld).
 * The document's caches, its parsed objects with its spare and pinned object streams, for a document read from a RandomAccessSource the pages its cache keeps, its index of `endstream` keywords, and the table of which resource objects its pages share, are elastic: they are counted at their live fill as they grow and shrink, keep only what fits, and drop what they keep, least recently used first, the index and the table each all at once, before the ledger refuses another holder.
 * The table has the caches of objects and source pages make room for it, since a question asked without it reads every page. It gives them its room instead while it does not hold every page, where only it keeps the two object streams or the two source pages used last from fitting, which that reading needs, and once it is idle (ResourceSharing.idle), when it is also dropped before them.
 * The holders no earlier call changes, documentHolders, are counted at their size when the call starts. A refusal of any of these ends the call with the ledger's reason, naming the holder.
 * A nested `held` takes only the page buffer, if any: the document's holders stay with the outermost ledger, counted once, and count in `held` too from when it was nested.
 */
export const holdDocument = (parts: DocumentInternals, held: HeldBytes, pageBytes?: number): (() => void) => {
  const { store } = parts.objects;
  const releases: Array<() => void> = [];
  const releaseAll = (): void => {
    for (let release = releases.pop(); release !== undefined; release = releases.pop()) {
      release();
    }
  };
  const fixed = (account: HeldAccount, bytes: number): void => {
    account.reserve(bytes);
    releases.push(() => {
      account.release(bytes);
    });
  };
  try {
    const previous = running.get(parts);
    running.set(parts, held);
    releases.push(() => {
      if (previous === undefined) {
        running.delete(parts);
      } else {
        running.set(parts, previous);
      }
    });
    if (!held.nested) {
      const { pages } = store.source;
      const { endstreams } = store;
      const { sharing } = parts;
      // Drops the table, and gives the bytes it took.
      const dropTable = (): number => {
        const bytes = table.countedBytes;
        sharing.dropHeld();
        return bytes - table.countedBytes;
      };
      // Made in the order the ledger asks them to drop what they keep.
      const objects = held.elastic('The parsed-object caches', bytes => {
        store.dropHeld(bytes - (sharing.idle ? dropTable() : 0));
      });
      const paged =
        pages === undefined
          ? undefined
          : held.elastic('The source page cache', bytes => {
              pages.dropHeld(bytes);
            });
      const keywords = held.elastic('The endstream index', () => {
        endstreams.dropHeld();
      });
      const table = held.elastic('The table of shared resources', () => {
        sharing.dropHeld();
      });
      for (const [holder, bytes] of documentHolders(parts)) {
        fixed(held.documentAccount(holder), bytes);
      }
      // What a cache takes through: its account, with the room of the table where that gives way to the cache, `lastUsedBytes` being what the cache keeps of the streams or source pages used last.
      const beside = (account: HeldAccount, lastUsedBytes: () => number): ElasticCount => {
        const givesWay = (): boolean => {
          const least = lastUsedBytes() - account.countedBytes - account.room;
          return sharing.idle || (!sharing.whole && least > 0 && least <= table.countedBytes);
        };
        return {
          get room(): number {
            return account.room + (givesWay() ? table.countedBytes : 0);
          },
          reserve: (bytes): void => {
            if (bytes > account.room) {
              dropTable();
            }
            account.reserve(bytes);
          },
          release: (bytes): void => {
            account.release(bytes);
          },
        };
      };
      // Has the caches of objects, and then that of source pages, drop `bytes` for the table, or nothing where they keep less.
      const claim = (bytes: number): boolean => {
        const kept = objects.countedBytes;
        if (bytes > kept + (paged?.countedBytes ?? 0)) {
          return false;
        }
        store.dropHeld(bytes);
        pages?.dropHeld(Math.max(0, bytes - kept));
        return true;
      };
      releases.push(store.holdIn(beside(objects, () => store.lastUsedBytes)));
      if (pages !== undefined && paged !== undefined) {
        releases.push(pages.holdIn(beside(paged, () => pages.lastUsedBytes)));
      }
      releases.push(endstreams.holdIn(beside(keywords, () => 0)), sharing.holdIn(table, claim));
    }
    if (pageBytes !== undefined) {
      fixed(held.account('The page buffer'), pageBytes);
    }
  } catch (error: unknown) {
    releaseAll();
    throw error;
  }
  return releaseAll;
};

/** The held-bytes ledger of `call`, which names it in a refusal, with the bound `heldBytesCap` gives, or without one. */
export const callLedger = (call: string, maxBytes: number | undefined): HeldBytes =>
  new HeldBytes(maxBytes === undefined ? undefined : { maxBytes, reason: 'max-held-bytes', call });

/**
 * Runs `run` with `held` as the ledger of a call on the document, nested in the ledger of the bounded call running on it and taking what the document holds, both undone once `run` returns or throws, the document's holders first.
 * `run` is given the ledger only while it has a bound, its own or that of a call it runs inside, so that without one the holders do no counting work and nothing they decide depends on it.
 */
export const withHeldDocument = <Result>(parts: DocumentInternals, held: HeldBytes, run: (holding: HeldBytes | undefined) => Result): Result => {
  const unnest = nestHeld(parts, held);
  try {
    if (!held.limited) {
      return run(undefined);
    }
    const release = holdDocument(parts, held);
    try {
      return run(held);
    } finally {
      release();
    }
  } finally {
    unnest();
  }
};
