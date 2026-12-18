import type { InspectWarning, InspectWarningReason } from '../../content/inspectWarning.ts';
import type { OrderNode } from '../../content/optionalContentOrder.ts';
import type { DocumentInternals } from '../../document/documentInternals.ts';
import type { LoadedDocument } from '../../document/loadDocument.ts';
import type { TextString } from '../../metadata/documentInfo.ts';
import type { PdfDictionaryEntries } from '../../object/pdfDictionaryEntries.ts';
import type { PdfDirectObject, PdfReference } from '../../object/pdfObject.ts';

import { inspectWarning } from '../../content/inspectWarning.ts';
import { Reads, readConfiguration } from '../../content/optionalContent.ts';
import { readOptionalContentOrder } from '../../content/optionalContentOrder.ts';
import { holdDocument, nestHeld } from '../../document/documentHeld.ts';
import { heldBytesCap, internalsOf, processedBytesCap, withCappedDocumentOperation } from '../../document/documentInternals.ts';
import { documentVersion } from '../../document/documentVersion.ts';
import { HeldBytes } from '../../document/heldBytes.ts';
import { copiedBytes } from '../../error/allocation.ts';
import { InvalidArgumentError } from '../../error/invalidArgumentError.ts';
import { nameOf } from '../../font/fontValues.ts';
import { decodeTextString, utf8Marked } from '../../metadata/documentInfo.ts';
import { pdfName } from '../../object/pdfObject.ts';

const ROOT = pdfName('Root').bytes;
const OC_PROPERTIES = pdfName('OCProperties').bytes;
const OCGS = pdfName('OCGs').bytes;
const DEFAULT = pdfName('D').bytes;
const LOCKED = pdfName('Locked').bytes;
const ORDER = pdfName('Order').bytes;
const TYPE = pdfName('Type').bytes;
const NAME = pdfName('Name').bytes;
const INTENT = pdfName('Intent').bytes;
const USAGE = pdfName('Usage').bytes;
const PRINT = pdfName('Print').bytes;
const PRINT_STATE = pdfName('PrintState').bytes;
const VIEW = pdfName('View').bytes;
const VIEW_STATE = pdfName('ViewState').bytes;

// Any version before 2.0 reads a string that is not marked as UTF-8 as every version does.
const PDF_1_7 = 17;

/** One optional content group that OCProperties OCGs lists (ISO 32000-1:2008, 8.11.2.1 and 8.11.4.2). */
export interface OptionalContentGroupEntry {
  readonly reference: PdfReference;
  /** The group's Name decoded as `readTextString` decodes it for the document; undefined when Name is missing or not a string. */
  readonly name: TextString | undefined;
  /** A copy of the bytes of the Name string, in an array of its own that the caller may change; undefined when `name` is. */
  readonly nameBytes: Uint8Array<ArrayBuffer> | undefined;
  /** The group's state under the default configuration, the state `renderPage` and the inspections apply by default: its BaseState, then its ON array, then its OFF array, so a group both arrays list is off (8.11.4.5). A BaseState of OFF is applied, as renderers do, with a warning. A group `PdfDocument.optionalContentGroup` creates with `visible: false` reads `'off'`. */
  readonly defaultState: 'on' | 'off';
  /** Whether the default configuration's Locked array lists the group (Table 101), as it lists a group `PdfDocument.optionalContentGroup` creates with `locked: true`. */
  readonly locked: boolean;
  /** The group's Intent, a name or an array of names, `['View']` when absent (Table 98). */
  readonly intents: ReadonlyArray<string>;
  /** False when none of `intents` is an intent the default configuration uses, so that the group has no effect on visibility (8.11.2.3) and content it names is drawn whatever its state. */
  readonly effective: boolean;
  /** The PrintState of the group's Usage Print entry, undefined when there is none or it is neither ON nor OFF (Table 102). */
  readonly printState: 'on' | 'off' | undefined;
  /** The ViewState of the group's Usage View entry, undefined when there is none or it is neither ON nor OFF (Table 102). */
  readonly viewState: 'on' | 'off' | undefined;
}

/**
 * A node of the default configuration's Order tree (ISO 32000-1:2008, Table 101): a group, with the array that follows it as its `children`, or a collection, an array that follows no group, with the text string that is its first element as its `label`.
 * Node lists are frozen; an array that the file reaches from several places through one indirect object gives one list, shared by every node that holds it.
 */
