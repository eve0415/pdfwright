import type { InspectWarning, InspectWarningReason } from '../../content/inspectWarning.ts';
import type { OrderNode } from '../../content/optionalContentOrder.ts';
import type { DocumentInternals } from '../../document/documentInternals.ts';
import type { LoadedDocument } from '../../document/loadDocument.ts';
import type { CMapProvider } from '../../font/cmap/cmapProvider.ts';
import type { TextString } from '../../metadata/documentInfo.ts';
import type { PdfDictionaryEntries } from '../../object/pdfDictionaryEntries.ts';
import type { PdfDirectObject, PdfReference } from '../../object/pdfObject.ts';

import { inspectWarning, MAX_INSPECT_WARNINGS } from '../../content/inspectWarning.ts';
import { interpreterLimits } from '../../content/interpreter.ts';
import { Reads, readConfiguration } from '../../content/optionalContent.ts';
import { readOptionalContentOrder } from '../../content/optionalContentOrder.ts';
import { holdDocument, nestHeld } from '../../document/documentHeld.ts';
import { heldBytesCap, internalsOf, processedBytesCap, withCappedDocumentOperation } from '../../document/documentInternals.ts';
import { documentVersion } from '../../document/documentVersion.ts';
import { HeldBytes } from '../../document/heldBytes.ts';
import { currentMeter } from '../../document/operation.ts';
import { copiedBytes } from '../../error/allocation.ts';
import { InvalidArgumentError } from '../../error/invalidArgumentError.ts';
import { shownValue } from '../../error/shownValue.ts';
import { nameOf } from '../../font/fontValues.ts';
import { decodeTextString, utf8Marked } from '../../metadata/documentInfo.ts';
import { pdfName } from '../../object/pdfObject.ts';

import { walkPages } from './optionalContentPages.ts';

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
  /** The group's Name decoded as `readTextString` decodes it for the document; undefined when Name is missing or not a string. Frozen, with its `languages`, and one object shared by every name and label of the inventory read from the same string object. */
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
  /** 0-based indexes, ascending, of the walked pages whose executed content reaches an optional content value naming the group: a BDC with the tag OC and a named property list, or the OC entry of a form or image drawn or of an annotation whose appearance is walked (ISO 32000-1:2008, 8.11.3.2 and 8.11.3.3), where a value names the group when it is the group, or a membership dictionary whose valid visibility expression VE names it, or, without one, whose OCGs lists it (8.11.2.2, Table 99), whatever the group's state does to the content. Empty when `pages` is empty. */
  readonly namedOn: ReadonlyArray<number>;
  /** The pages of `namedOn` on which a paint under such a value leaves a mark, judged with optional content not applied, so that a group off by default still reads as painted. Under a membership dictionary with policy AnyOff or AllOff, or a visibility expression with Not, the paint shows when the group is off, so a page here means that the group takes part in the paint's visibility, not that turning it on keeps the paint. */
  readonly paintedOn: ReadonlyArray<number>;
}

/**
 * A node of the default configuration's Order tree (ISO 32000-1:2008, Table 101): a group, with the array that follows it as its `children`, or a collection, an array that follows no group, with the text string that is its first element as its `label`.
 * Node lists are frozen; an array that the file reaches from several places through one indirect object gives one list, shared by every node that holds it. A label is frozen, with its `languages`, and labels and group names read from one string object share one label.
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
  /** 0-based indexes, ascending, of the walked pages with a paint that leaves a mark under no optional content value naming a group of `groups`: outside any, or under a group OCGs does not list, an inline property list, or a group with no effect, all of which draw as content outside optional content does. */
  readonly unlayeredPaintOn: ReadonlyArray<number>;
  /** False when an object the reading needed could not be read, when OCProperties is not a dictionary, has no default configuration dictionary D or has an OCGs entry that is not an array, or when D's ON, OFF or AS entry is not an array, so that which groups there are or which are off is not known, and when some content of a walked page could not be read or interpreted, so that the page fields may miss a page. */
  readonly complete: boolean;
  readonly warnings: ReadonlyArray<InspectWarning>;
}

