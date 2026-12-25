import type { PdfDirectObject } from '../object/pdfObject.ts';
import type { HeldAccount, HeldBytes } from '../operation/heldBytes.ts';
import type { ByteSource } from '../parse/byteSource.ts';
import type { DocumentInternals } from './documentInternals.ts';
import type { ObjectChange } from './editedObjects.ts';

import { isUint8Array } from '../bytes/isUint8Array.ts';
import {
  OPERAND_ARRAY_BYTES,
  OPERAND_BYTE_ARRAY_BYTES,
  OPERAND_DICTIONARY_BYTES,
  OPERAND_ENTRY_BYTES,
  OPERAND_REFERENCE_BYTES,
  OPERAND_SCALAR_BYTES,
  OPERAND_SLOT_BYTES,
} from '../content/contentOperations.ts';
import { forEachStoredEntry } from '../object/pdfDictionaryEntries.ts';
import { isSourceStreamBytes, streamDescriptorBytes } from '../object/streamBytes.ts';
import { LOAD_WARNING_BYTES, XREF_ENTRY_BYTES } from '../xref/loadHeld.ts';

/** The bytes an edited object's entry is counted at beside its value: its slot in the map of changes and the change object, which holds the generation and the value. */
export const EDIT_ENTRY_BYTES = 128;

/**
 * The bytes the document's edited objects are counted at: EDIT_ENTRY_BYTES each, a deletion included, and each value as the content interpreter counts an operand (`operandHeldBytes`), a stream as its dictionary and its data, the data's bytes unless it is a view of the source, which the document holds anyway, or the views a segmented one keeps.
 * An array's items or a dictionary's entries that several values share are counted once, so that values sharing their parts cannot make the walk longer than the parts it counts; the walk keeps a stack of its own.
 */
export const editedObjectsHeldBytes = (changes: ReadonlyMap<number, ObjectChange>, source: ByteSource): number => {
  let bytes = 0;
  const seen = new WeakSet<object>();
  const pending: Array<PdfDirectObject> = [];
  for (const change of changes.values()) {
    bytes += EDIT_ENTRY_BYTES;
    if ('deleted' in change) {
      continue;
    }
    const { value } = change;
    if (value.kind === 'stream') {
      const { data } = value;
      bytes += isUint8Array(data)
        ? source.holds(data)
          ? 0
          : data.byteLength
        : streamDescriptorBytes(isSourceStreamBytes(data) ? data.spanCount : data.spans.length);
      pending.push({ kind: 'dictionary', entries: value.dictionary });
    } else {
      pending.push(value);
    }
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
          if (!seen.has(item.items)) {
            seen.add(item.items);
            bytes += OPERAND_ARRAY_BYTES + item.items.length * OPERAND_SLOT_BYTES;
            for (const entry of item.items) {
              pending.push(entry);
            }
          }
          break;
        case 'dictionary':
          if (!seen.has(item.entries)) {
            seen.add(item.entries);
            bytes += OPERAND_DICTIONARY_BYTES;
            forEachStoredEntry(item.entries, (key, entry) => {
              bytes += OPERAND_ENTRY_BYTES + OPERAND_BYTE_ARRAY_BYTES + 2 * key.length;
              pending.push(entry);
            });
          }
          break;
      }
    }
  }
  return bytes;
};

// The innermost ledger of a bounded call running on each document, which a call on the document started inside it nests its own ledger in.
const running = new WeakMap<DocumentInternals, HeldBytes>();

/**
 * The holders of the document that no earlier call changes, each with what it is named in a refusal and its size now: the cross-reference index, at XREF_ENTRY_BYTES for each object number; the warnings the document kept when loading returned, at LOAD_WARNING_BYTES each, those later operations added being left out, as the 1,024 the document keeps at most bound them; and the edited objects, as editedObjectsHeldBytes counts them.
 */
export const documentHolders = (parts: DocumentInternals): ReadonlyArray<readonly [string, number]> => {
  const { store } = parts.objects;
  return [
    ['The cross-reference index', XREF_ENTRY_BYTES * store.index.size],
    ['The document warnings', LOAD_WARNING_BYTES * parts.loadWarnings],
    ['The edited objects', editedObjectsHeldBytes(parts.objects.changes, store.source)],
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
 * The document's caches, its parsed objects with its spare and pinned object streams, for a document read from a RandomAccessSource the pages its cache keeps, and its index of `endstream` keywords, are elastic: they are counted at their live fill as they grow and shrink, keep only what fits, and drop what they keep, least recently used first and the index all at once, before the ledger refuses another holder.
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
      releases.push(
        store.holdIn(
          held.elastic('The parsed-object caches', bytes => {
            store.dropHeld(bytes);
          }),
        ),
      );
      const pages = store.source.pages;
      if (pages !== undefined) {
        releases.push(
          pages.holdIn(
            held.elastic('The source page cache', bytes => {
              pages.dropHeld(bytes);
            }),
          ),
        );
      }
      for (const [holder, bytes] of documentHolders(parts)) {
        fixed(held.documentAccount(holder), bytes);
      }
      const { endstreams } = store;
      releases.push(
        endstreams.holdIn(
          held.elastic('The endstream index', () => {
            endstreams.dropHeld();
          }),
        ),
      );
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