export type OptionalContentOrderNode =
  | { readonly kind: 'group'; readonly reference: PdfReference; readonly children: ReadonlyArray<OptionalContentOrderNode> }
  | { readonly kind: 'collection'; readonly label: TextString | undefined; readonly children: ReadonlyArray<OptionalContentOrderNode> };

/** The optional content groups of a document and the order its default configuration presents them in. */
export interface OptionalContentInventory {
  /** Each group OCProperties OCGs lists, in the order it lists them, a group listed twice at its first place. */
  readonly groups: ReadonlyArray<OptionalContentGroupEntry>;
  /** The default configuration's Order: undefined when it has none, in which case a viewer chooses how to present the groups, and empty when it is empty, in which case none is presented (Table 101). */
  readonly order: ReadonlyArray<OptionalContentOrderNode> | undefined;
  /** False when an object the reading needed could not be read, when OCProperties is not a dictionary, has no default configuration dictionary D or has an OCGs entry that is not an array, or when D's ON, OFF or AS entry is not an array, so that which groups there are or which are off is not known. */
  readonly complete: boolean;
  readonly warnings: ReadonlyArray<InspectWarning>;
}

/** Bounds the whole call with `maxProcessedBytes` and `maxHeldBytes`; a limit that is not a non-negative safe integer throws InvalidArgumentError. */
export interface ListOptionalContentOptions {
  /**
   * The bytes the whole call may process, counted as `LoadOptions.maxProcessedBytes` counts them for one operation; past it ResourceLimitError with reason `max-processed-bytes` is thrown.
   * The call runs under the smaller of this and the document's own limit, and inside an entry of a budget (`createBudget`), or a call on the same document, it also stops where that has no bytes left. Default: no cap, also when `null`.
   */
  readonly maxProcessedBytes?: number;
  /**
   * The most bytes the call may hold at once as its holders count them, a non-negative safe integer, capped by the document's own `LoadOptions.maxHeldBytes`; absent, the default, also when `null`, the document's cap alone bounds the call, and without one nothing does (CWE-770).
   * It counts what the reader of optional content keeps, as `listColorants` counts it, the groups it has met and the groups Locked lists, and what the document holds during the call, as `renderPage`'s `maxHeldBytes` counts it. The inventory returned is not counted. A reservation that does not fit once the document's caches have dropped what they keep ends the call with ResourceLimitError `max-held-bytes`.
   */
  readonly maxHeldBytes?: number;
}

// The message and reason of an error an object raised, as the optional content reader reports it.
interface Failure {
  readonly message: string;
  readonly reason: InspectWarningReason | undefined;
}

const keyOf = ({ objectNumber, generation }: PdfReference): string => `${String(objectNumber)} ${String(generation)}`;

const recovery = (detail: string): InspectWarning => ({ code: 'optional-content', detail });

const plural = (count: number, one: string, many: string): string => `${String(count)} ${count === 1 ? one : many}`;

// The objects a reading could not read: how many, and the first, whose message and reason a warning reports.
class Failures {
  count = 0;
  private kept: Failure | undefined;

  readonly add = (failure: Failure): void => {
    this.count += 1;
    if (this.kept === undefined || this.kept.message === '') {
      this.kept = failure;
    }
  };

  first(): Failure | undefined {
    return this.kept;
  }
}

// What the configuration reading read and reported already is read again without reporting it twice.
const reported = (): void => undefined;

const EMPTY: OptionalContentInventory = { groups: [], order: undefined, complete: true, warnings: [] };

// The public tree of an Order tree, each list projected once so that a list shared in one is shared in the other.
const projected = (
  nodes: ReadonlyArray<OrderNode>,
  lists: WeakMap<ReadonlyArray<OrderNode>, ReadonlyArray<OptionalContentOrderNode>>,
): ReadonlyArray<OptionalContentOrderNode> => {
  const known = lists.get(nodes);
  if (known !== undefined) {
    return known;
  }
  const list = Object.freeze(
    nodes.map((node): OptionalContentOrderNode =>
      node.kind === 'group'
        ? Object.freeze({ kind: 'group', reference: node.reference, children: projected(node.children, lists) })
        : Object.freeze({ kind: 'collection', label: node.label?.text, children: projected(node.children, lists) }),
    ),
  );
  lists.set(nodes, list);
  return list;
};