/** Selects the pages walked for the page fields and the annotations walked on them, bounds the content read of each page with `maxOperations` and `maxContentBytes`, and the whole call with `maxProcessedBytes` and `maxHeldBytes`; a value outside its type, or a limit that is not a non-negative safe integer, throws InvalidArgumentError. No option sets the glyphs a page may show: they count, text inside Type 3 glyph procedures included, against the fixed limit of 1,000,000 per page. */
export interface ListOptionalContentOptions {
  /** 0-based indexes of the pages whose content is walked to fill `namedOn`, `paintedOn` and `unlayeredPaintOn`, every page when absent; an empty array reads the catalog alone and no page. */
  readonly pages?: ReadonlyArray<number>;
  /** Whose normal appearances are walked after each page's content: those that print (ISO 32000-1:2008, 12.5.3, Table 165), the default, as `listFonts` and `listColorants` read them, all, or none. */
  readonly annotations?: 'printable' | 'none' | 'all';
  /** The content operations a walked page may execute, counting a form's operations each time it is drawn, as for every tiling pattern cell, Type 3 glyph procedure, soft-mask group and annotation appearance; past it ResourceLimitError is thrown. Default 10,000,000, also when `null`. */
  readonly maxOperations?: number;
  /** The decoded content bytes a walked page may lex, counting a form's stream each time it is drawn; past it ResourceLimitError is thrown. Default 268,435,456 (256 MiB), also when `null`. */
  readonly maxContentBytes?: number;
  /** Supplies predefined CMaps other than Identity-H and Identity-V for splitting text into glyphs. */
  readonly cmapProvider?: CMapProvider;
  /**
   * The bytes the whole call may process, the catalog read and every page walk together, counted as `LoadOptions.maxProcessedBytes` counts them for one operation; past it ResourceLimitError with reason `max-processed-bytes` is thrown.
   * The call runs under the smaller of this and the document's own limit, and inside an entry of a budget (`createBudget`), or a call on the same document, it also stops where that has no bytes left. Default: no cap, also when `null`.
   */
  readonly maxProcessedBytes?: number;
  /**
   * The most bytes the call may hold at once as its holders count them, a non-negative safe integer, capped by the document's own `LoadOptions.maxHeldBytes`; absent, the default, also when `null`, the document's cap alone bounds the call, and without one nothing does (CWE-770).
   * It counts what the readers of optional content keep, as `listColorants` counts it, the groups the catalog read has met, the groups Locked lists and the groups each value the pages reach names; the fonts the call keeps for every page it walks, at 1.15 times what each counts (see `FontCache`), with the W and W2 lookups each built; the operands, shown strings, kept content, clipping paths and dropped fonts the content interpreter holds; and what the document holds during the call, as `renderPage`'s `maxHeldBytes` counts it. The inventory returned is not counted. A reservation that does not fit once the document's caches have dropped what they keep ends the call with ResourceLimitError `max-held-bytes`.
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

// The catalog part of the inventory, before the pages are walked.
interface Catalog {
  readonly groups: ReadonlyArray<Omit<OptionalContentGroupEntry, 'namedOn' | 'paintedOn'>>;
  readonly order: ReadonlyArray<OptionalContentOrderNode> | undefined;
  readonly complete: boolean;
  readonly warnings: ReadonlyArray<InspectWarning>;
}

const EMPTY: Catalog = { groups: [], order: undefined, complete: true, warnings: [] };

const NO_PAGES: ReadonlyArray<number> = Object.freeze([]);

const ANNOTATION_MODES: ReadonlySet<unknown> = new Set(['printable', 'none', 'all']);

const isList = (value: unknown): value is ReadonlyArray<unknown> => Array.isArray(value);

// The pages to walk, ascending and distinct, all when absent; a value outside the type, as a caller without type checking can pass, is refused rather than iterated.
const pagesOf = (parts: DocumentInternals, pages: unknown): ReadonlyArray<number> => {
  if (pages === undefined) {
    return [...parts.pages.keys()];
  }
  if (!isList(pages)) {
    throw new InvalidArgumentError(`listOptionalContent: pages ${shownValue(pages)} is not an array of page indexes`, undefined, 'options.pages');
  }
  const indexes = new Set<number>();
  for (const index of pages) {
    if (typeof index !== 'number' || !Number.isInteger(index) || parts.pages[index] === undefined) {
      throw new InvalidArgumentError(
        `page index ${shownValue(index)} is not a page of this document, which has ${String(parts.pages.length)}`,
        undefined,
        'options.pages',
      );
    }
    indexes.add(index);
  }
  return [...indexes].toSorted((left, right) => left - right);
};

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

const readInventory = (parts: DocumentInternals, reads: Reads): Catalog => {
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
  // Each string decoded, by reference where it is an indirect object and by its bytes where it is direct, so that a string the file shares gives one TextString however many labels and names read it, also when the parsed-object cache has dropped it and a read parses it again.
  const byReference = new Map<string, TextString>();
  const byBytes = new WeakMap<Uint8Array, TextString>();
  const decode = (bytes: Uint8Array, item: PdfDirectObject | undefined): TextString => {
    // Each read counts the string's bytes, as mergeOptionalContent counts each label it reads, so that a string shared by many labels and names counts once for each (CWE-400).
    currentMeter().charge(bytes.length);
    const key = item?.kind === 'reference' ? keyOf(item) : undefined;
    const known = key === undefined ? byBytes.get(bytes) : byReference.get(key);
    if (known !== undefined) {
      return known;
    }
    const decoded = decodeTextString(bytes, utf8Marked(bytes) ? (version ??= documentVersion(parts)) : PDF_1_7);
    // TextString is mutable, so the one that every label and name sharing the string holds is frozen.
    Object.freeze(decoded.languages);
    const text = Object.freeze(decoded);
    if (key === undefined) {
      byBytes.set(bytes, text);
    } else {
      byReference.set(key, text);
    }
    return text;
  };
  const { intents: used, states } = configuration;
  // Each group met, by reference, true for one listed as a group.
  const met = new Map<string, boolean>();
  const groups: Array<Catalog['groups'][number]> = [];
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
    readonly decode: (bytes: Uint8Array, item: PdfDirectObject | undefined) => TextString;
    readonly locked: boolean;
  },
  defaultState: 'on' | 'off',
  used: ReadonlySet<string> | 'all',
): Catalog['groups'][number] => {
  const nameItem = entries.get(NAME);
  const nameValue = reads.read(nameItem, failed);
  let name: TextString | undefined;
  let nameBytes: Uint8Array<ArrayBuffer> | undefined;
  if (nameValue?.kind === 'string') {
    // The copy counts the name's bytes, and decoding them counts them again.
    currentMeter().charge(nameValue.bytes.length);
    nameBytes = copiedBytes(nameValue.bytes, 'an optional content group name');
    name = decode(nameValue.bytes, nameItem);
  }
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
    name,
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
 * Unless `pages` is empty, it then walks the content of each page `pages` selects, every page by default, with the appearances of its printable annotations by default, to fill each group's `namedOn` and `paintedOn` and the inventory's `unlayeredPaintOn` (ISO 32000-1:2008, 8.11.3.2 and 8.11.3.3). Optional content is not applied, so a group off by default still reads as painted, and every draw of a form is walked and counted against the limits. A paint leaves a mark as `walkPaints` judges it before resolving a colour, with optional content not applied: a path fill or stroke, a shading, an image or image mask, and text in render modes 0 to 2 and 4 to 6 paint, and so does Type 3 text in mode 7, since only mode 3 affects text in a Type 3 font (9.3.6); a path that only clips, text in mode 3 and other text in mode 7, a paint at alpha 0 (11.3.3), a paint in a soft mask's group and a paint with no pattern chosen in a Pattern space leave none, but an image or image mask leaves one at any alpha of its own, unless a transparency group it is in has alpha 0, and a paint in a Type 3 glyph procedure leaves none only when both alpha constants are 0. An annotation without an appearance to walk paints nothing. Damaged content of a page becomes warnings, whose detail starts with the page index, and makes `complete` false.
 * A value that loadDocument did not return, a `pages` that is not an array of page indexes, an `annotations` outside its type, or a `maxOperations`, `maxContentBytes`, `maxProcessedBytes` or `maxHeldBytes` that is not a non-negative safe integer, throws InvalidArgumentError. Content past `maxOperations`, `maxContentBytes` or the interpreter's fixed limits throws ResourceLimitError. Each read of an Order label counts the label's bytes against `maxProcessedBytes`, and each group's Name counts its bytes twice, for the copy in `nameBytes` and for its decoding, however many labels and names share one string. More than 1,000,000 array entries read by the catalog read, or by the page walks, throws ResourceLimitError `optional-content-entries`, an Order that nests more than 32 arrays throws ResourceLimitError `optional-content-order-depth`, and a read past `maxProcessedBytes` or a reservation past `maxHeldBytes` throws ResourceLimitError `max-processed-bytes` or `max-held-bytes`.
 */
export const listOptionalContent = (document: LoadedDocument, options: ListOptionalContentOptions = {}): OptionalContentInventory =>
  withCappedDocumentOperation(document, processedBytesCap('listOptionalContent', options), () => {
    const parts = internalsOf(document);
    if (parts === undefined) {
      throw new InvalidArgumentError('listOptionalContent needs a document from loadDocument', undefined, 'document');
    }
    const pages = pagesOf(parts, options.pages);
    const annotations = options.annotations ?? 'printable';
    if (!ANNOTATION_MODES.has(annotations)) {
      throw new InvalidArgumentError(
        `listOptionalContent: annotations ${shownValue(annotations)} is not one of printable, none, all`,
        undefined,
        'options.annotations',
      );
    }
    const limits = interpreterLimits('listOptionalContent', options);
    const maxHeldBytes = heldBytesCap('listOptionalContent', options, parts);
    const held = new HeldBytes(maxHeldBytes === undefined ? undefined : { maxBytes: maxHeldBytes, reason: 'max-held-bytes', call: 'listOptionalContent' });
    const unnest = nestHeld(parts, held);
    try {
      // The holders take through the ledger only while it has a bound, its own or that of a call it runs inside.
      const holding = held.limited ? held : undefined;
      const release = holding === undefined ? undefined : holdDocument(parts, holding);
      const reads = new Reads(parts.objects, holding?.account('The optional content'));
      try {
        const catalog = readInventory(parts, reads);
        reads.releaseHeld();
        if (pages.length === 0) {
          return {
            ...catalog,
            groups: catalog.groups.map(group => ({ ...group, namedOn: NO_PAGES, paintedOn: NO_PAGES })),
            unlayeredPaintOn: NO_PAGES,
          };
        }
        const use = walkPages(
          parts,
          pages,
          { annotations, limits, cmapProvider: options.cmapProvider },
          holding,
          MAX_INSPECT_WARNINGS - catalog.warnings.length,
        );
        const { groups, order } = catalog;
        return {
          groups: groups.map(group => {
            const key = keyOf(group.reference);
            return { ...group, namedOn: use.named.get(key) ?? NO_PAGES, paintedOn: use.painted.get(key) ?? NO_PAGES };
          }),
          order,
          unlayeredPaintOn: use.unlayered,
          complete: catalog.complete && use.complete,
          warnings: [...catalog.warnings, ...use.warnings],
        };
      } finally {
        reads.releaseHeld();
        release?.();
      }
    } finally {
      unnest();
    }
  });