const readInventory = (parts: DocumentInternals, reads: Reads): OptionalContentInventory => {
  const failures = new Failures();
  const failed = failures.add;
  const catalog = reads.read(parts.structure.trailer.get(ROOT), failed);
  const unreadCatalog = failures.first();
  if (unreadCatalog !== undefined) {
    return {
      groups: [],
      order: undefined,
      complete: false,
      warnings: [inspectWarning('content-unreadable', `the document catalog cannot be read: ${unreadCatalog.message}`, unreadCatalog.reason)],
    };
  }
  const value = catalog?.kind === 'dictionary' ? catalog.entries.get(OC_PROPERTIES) : undefined;
  // ISO 32000-1:2008, 8.11.4.2: a document without OCProperties has no optional content.
  const configuration = readConfiguration(reads, value);
  if (configuration === undefined) {
    return EMPTY;
  }
  if (!configuration.readable) {
    return { groups: [], order: undefined, complete: configuration.complete, warnings: configuration.warnings };
  }
  const properties = reads.dictionary(value, reported);
  const defaults = reads.dictionary(properties?.get(DEFAULT), reported);
  const listedValue = reads.read(properties?.get(OCGS), reported);
  // readConfiguration has charged the items of OCGs.
  const listed: ReadonlyArray<PdfDirectObject> = listedValue?.kind === 'array' ? listedValue.items : [];
  const locked = new Map<string, true>();
  for (const item of reads.items(defaults?.get(LOCKED), failed)) {
    if (item.kind === 'reference') {
      reads.takeEntry(locked, keyOf(item));
      locked.set(keyOf(item), true);
    }
  }
  let version: number | undefined;
  const decode = (bytes: Uint8Array): TextString => {
    if (!utf8Marked(bytes)) {
      return decodeTextString(bytes, PDF_1_7);
    }
    version ??= documentVersion(parts);
    return decodeTextString(bytes, version);
  };
  const { intents: used, states } = configuration;
  // Each group met, by reference, true for one listed as a group.
  const met = new Map<string, boolean>();
  const groups: Array<OptionalContentGroupEntry> = [];
  let notGroups = 0;
  for (const item of listed) {
    if (item.kind !== 'reference') {
      notGroups += 1;
      continue;
    }
    const key = keyOf(item);
    if (met.has(key)) {
      continue;
    }
    reads.takeEntry(met, key);
    met.set(key, false);
    // A free or stale reference, and one to null, reads as null (7.3.10) and lists no group.
    const object = reads.read(item, failed);
    if (object === undefined) {
      continue;
    }
    const entries = object.kind === 'dictionary' ? object.entries : undefined;
    if (entries === undefined || nameOf(reads.read(entries.get(TYPE), failed)) !== 'OCG') {
      notGroups += 1;
      continue;
    }
    met.set(key, true);
    groups.push(groupEntry(reads, { reference: item, entries, failed, decode, locked: locked.has(key) }, states.get(key) ?? 'on', used));
  }
  const leftOut = { cycles: 0, malformed: false };
  const order = readOptionalContentOrder(defaults?.get(ORDER), {
    read: item => reads.read(item, failed),
    count: entries => {
      reads.charge(entries);
    },
    listed: reference => met.get(keyOf(reference)) === true,
    decode,
    leftOut: why => {
      if (why === 'cycle') {
        leftOut.cycles += 1;
      } else {
        leftOut.malformed = true;
      }
    },
  });
  const warnings = [...configuration.warnings];
  if (notGroups > 0) {
    warnings.push(
      recovery(`OCProperties OCGs lists ${plural(notGroups, 'entry that is', 'entries that are')} not an optional content group, which it leaves out`),
    );
  }
  if (leftOut.malformed) {
    warnings.push(recovery("the default configuration's Order is not an array, so it is read as absent"));
  }
  if (leftOut.cycles > 0) {
    warnings.push(
      recovery(`the default configuration's Order reaches ${plural(leftOut.cycles, 'array', 'arrays')} again while reading it, which it leaves out`),
    );
  }
  const first = failures.first();
  if (first !== undefined) {
    warnings.push(
      inspectWarning(
        'content-unreadable',
        `the optional content groups read ${plural(failures.count, 'object', 'objects')} that cannot be read, the first: ${first.message}`,
        first.reason,
      ),
    );
  }
  return {
    groups,
    order: order === undefined ? undefined : projected(order, new WeakMap()),
    complete: configuration.complete && failures.count === 0,
    warnings,
  };
};

const groupEntry = (
  reads: Reads,
  {
    reference,
    entries,
    failed,
    decode,
    locked,
  }: {
    readonly reference: PdfReference;
    readonly entries: PdfDictionaryEntries;
    readonly failed: (failure: Failure) => void;
    readonly decode: (bytes: Uint8Array) => TextString;
    readonly locked: boolean;
  },
  defaultState: 'on' | 'off',
  used: ReadonlySet<string> | 'all',
): OptionalContentGroupEntry => {
  const nameValue = reads.read(entries.get(NAME), failed);
  const nameBytes = nameValue?.kind === 'string' ? copiedBytes(nameValue.bytes, 'an optional content group name') : undefined;
  // ISO 32000-1:2008, Table 98: Intent defaults to View.
  const intents = reads.names(entries.get(INTENT), failed) ?? ['View'];
  const usage = reads.dictionary(entries.get(USAGE), failed);
  // Table 102: the Print and View entries hold PrintState and ViewState, ON or OFF.
  const usageState = (category: Uint8Array, entry: Uint8Array): 'on' | 'off' | undefined => {
    const state = nameOf(reads.read(reads.dictionary(usage?.get(category), failed)?.get(entry), failed));
    return state === 'ON' ? 'on' : state === 'OFF' ? 'off' : undefined;
  };
  return {
    reference: { kind: 'reference', objectNumber: reference.objectNumber, generation: reference.generation },
    name: nameBytes === undefined ? undefined : decode(nameBytes),
    nameBytes,
    defaultState,
    locked,
    intents,
    effective: used === 'all' || intents.some(intent => used.has(intent)),
    printState: usageState(PRINT, PRINT_STATE),
    viewState: usageState(VIEW, VIEW_STATE),
  };
};

/**
 * Lists the optional content groups that a document's OCProperties OCGs lists, with each group's name, default state, lock, intents and print and view states, and the Order tree of its default configuration (ISO 32000-1:2008, 8.11.2.1, 8.11.4.2 and 8.11.4.3, Tables 98, 100, 101 and 102).
 * A document without OCProperties has no groups and no order. An OCGs entry that is not a reference, or that names an object other than a dictionary of Type OCG, is left out with an `optional-content` warning, and a free or stale reference is left out; an object that cannot be read is left out with a `content-unreadable` warning and makes `complete` false. The default configuration's own problems, such as a BaseState of OFF, are warned as `renderPage` and the inspections warn them.
 * In the Order tree, an array without a label right after a listed group is that group's children, any other array is a collection, and a reference to a group OCGs does not list is left out, so an array after it is a collection; an array reached again while it is being read is left out with an `optional-content` warning. Since each list is shared, a list read where it leads back to an array being read keeps that cut wherever else the file reaches it.
 * A value that loadDocument did not return, or a `maxProcessedBytes` or `maxHeldBytes` that is not a non-negative safe integer, throws InvalidArgumentError. More than 1,000,000 array entries read throws ResourceLimitError `optional-content-entries`, an Order that nests more than 32 arrays throws ResourceLimitError `optional-content-order-depth`, and a read past `maxProcessedBytes` or a reservation past `maxHeldBytes` throws ResourceLimitError `max-processed-bytes` or `max-held-bytes`.
 */
export const listOptionalContent = (document: LoadedDocument, options: ListOptionalContentOptions = {}): OptionalContentInventory =>
  withCappedDocumentOperation(document, processedBytesCap('listOptionalContent', options), () => {
    const parts = internalsOf(document);
    if (parts === undefined) {
      throw new InvalidArgumentError('listOptionalContent needs a document from loadDocument', undefined, 'document');
    }
    const maxHeldBytes = heldBytesCap('listOptionalContent', options, parts);
    const held = new HeldBytes(maxHeldBytes === undefined ? undefined : { maxBytes: maxHeldBytes, reason: 'max-held-bytes', call: 'listOptionalContent' });
    const unnest = nestHeld(parts, held);
    try {
      // The holders take through the ledger only while it has a bound, its own or that of a call it runs inside.
      const holding = held.limited ? held : undefined;
      const release = holding === undefined ? undefined : holdDocument(parts, holding);
      const reads = new Reads(parts.objects, holding?.account('The optional content'));
      try {
        return readInventory(parts, reads);
      } finally {
        reads.releaseHeld();
        release?.();
      }
    } finally {
      unnest();
    }
  });
