import type { EditedObjects, ObjectChange } from '../document/editedObjects.ts';
import type { LoadedDocument } from '../document/loadDocument.ts';
import type { EffectiveBoxes, ObjectResolver } from '../document/loadedPage.ts';
import type { Aside } from '../document/objectStore.ts';
import type { PageEntry } from '../document/pageTree.ts';
import type { PdfDocument } from '../document/pdfDocument.ts';
import type { WorkBudget } from '../error/workBudget.ts';
import type { PdfDirectObject, PdfObject, PdfReference } from '../object/pdfObject.ts';
import type { CopiedObject, PlacementHost, SourceCopy } from './placementHost.ts';

import { isUint8Array } from '../bytes/isUint8Array.ts';
import { internalsOf, withDocumentOperation } from '../document/documentInternals.ts';
import { fontHostOf } from '../document/fontRecord.ts';
import { effectiveBoxes, inherited, ownBox } from '../document/loadedPage.ts';
import { heapEstimate, syntaxLength } from '../document/objectStore.ts';
import { copiedBytes } from '../error/allocation.ts';
import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { ParseError } from '../error/parseError.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { shownValue } from '../error/shownValue.ts';
import { UnsupportedFeatureError } from '../error/unsupportedFeatureError.ts';
import { VALUE_WEIGHT } from '../error/workBudget.ts';
import { nextTag } from '../font/embed/fontNames.ts';
import { listFonts } from '../inspect/fonts/listFonts.ts';
import { formatLength } from '../length/length.ts';
import { DEFAULT_FRACTION_DIGITS } from '../number/formatNumber.ts';
import { PdfDictionaryEntries, parsedDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import { pdfName, pdfReference } from '../object/pdfObject.ts';
import { copySourceSpans, heldContiguousBytes, isSourceStreamBytes } from '../object/streamBytes.ts';
import { chargeItems } from '../operation/itemWork.ts';
import { currentMeter, withinBudget } from '../operation/operation.ts';

import { copyLookup, placementHostFor, placementHostOf } from './placementHost.ts';

/** How `copyPage` copies a page's objects. */
export interface CopyPageOptions {
  /**
   * 'view' (default) keeps unchanged stream data as views of the source's bytes, so changing the input bytes can change what the target saves. From a document loaded from a RandomAccessSource, such data stays in the source and is read whenever the target reads it, such as at each save of the target and each read of a streamed save, so the source must stay readable and return the same bytes for as long as the target or its saves are read. Those reads count against the operation that makes them and against the source document's `maxSourceReadBytes`, an allowance of its own for each such operation.
   * 'copy' gives the target its own stream data, read during the call; from a RandomAccessSource it is read a page of `sourcePageBytes` at a time, so a source whose `maxReadBytes` is one page can be copied from, and the source is no longer needed for that data afterwards.
   */
  readonly streamData?: 'view' | 'copy';
  /** The most objects one call copies anew; past it ResourceLimitError with reason `max-copied-objects` is thrown before anything is copied. Default 1,000,000. */
  readonly maxCopiedObjects?: number;
  /** The most heap bytes the objects one call copies anew, with a direct Resources and Group, are estimated to take; past it ResourceLimitError with reason `max-copied-bytes` is thrown before anything is copied. Default 1 GiB or the source's length, whichever is larger. */
  readonly maxCopiedBytes?: number;
}

/** A page's objects as copied into a target's placement host; every reference in it names a copy by copy id. */
export interface CopiedPage {
  /** The page's effective Resources, its own or inherited: a reference to a copy, a direct dictionary, or null when it named an object that is not copied; undefined when the page has none. */
  readonly resources: PdfDirectObject | undefined;
  /** The page's Group entry, mapped as `resources` is. */
  readonly group: PdfDirectObject | undefined;
  /** The copy ids of the page's content streams, in order. */
  readonly contents: ReadonlyArray<number>;
  readonly boxes: EffectiveBoxes;
  /** Objects copied anew, the heap bytes they and a direct Resources and Group, which every call copies, are estimated to take, and objects found already copied and reused. */
  readonly copied: { readonly objects: number; readonly bytes: number; readonly reused: number };
  /** What the copy leaves out, counted over every object the page reaches, reused ones included: references copied as null because they name document structure, entries left out of form and image XObjects, and forms, tiling patterns and Type 3 fonts without Resources of their own, which look their names up in the resources of whatever paints them. */
  readonly leftBehind: { readonly severedReferences: number; readonly droppedEntries: number; readonly resourceless: number };
}

const GIBIBYTE = 1024 * 1024 * 1024;
// Heap bytes of the typed array a copy holds for each name, string, invalid token and dictionary key: a name value holding a two-byte Uint8Array was measured at about 274 heap bytes against about 50 for an integer value, so about 224 for the typed array, rounded up.
const TYPED_ARRAY_BYTES = 256;
// Heap bytes of a copied dictionary and array beyond those of an integer value, measured at about 272 for a dictionary value with empty entries and 80 for an empty array value, against 48 for an integer value.
const DICTIONARY_BYTES = 224;
const ARRAY_BYTES = 32;
const STREAM_DATA = new Set<string>(['view', 'copy']);
const DEFAULT_MAX_OBJECTS = 1_000_000;

const ROOT = pdfName('Root').bytes;
const RESOURCES = pdfName('Resources').bytes;
const GROUP = pdfName('Group').bytes;
const CONTENTS = pdfName('Contents').bytes;
const TYPE = pdfName('Type').bytes;
const SUBTYPE = pdfName('Subtype').bytes;
const PATTERN_TYPE = pdfName('PatternType').bytes;
const EXTERNAL_FILE = pdfName('F').bytes;
const S = pdfName('S').bytes;
const P = pdfName('P').bytes;
const TITLE = pdfName('Title').bytes;
const PARENT = pdfName('Parent').bytes;
const RECT = pdfName('Rect').bytes;
const FT = pdfName('FT').bytes;
const T = pdfName('T').bytes;
const KIDS = pdfName('Kids').bytes;

// ISO 32000-1:2008, 7.8.3, Table 33: these resource categories hold dictionaries keyed by resource name.
const RESOURCE_CATEGORIES = new Set(['ExtGState', 'ColorSpace', 'Pattern', 'Shading', 'XObject', 'Font', 'Properties']);
// ISO 32000-1:2008, 12.7.3.1, Table 220: the names allowed as FT values in field dictionaries.
const FIELD_TYPES = new Set(['Btn', 'Tx', 'Ch', 'Sig']);
// ISO 32000-1:2008, Table 153: the entries that link an outline item to its parent and siblings and to its children.
const OUTLINE_LINKS = [pdfName('Parent').bytes, pdfName('Prev').bytes, pdfName('Next').bytes, pdfName('First').bytes, pdfName('Last').bytes];
const BASE_FONT = pdfName('BaseFont').bytes;
const FONT_NAME = pdfName('FontName').bytes;
const FLAGS = pdfName('Flags').bytes;
const FONT_DESCRIPTOR = pdfName('FontDescriptor').bytes;
const DESCENDANT_FONTS = pdfName('DescendantFonts').bytes;

// ISO 32000-1:2008, 7.3.8.2: writers set Length from the data they write, and an indirect Length must not pull its integer object into the copy.
const LENGTH = 'Length';

// Entries of form XObjects (ISO 32000-1:2008, Table 95) and image XObjects (Table 89) that tie the XObject to its source document: its metadata, page-piece data, structure, OPI proxy, reference XObject target and associated files (ISO 32000-2:2020, Table 95, AF).
const DROPPED = new Set(['Metadata', 'PieceInfo', 'LastModified', 'StructParent', 'StructParents', 'OPI', 'Ref', 'AF']);

// Dictionaries that are document structure by their Type: the catalog (Table 28), page tree nodes and pages (Tables 29 and 30), the structure tree root and its elements (Tables 322 and 323), annotations (Table 164), the outline dictionary (Table 152) and actions (Table 193).
const STRUCTURE_TYPES = new Set(['Catalog', 'Pages', 'Page', 'StructTreeRoot', 'StructElem', 'Annot', 'Outlines', 'Action']);

// ISO 32000-1:2008, Table 194, action types, with RichMediaExecute and GoToDp that ISO 32000-2:2020, Table 201 adds.
const ACTION_TYPES = new Set([
  'GoTo',
  'GoToR',
  'GoToE',
  'Launch',
  'Thread',
  'URI',
  'Sound',
  'Movie',
  'Hide',
  'Named',
  'SubmitForm',
  'ResetForm',
  'ImportData',
  'JavaScript',
  'SetOCGState',
  'Rendition',
  'Trans',
  'GoTo3DView',
  'RichMediaExecute',
  'GoToDp',
]);

// The target of a reference copied as null.
const NO_COPY = -1;
// The closure index of an object whose references are copied as null because it is document structure.
const SEVERED = -1;

const latin1 = (bytes: Uint8Array): string => {
  let text = '';
  for (const byte of bytes) {
    text += String.fromCodePoint(byte);
  }
  return text;
};

/** What the copy resolves objects through. */
type ObjectReader = Pick<EditedObjects, 'generationOf' | 'resolve'>;

// ISO 32000-1:2008, 7.3.10: a reference to a free or missing object, or one naming another generation, is a reference to the null object.
const current = (edited: ObjectReader, reference: PdfReference): boolean => edited.generationOf(reference.objectNumber) === reference.generation;

const through = (edited: ObjectReader, value: PdfDirectObject | undefined): PdfObject | undefined => {
  if (value?.kind !== 'reference') {
    return value;
  }
  return current(edited, value) ? edited.resolve(value.objectNumber, value.generation) : undefined;
};

// The text of a name, read through one reference, or undefined for anything else.
const nameThrough = (edited: ObjectReader, value: PdfDirectObject | undefined): string | undefined => {
  const name = through(edited, value);
  return name?.kind === 'name' ? latin1(name.bytes) : undefined;
};

/**
 * Whether a dictionary is document structure by its content, with Type, Subtype, S, FT and T read through one reference:
 * - its Type names structure (see STRUCTURE_TYPES);
 * - its Parent or P names document structure, as for a page outside the page tree, whose Parent is a page tree node (ISO 32000-1:2008, Table 30), an annotation, whose P is its page (Table 164), or a structure element, whose P is its parent (Table 323);
 * - it has S and P, as every structure element must (Table 323);
 * - it has Title and one of Parent, Prev, Next, First and Last, as an outline item has (Table 153);
 * - it has Rect and a Subtype, as every annotation has (Table 164), whatever its type, those of Table 169 or another;
 * - it has an S naming an action type of Table 194 and no P, as an action has (12.6.2, Table 193), with or without Type;
 * - its FT names Btn, Tx, Ch or Sig, or it has no FT and has a string T with Kids or Parent, as fields may have an inherited FT or no type of their own (12.7.1 and Table 220).
 */
const isStructure = (edited: ObjectReader, entries: PdfDictionaryEntries, structure: NumberSet): boolean => {
  const type = nameThrough(edited, entries.get(TYPE));
  if (type !== undefined && STRUCTURE_TYPES.has(type)) {
    return true;
  }
  for (const key of [PARENT, P]) {
    const value = entries.get(key);
    if (value?.kind === 'reference' && structure.has(value.objectNumber)) {
      return true;
    }
  }
  if (entries.get(P)?.kind === 'reference' && nameThrough(edited, entries.get(S)) !== undefined) {
    return true;
  }
  if (entries.has(TITLE) && OUTLINE_LINKS.some(key => entries.has(key))) {
    return true;
  }
  if (entries.has(RECT) && nameThrough(edited, entries.get(SUBTYPE)) !== undefined) {
    return true;
  }
  if (!entries.has(P) && ACTION_TYPES.has(nameThrough(edited, entries.get(S)) ?? '')) {
    return true;
  }
  const fieldType = through(edited, entries.get(FT));
  // ISO 32000-1:2008, 7.3.7 and 7.3.10: a null entry, including an undefined reference, is equivalent to an absent entry.
  if (fieldType === undefined || fieldType.kind === 'null') {
    return (entries.has(KIDS) || entries.has(PARENT)) && through(edited, entries.get(T))?.kind === 'string';
  }
  return fieldType.kind === 'name' && fieldType.bytes.length <= 3 && FIELD_TYPES.has(latin1(fieldType.bytes));
};

/**
 * The reader the copy looks through references with, as for a Type, Subtype or font name, which runs every read in `aside`.
 * A read made to look through a reference is counted whatever becomes of the object: the walk may leave it behind, never reach it, or copy it, and a cache too small to keep it makes each look a parse.
 */
const lookingThrough = (edited: EditedObjects, aside: Aside): ObjectReader => ({
  generationOf: objectNumber => edited.generationOf(objectNumber),
  resolve: (objectNumber, generation) => aside(() => edited.resolve(objectNumber, generation)),
});

/** A set of object numbers as the walk reads it. */
interface NumberSet {
  readonly has: (objectNumber: number) => boolean;
}

// Adds the object each entry references, directly or as an item of an array the entry holds, charging a value for each entry and item read.
const addReferences = (numbers: Set<number>, entries: PdfDictionaryEntries, meter: WorkBudget): void => {
  for (const [, value] of entries.entries()) {
    meter.charge(VALUE_WEIGHT);
    if (value.kind === 'reference') {
      numbers.add(value.objectNumber);
    } else if (value.kind === 'array') {
      for (const item of value.items) {
        meter.charge(VALUE_WEIGHT);
        if (item.kind === 'reference') {
          numbers.add(item.objectNumber);
        }
      }
    }
  }
};

// The object numbers of every page and page tree node of a source, by its page list, which a loaded document never changes.
const pageTrees = new WeakMap<ReadonlyArray<PageEntry>, ReadonlySet<number>>();

// The object numbers of every page and page tree node, read once per source and charged a value for each number it adds; each node is added once, so the work is linear in the pages and nodes.
const pageTreeNumbers = (pages: ReadonlyArray<PageEntry>, meter: WorkBudget): ReadonlySet<number> => {
  const known = pageTrees.get(pages);
  if (known !== undefined) {
    return known;
  }
  const numbers = new Set<number>();
  for (const page of pages) {
    meter.charge(VALUE_WEIGHT);
    numbers.add(page.reference.objectNumber);
    for (let node = page.parent; node !== undefined && !numbers.has(node.reference.objectNumber); node = node.parent) {
      meter.charge(VALUE_WEIGHT);
      numbers.add(node.reference.objectNumber);
    }
  }
  pageTrees.set(pages, numbers);
  return numbers;
};

interface CopyCatalog {
  readonly revision: number;
  readonly root: PdfReference | undefined;
  readonly entries: PdfDictionaryEntries | undefined;
  readonly numbers: ReadonlySet<number>;
}

const catalogs = new WeakMap<EditedObjects, CopyCatalog>();

// The catalog and its direct references are read once per source revision.
const copyCatalog = (edited: EditedObjects, trailer: PdfDictionaryEntries): CopyCatalog => {
  const value = trailer.get(ROOT);
  const root = value?.kind === 'reference' ? value : undefined;
  const known = catalogs.get(edited);
  if (known?.revision === edited.objectRevision && known.root?.objectNumber === root?.objectNumber && known.root?.generation === root?.generation) {
    return known;
  }
  const catalog = root !== undefined && current(edited, root) ? edited.resolve(root.objectNumber, root.generation) : undefined;
  const entries = catalog?.kind === 'dictionary' ? catalog.entries : undefined;
  const numbers = new Set<number>();
  if (entries !== undefined) {
    addReferences(numbers, entries, currentMeter());
  }
  const result = { revision: edited.objectRevision, root, entries, numbers };
  catalogs.set(edited, result);
  return result;
};

// Document structure includes the page tree and the references listed by the trailer and catalog (ISO 32000-1:2008, Tables 15 and 28).
const structureNumbers = (catalog: CopyCatalog, pages: ReadonlyArray<PageEntry>, trailer: PdfDictionaryEntries): NumberSet => {
  const meter = currentMeter();
  const tree = pageTreeNumbers(pages, meter);
  const numbers = new Set<number>();
  addReferences(numbers, trailer, meter);
  return { has: objectNumber => tree.has(objectNumber) || catalog.numbers.has(objectNumber) || numbers.has(objectNumber) };
};

// The length of a value written as PDF syntax, without a stream's data, counted with a work list so that no nesting can exhaust the stack. Names, strings and invalid tokens count their bytes as stored, without escapes.
const serializedLength = (value: PdfObject): number => {
  const work: Array<PdfDirectObject> = [value.kind === 'stream' ? { kind: 'dictionary', entries: value.dictionary } : value];
  let length = 0;
  for (let item = work.pop(); item !== undefined; item = work.pop()) {
    switch (item.kind) {
      case 'array': {
        length += 2 + Math.max(item.items.length - 1, 0);
        for (const child of item.items) {
          work.push(child);
        }
        break;
      }
      case 'dictionary': {
        length += 4;
        for (const [key, child] of item.entries.entries()) {
          length += 2 + key.length;
          work.push(child);
        }
        break;
      }
      case 'name': {
        length += 1 + item.bytes.length;
        break;
      }
      case 'string': {
        length += 2 + (item.encoding === 'hex' ? 2 * item.bytes.length : item.bytes.length);
        break;
      }
      case 'invalid': {
        length += item.bytes.length;
        break;
      }
      case 'real': {
        length += typeof item.value === 'number' ? String(item.value).length : formatLength(item.value, DEFAULT_FRACTION_DIGITS).length;
        break;
      }
      case 'integer': {
        length += String(item.value).length;
        break;
      }
      case 'reference': {
        length += String(item.objectNumber).length + String(item.generation).length + 3;
        break;
      }
      case 'boolean': {
        length += item.value ? 4 : 5;
        break;
      }
      case 'null': {
        length += 4;
        break;
      }
    }
  }
  return length;
};

// The subset tag of a font name, "a tag followed by a plus sign" of "exactly six uppercase letters" (ISO 32000-1:2008, 9.6.4), or undefined.
const subsetTagOf = (name: PdfDirectObject | undefined): string | undefined => {
  if (name?.kind !== 'name' || name.bytes.length < 7 || name.bytes[6] !== 0x2b) {
    return undefined;
  }
  for (let index = 0; index < 6; index++) {
    const byte = name.bytes[index] ?? 0;
    if (byte < 0x41 || byte > 0x5a) {
      return undefined;
    }
  }
  return latin1(name.bytes.subarray(0, 6));
};

// The effective boxes with nothing shared with the source's page tree or between boxes, which the source reads share.
const ownBoxes = (boxes: EffectiveBoxes): EffectiveBoxes => ({
  MediaBox: ownBox(boxes.MediaBox),
  CropBox: ownBox(boxes.CropBox),
  BleedBox: ownBox(boxes.BleedBox),
  TrimBox: ownBox(boxes.TrimBox),
  ArtBox: ownBox(boxes.ArtBox),
  rotate: boxes.rotate,
  userUnit: boxes.userUnit,
});

const positiveCount = (value: number | undefined, fallback: number, name: string): number => {
  const result = value ?? fallback;
  if (!Number.isSafeInteger(result) || result <= 0) {
    throw new InvalidArgumentError(`copyPage: ${name} ${shownValue(result)} is not a positive safe integer`);
  }
  return result;
};

// How a stream's data is copied: from its span in the source, or from the edit's data when it has none, and whether into one array of the copy's own rather than as views.
interface StreamData {
  readonly span: { readonly start: number; readonly end: number } | undefined;
  readonly join: boolean;
}

type CopyRole = 'value' | 'resources' | 'name-map';

interface CopyRoot {
  readonly value: PdfDirectObject;
  readonly role: CopyRole;
}

const entryRole = (entries: PdfDictionaryEntries, role: CopyRole, key: Uint8Array, resourceOwners: ReadonlySet<PdfDictionaryEntries>): CopyRole => {
  if (role === 'resources' && RESOURCE_CATEGORIES.has(latin1(key))) {
    return 'name-map';
  }
  return role === 'value' && resourceOwners.has(entries) && latin1(key) === 'Resources' ? 'resources' : 'value';
};

const sourceCopyKey = (number: number, generation: number, role: CopyRole): string => `${String(number)} ${String(generation)} ${role}`;

// What the walk keeps for each object the page reaches, by closure index.
interface Closure {
  readonly numbers: Array<number>;
  readonly generations: Array<number>;
  readonly roles: Array<CopyRole>;
  readonly values: Array<PdfObject>;
  readonly changes: Array<ObjectChange | undefined>;
  // How each stream's data is copied.
  readonly data: Array<StreamData | undefined>;
  readonly bytes: Array<number>;
  // The closure index of each reference in the object, in walk order, or NO_COPY.
  readonly targets: Array<Array<number>>;
  // The earlier copy of the object into this target, when its change is the same; such an object is reused unless it is copied anew.
  readonly prior: Array<SourceCopy | undefined>;
  readonly anew: Array<boolean>;
  // An indirect dictionary can be reached in more than one role, which changes which values it copies.
  readonly indices: Readonly<Record<CopyRole, Map<number, number>>>;
}

interface Walk {
  readonly closure: Closure;
  readonly anewObjects: number;
  readonly anewBytes: number;
  // The bytes of the roots that are direct values, which every call copies.
  readonly rootBytes: number;
  readonly severedReferences: number;
  readonly droppedEntries: number;
  readonly resourceless: number;
  // The direct dictionaries inside copied values that are document structure, copied as null.
  readonly severedValues: ReadonlySet<PdfDirectObject>;
  // Dictionaries whose Resources entry supplies names for their own painting instructions.
  readonly resourceOwners: ReadonlySet<PdfDictionaryEntries>;
  // The font dictionaries and descriptors found as direct values inside copied values.
  readonly fonts: ReadonlyArray<FontNode>;
}

interface WalkContext {
  readonly edited: EditedObjects;
  readonly structure: NumberSet;
  readonly earlier: ReadonlyMap<string, SourceCopy> | undefined;
  // Whether the copy with this id keeps stream data as views of the source's bytes or of an edit's data, which a call that copies stream data does not reuse.
  readonly views: (id: number) => boolean;
  readonly copyData: boolean;
  readonly maxObjects: number;
  readonly maxBytes: number;
  // The budget that the bytes processed reading objects the copy does not copy count against, when the caller keeps one, and what runs such reads made while parsing an object to copy: its indirect Length, and the object stream that holds it.
  readonly uncopied: WorkBudget | undefined;
  readonly aside: Aside | undefined;
  readonly reader: ObjectReader;
}

// The bytes a root copies: a direct value is copied whole on every call, as an object read from the file would be; a reference copies nothing itself.
const rootBytesOf = (roots: ReadonlyArray<CopyRoot>): number => {
  let bytes = 0;
  for (const { value: root } of roots) {
    if (root.kind !== 'reference') {
      bytes += heapEstimate(serializedLength(root));
    }
  }
  return bytes;
};

const objectsLimit = (limit: number): ResourceLimitError =>
  new ResourceLimitError('max-copied-objects', `the page reaches more than maxCopiedObjects (${String(limit)}) objects to copy`);

const bytesLimit = (limit: number): ResourceLimitError =>
  new ResourceLimitError('max-copied-bytes', `the objects the page reaches would take more than maxCopiedBytes (${String(limit)} bytes) to copy`);

// Whether a value is copied with a typed array of its own: a name, a string or an invalid token.
const typed = (value: PdfObject): boolean => value.kind === 'name' || value.kind === 'string' || value.kind === 'invalid';

// Whether a stream is a form or image XObject, whose DROPPED entries are left out; a Subtype held in an object of its own is read through.
const isXObject = (edited: ObjectReader, dictionary: PdfDictionaryEntries): boolean => {
  const subtype = nameThrough(edited, dictionary.get(SUBTYPE));
  return subtype === 'Form' || subtype === 'Image';
};

// The dictionary of a form XObject (ISO 32000-1:2008, 7.8.3), tiling pattern (Table 75), or Type 3 font (Table 112), whose content looks names up in Resources.
const resourceOwner = (edited: ObjectReader, value: PdfObject): PdfDictionaryEntries | undefined => {
  if (value.kind === 'stream') {
    if (nameThrough(edited, value.dictionary.get(SUBTYPE)) === 'Form') {
      return value.dictionary;
    }
    const pattern = through(edited, value.dictionary.get(PATTERN_TYPE));
    return pattern?.kind === 'integer' && pattern.value === 1 ? value.dictionary : undefined;
  }
  return value.kind === 'dictionary' && nameThrough(edited, value.entries.get(SUBTYPE)) === 'Type3' ? value.entries : undefined;
};

/**
 * Walks every object the roots reach through references, with a work list and no recursion, so that its work is linear in the objects and values reached and no nesting can exhaust the stack.
 * It counts objects to copy anew and their bytes as it goes, and throws at the first object past either cap, before resolving any more.
 */
const walkClosure = (context: WalkContext, roots: ReadonlyArray<CopyRoot>): Walk => {
  const { edited, structure, earlier, views, copyData, maxObjects, maxBytes, uncopied, aside, reader } = context;
  const meter = currentMeter();
  // Whether a dictionary is document structure, counting the bytes processed since `before` against `uncopied` when it is, since such a dictionary is read but not copied; what reads in `aside` counted against `uncopied` since it held `counted` is not counted twice.
  const severs = (entries: PdfDictionaryEntries, before: number, counted: number): boolean => {
    if (!isStructure(reader, entries, structure)) {
      return false;
    }
    uncopied?.charge(meter.used - before - (uncopied.used - counted));
    return true;
  };
  const closure: Closure = {
    numbers: [],
    generations: [],
    roles: [],
    values: [],
    changes: [],
    data: [],
    bytes: [],
    targets: [],
    prior: [],
    anew: [],
    indices: { value: new Map(), resources: new Map(), 'name-map': new Map() },
  };
  let rootBytes = rootBytesOf(roots);
  let anewObjects = 0;
  let anewBytes = rootBytes;
  if (anewBytes > maxBytes) {
    throw bytesLimit(maxBytes);
  }
  let severedReferences = 0;
  const severedValues = new Set<PdfDirectObject>();
  const resourceOwners = new Set<PdfDictionaryEntries>();
  const fonts: Array<FontNode> = [];
  let droppedEntries = 0;
  let resourceless = 0;
  // The values to visit and the closure index of the object each belongs to, or -1 for a root.
  const values: Array<PdfDirectObject> = [];
  const owners: Array<number> = [];
  const roles: Array<CopyRole> = [];
  const push = (value: PdfDirectObject, owner: number, role: CopyRole): void => {
    values.push(value);
    owners.push(owner);
    roles.push(role);
  };
  // Adds bytes a copy of the owner's value takes, to the bytes copied anew when the owner is a direct root or an object copied anew, checking the cap as they grow.
  const grow = (owner: number, amount: number): void => {
    if (owner < 0) {
      rootBytes += amount;
    } else {
      closure.bytes[owner] = (closure.bytes[owner] ?? 0) + amount;
      if (closure.anew[owner] !== true) {
        return;
      }
    }
    anewBytes += amount;
    if (anewBytes > maxBytes) {
      throw bytesLimit(maxBytes);
    }
  };
  // Records an object whose content looks names up in Resources, written as an object of its own or directly: as the owner of its Resources, or among those without any.
  const noteResources = (value: PdfObject): void => {
    const owner = resourceOwner(reader, value);
    if (owner?.has(RESOURCES) === true) {
      resourceOwners.add(owner);
    } else if (owner !== undefined) {
      resourceless++;
    }
  };
  // Pushed one by one: spreading a large array into push can exceed the engine's argument limit.
  const pushChildren = (value: PdfObject, owner: number, role: CopyRole): void => {
    if (value.kind === 'array') {
      grow(owner, ARRAY_BYTES);
      for (const item of value.items) {
        push(item, owner, 'value');
      }
    } else if (value.kind === 'dictionary') {
      // Each key is copied with a typed array of its own, as entries() yields.
      grow(owner, DICTIONARY_BYTES + TYPED_ARRAY_BYTES * value.entries.size);
      for (const [key, item] of value.entries.entries()) {
        push(item, owner, entryRole(value.entries, role, key, resourceOwners));
      }
    } else if (value.kind === 'stream') {
      // A stream's data is bytes, not objects (ISO 32000-1:2008, 7.3.8.1); only its dictionary references other objects.
      grow(owner, DICTIONARY_BYTES);
      const xobject = isXObject(reader, value.dictionary);
      for (const [key, item] of value.dictionary.entries()) {
        const name = latin1(key);
        if (name === LENGTH) {
          continue;
        }
        if (xobject && DROPPED.has(name)) {
          droppedEntries++;
          continue;
        }
        grow(owner, TYPED_ARRAY_BYTES);
        push(item, owner, entryRole(value.dictionary, 'value', key, resourceOwners));
      }
    }
  };

  // The closure index of the object a reference names, after walking into it the first time, or NO_COPY.
  const reach = (reference: PdfReference, role: CopyRole): number => {
    const { objectNumber, generation } = reference;
    if (!current(edited, reference)) {
      return NO_COPY;
    }
    const reached = closure.indices[role];
    const known = reached.get(objectNumber);
    if (known !== undefined) {
      if (known === SEVERED) {
        severedReferences++;
        return NO_COPY;
      }
      return known;
    }
    if (structure.has(objectNumber)) {
      reached.set(objectNumber, SEVERED);
      severedReferences++;
      return NO_COPY;
    }
    if (edited.producedStreams.has(objectNumber)) {
      throw new UnsupportedFeatureError(
        `object ${String(objectNumber)} ${String(generation)} R is a stream generated when the document is saved; save and load the document before copying it`,
        'produced-stream',
      );
    }
    const change = edited.changes.get(objectNumber);
    const before = meter.used;
    const counted = uncopied?.used ?? 0;
    let value: PdfObject;
    let bytes: number;
    let span: { readonly start: number; readonly end: number } | undefined;
    if (change === undefined) {
      const stored = edited.store.loadWithoutData(objectNumber, aside);
      if (stored === undefined) {
        return NO_COPY;
      }
      ({ value } = stored);
      const syntax = syntaxLength(stored.source);
      bytes = heapEstimate(syntax);
      const stream = stored.source.kind === 'file' ? stored.source.stream : undefined;
      if (uncopied !== undefined && stored.source.kind === 'file') {
        // The copy holds the value alone, so what parsing the bytes around it cost, such as whitespace and comments before and after it, counts here; a read from the cache costs nothing.
        // The parse starts at the cross-reference offset, before any white space and comments ahead of the header, which objectStart leaves out.
        const around =
          stored.source.objectEnd - edited.store.index.get(objectNumber).location - syntax - (stream === undefined ? 0 : stream.dataEnd - stream.dataStart);
        uncopied.charge(Math.max(0, Math.min(around, meter.used - before - (uncopied.used - counted))));
      }
      if (value.kind === 'stream' && stream !== undefined) {
        span = { start: stream.dataStart, end: stream.dataEnd };
      }
    } else {
      value = 'value' in change ? change.value : { kind: 'null' };
      bytes = heapEstimate(serializedLength(value));
    }
    meter.charge(VALUE_WEIGHT);
    if (role !== 'name-map' && value.kind === 'dictionary' && severs(value.entries, before, counted)) {
      reached.set(objectNumber, SEVERED);
      severedReferences++;
      return NO_COPY;
    }
    if (value.kind === 'stream') {
      // ISO 32000-1:2008, 7.3.8.2, Table 5, F: "The file containing the stream data"; the bytes in the file are then ignored.
      if (value.dictionary.has(EXTERNAL_FILE)) {
        throw new UnsupportedFeatureError(
          `object ${String(objectNumber)} ${String(generation)} R is a stream whose data is in an external file`,
          'external-stream',
        );
      }
    }
    let data: StreamData | undefined;
    if (value.kind === 'stream') {
      // Copied data takes its length and one typed array. Data kept as views takes a typed array for each segment it spans, and is joined into one array when that would take more than the data; an edit's data is shared, not copied.
      const length = span === undefined ? value.data.byteLength : span.end - span.start;
      const views = span === undefined ? 0 : edited.store.source.segmentsSpanned(span.start, span.end) * TYPED_ARRAY_BYTES;
      const join = copyData || views > length;
      bytes += join ? length + TYPED_ARRAY_BYTES : views;
      data = { span, join };
    }
    const earlierCopy = earlier?.get(sourceCopyKey(objectNumber, generation, role));
    const prior = earlierCopy !== undefined && earlierCopy.change === change && !(copyData && views(earlierCopy.id)) ? earlierCopy : undefined;
    if (prior === undefined) {
      anewObjects++;
      if (anewObjects > maxObjects) {
        throw objectsLimit(maxObjects);
      }
      anewBytes += bytes;
      if (anewBytes > maxBytes) {
        throw bytesLimit(maxBytes);
      }
    }
    const index = closure.numbers.length;
    closure.numbers.push(objectNumber);
    closure.generations.push(generation);
    closure.roles.push(role);
    closure.values.push(value);
    closure.changes.push(change);
    closure.data.push(data);
    closure.bytes.push(bytes);
    closure.targets.push([]);
    closure.prior.push(prior);
    closure.anew.push(prior === undefined);
    reached.set(objectNumber, index);
    if (role !== 'name-map' || value.kind !== 'dictionary') {
      noteResources(value);
    }
    if (typed(value)) {
      grow(index, TYPED_ARRAY_BYTES);
    }
    pushChildren(value, index, role);
    return index;
  };

  for (let index = roots.length - 1; index >= 0; index--) {
    const root = roots[index];
    if (root !== undefined) {
      push(root.value, -1, root.role);
    }
  }
  for (let value = values.pop(), owner = owners.pop() ?? -1; value !== undefined; value = values.pop(), owner = owners.pop() ?? -1) {
    const role = roles.pop() ?? 'value';
    const before = meter.used;
    const counted = uncopied?.used ?? 0;
    meter.charge(VALUE_WEIGHT);
    if (value.kind !== 'reference') {
      // A direct dictionary that is document structure is copied as null, as a reference to it would be.
      if (role !== 'name-map' && value.kind === 'dictionary') {
        if (severs(value.entries, before, counted)) {
          severedValues.add(value);
          severedReferences++;
          continue;
        }
        noteResources(value);
        const key = tagKeyOf(reader, value);
        if (key !== undefined) {
          fonts.push({ entries: value.entries, key, index: undefined, owner });
        }
      }
      if (typed(value)) {
        grow(owner, TYPED_ARRAY_BYTES);
      }
      pushChildren(value, owner, role);
      continue;
    }
    const target = reach(value, role);
    if (owner >= 0) {
      closure.targets[owner]?.push(target);
    }
  }
  return { closure, anewObjects, anewBytes, rootBytes, severedReferences, droppedEntries, resourceless, severedValues, resourceOwners, fonts };
};

/**
 * Decides which reached objects are copied anew: those never copied into the target or changed since, and every object whose references would no longer name what its earlier copy names.
 * That is an earlier copy whose references were mapped to other copies or to null than they map to now, and, propagated backwards over the references with a work list, every object that reaches an object copied anew. The work is linear in the objects and references reached.
 */
const markAnew = (closure: Closure): void => {
  const { targets, prior, anew } = closure;
  const parents: Array<Array<number>> = targets.map(() => []);
  const work: Array<number> = [];
  for (const [index, list] of targets.entries()) {
    const earlier = prior[index];
    if (earlier !== undefined && earlier.targets.length !== list.length) {
      anew[index] = true;
    }
    for (const [position, target] of list.entries()) {
      if (target === NO_COPY) {
        if (earlier !== undefined && earlier.targets[position] !== NO_COPY) {
          anew[index] = true;
        }
        continue;
      }
      parents[target]?.push(index);
      const copy = prior[target];
      if (earlier !== undefined && copy !== undefined && earlier.targets[position] !== copy.id) {
        anew[index] = true;
      }
    }
  }
  for (const [index, isAnew] of anew.entries()) {
    if (isAnew) {
      work.push(index);
    }
  }
  for (let index = work.pop(); index !== undefined; index = work.pop()) {
    for (const parent of parents[index] ?? []) {
      if (anew[parent] === false) {
        anew[parent] = true;
        work.push(parent);
      }
    }
  }
};

type DictionaryValue = Extract<PdfDirectObject, { kind: 'dictionary' }>;

type Pending =
  | { readonly kind: 'array'; readonly from: ReadonlyArray<PdfDirectObject>; readonly to: Array<PdfDirectObject> }
  | { readonly kind: 'dictionary'; readonly from: PdfDictionaryEntries; readonly to: DictionaryValue; readonly role: CopyRole };

/** Copies values with every reference mapped, sharing nothing mutable with the source; containers are filled from a work list, so no nesting can exhaust the stack. */
class ValueCopier {
  private readonly work: Array<Pending> = [];
  private readonly map: (reference: PdfReference, role: CopyRole) => PdfDirectObject;
  private readonly severed: ReadonlySet<PdfDirectObject>;
  private readonly resourceOwners: ReadonlySet<PdfDictionaryEntries>;
  private readonly copied: (from: PdfDictionaryEntries, to: PdfDictionaryEntries) => void;

  // `severed` holds the direct dictionaries that are copied as null, and `copied` sees each dictionary once its copy is filled.
  constructor(
    map: (reference: PdfReference, role: CopyRole) => PdfDirectObject,
    severed: ReadonlySet<PdfDirectObject>,
    resourceOwners: ReadonlySet<PdfDictionaryEntries>,
    copied: (from: PdfDictionaryEntries, to: PdfDictionaryEntries) => void,
  ) {
    this.map = map;
    this.severed = severed;
    this.resourceOwners = resourceOwners;
    this.copied = copied;
  }

  private shallow(value: PdfDirectObject, role: CopyRole): PdfDirectObject {
    switch (value.kind) {
      case 'reference': {
        return this.map(value, role);
      }
      case 'array': {
        const to: Array<PdfDirectObject> = [];
        this.work.push({ kind: 'array', from: value.items, to });
        return { kind: 'array', items: to };
      }
      case 'dictionary': {
        if (role !== 'name-map' && this.severed.has(value)) {
          return { kind: 'null' };
        }
        const to: DictionaryValue = { kind: 'dictionary', entries: new PdfDictionaryEntries() };
        this.work.push({ kind: 'dictionary', from: value.entries, to, role });
        return to;
      }
      case 'name':
      case 'string':
      case 'invalid': {
        return { ...value, bytes: copiedBytes(value.bytes, 'the bytes of a copied value') };
      }
      default: {
        return { ...value };
      }
    }
  }

  private drain(): void {
    for (let pending = this.work.pop(); pending !== undefined; pending = this.work.pop()) {
      if (pending.kind === 'array') {
        for (const item of pending.from) {
          pending.to.push(this.shallow(item, 'value'));
        }
      } else {
        pending.to.entries = this.entries(pending.from, pending.role, () => true);
        if (pending.role !== 'name-map') {
          this.copied(pending.from, pending.to.entries);
        }
      }
    }
  }

  // The keys entries() yields are fresh copies, so the parsed-key constructor keeps them as they are, without the checks that keys from callers get.
  private entries(from: PdfDictionaryEntries, role: CopyRole, keep: (key: Uint8Array) => boolean): PdfDictionaryEntries {
    const list: Array<readonly [Uint8Array, PdfDirectObject]> = [];
    for (const [key, item] of from.entries()) {
      if (keep(key)) {
        list.push([key, this.shallow(item, entryRole(from, role, key, this.resourceOwners))]);
      }
    }
    return parsedDictionaryEntries(list);
  }

  value(value: PdfDirectObject, role: CopyRole): PdfDirectObject {
    const copy = this.shallow(value, role);
    this.drain();
    return copy;
  }

  dictionary(from: PdfDictionaryEntries, keep: (key: Uint8Array) => boolean): PdfDictionaryEntries {
    const copy = this.entries(from, 'value', keep);
    this.drain();
    return copy;
  }
}

/** The source page and copies available before committing a placement; `boxes` is what the caller's reader returned for the page. */
export interface PageCopy<Boxes = unknown> {
  readonly source: NonNullable<ReturnType<typeof internalsOf>>;
  readonly page: PdfDictionaryEntries;
  readonly catalog: PdfDictionaryEntries | undefined;
  readonly inheritedResources: boolean;
  readonly resourceReference: PdfDirectObject | undefined;
  readonly copy: Omit<CopiedPage, 'boxes'>;
  readonly boxes: Boxes;
  readonly at: (id: number) => CopiedObject | undefined;
  readonly references: ReadonlyArray<{ readonly reference: PdfReference; readonly id: number }>;
  readonly hasNonStreamContents: () => boolean;
}

/**
 * Copies the objects a page of `source` reaches into the placement host of `target`, without changing either document's objects.
 * The roots are the page's effective Resources (ISO 32000-1:2008, 7.7.3.4 and Table 30), its Group and its content streams; the page dictionary itself is not copied, so none of its other entries is followed.
 * References to free objects and to other generations are copied as null (7.3.10). An object copied into the target before is reused while neither it nor anything it reaches has changed.
 * Document structure is copied as null and counted in `severedReferences`. It includes:
 * - every page and page tree node of the source, and every object a trailer or catalog entry references, directly or in an array the entry holds (Tables 15 and 28);
 * - every dictionary that isStructure classifies: by Type, by a Parent or P naming one of those objects, or by the entries of a structure element, an outline item, an annotation, an action or an interactive form field.
 * A dictionary used as a resource category map is copied as a name map whatever its keys (7.8.3), and its values still undergo the dictionary shape checks.
 * Objects such structure alone reaches are not copied. Anything else is copied, whatever document data it holds.
 * An object found to be document structure is resolved, and charged to the operation, but copies nothing, so it does not count against maxCopiedObjects; placePage counts what reading it cost against maxStructureBytes instead. The walk stays linear in what it resolves.
 * The bytes counted against maxCopiedBytes estimate the heap a copy takes: 40 bytes for each byte of an object's syntax and 128, with more for each dictionary, array and typed array the copy holds, each view of stream data and data copied. On Node, the heap copies were measured to retain was between 0.43 and 0.93 of the estimate, for arrays of dictionaries, arrays, integers, names and strings, many small objects, and stream data split across segments.
 * A copied font whose subset tag a font of the target holds is given another tag. A loaded target's own fonts are listed once per target, on the first copy that needs them, as embedFont lists them, so a font added to the target after that is not seen.
 * Throws InvalidArgumentError for a document this library did not load or create, a page index out of range or an invalid option; UnsupportedFeatureError for a stream generated on save or held in an external file; ResourceLimitError past either cap, or, for a source loaded from a RandomAccessSource, a read past its maxSourceReadBytes or longer than its maxReadBytes; ParseError for an object that does not parse. A call that throws copies nothing.
 */
export const copyPage = (target: PdfDocument | LoadedDocument, source: LoadedDocument, pageIndex: number, options: CopyPageOptions = {}): CopiedPage =>
  preparePageCopy({
    target,
    source,
    pageIndex,
    options,
    readBoxes: (resolver, entry) => ownBoxes(effectiveBoxes(resolver, entry)),
    prepare: ({ copy, boxes }) => ({ ...copy, boxes }),
  });

/** The page `preparePageCopy` copies and what its caller makes of the copy. */
export interface PageCopyRequest<Boxes, T> {
  readonly target: PdfDocument | LoadedDocument;
  readonly source: LoadedDocument;
  readonly pageIndex: number;
  readonly options: CopyPageOptions;
  /** Reads the page's boxes before any object is copied, so a caller reads only the boxes it uses and a malformed box it does not read cannot fail the call. */
  readonly readBoxes: (resolver: ObjectResolver, entry: PageEntry) => Boxes;
  /** Makes the caller's result from the staged copies, before they are committed to the target. */
  readonly prepare: (page: PageCopy<Boxes>) => T;
  /** Counts every source read the copy makes outside the objects it copies: the boxes, the page and the ancestors it inherits Resources from, an indirect Contents array, the trailer, the catalog, the page list, each object the walk reads and finds to be document structure, each read made to look through a reference, the bytes around the value of each object it copies, from its cross-reference offset to its end, the indirect Length of each stream the walk reads and the object stream holding each object it reads, and a listing of the target's fonts when the target is the source. */
  readonly uncopied?: WorkBudget;
  /** With 'omit', the page's Group is not a root, so nothing only it reaches is read or copied and `group` is undefined. Default 'copy'. */
  readonly pageGroup?: 'copy' | 'omit';
  /** Given the source objects and catalog, names more objects to copy as values after the page's own roots, read as the catalog is. */
  readonly extraRoots?: ((objects: EditedObjects, catalog: PdfDictionaryEntries | undefined) => ReadonlyArray<PdfReference>) | undefined;
}

/** Prepares a caller's placement from the staged copies before committing them to the target. */
export const preparePageCopy = <Boxes, T>(request: PageCopyRequest<Boxes, T>): T => {
  const { target, source, pageIndex, options, readBoxes, prepare, uncopied, pageGroup = 'copy', extraRoots } = request;
  const internals = internalsOf(source);
  if (internals === undefined) {
    throw new InvalidArgumentError('copyPage: the source was not read by loadDocument');
  }
  const fontHost = fontHostOf(target);
  if (fontHost === undefined) {
    throw new InvalidArgumentError('copyPage: the target was not made by createDocument or loadDocument');
  }
  // A value that is not an integer is checked before it indexes the pages, which would convert it to a key.
  const entry = Number.isSafeInteger(pageIndex) ? internals.pages[pageIndex] : undefined;
  if (entry === undefined) {
    throw new InvalidArgumentError(`copyPage: page index ${shownValue(pageIndex)} is outside 0 to ${String(internals.pages.length - 1)}`);
  }
  const streamData = options.streamData ?? 'view';
  // A caller without type checking can pass any value.
  if (!STREAM_DATA.has(streamData)) {
    throw new InvalidArgumentError(`copyPage: streamData ${shownValue(streamData)} is neither 'view' nor 'copy'`);
  }
  const edited = internals.objects;
  const maxObjects = positiveCount(options.maxCopiedObjects, DEFAULT_MAX_OBJECTS, 'maxCopiedObjects');
  const maxBytes = positiveCount(options.maxCopiedBytes, Math.max(GIBIBYTE, edited.store.source.length), 'maxCopiedBytes');
  const existing = placementHostOf(target);

  const outside = <R>(read: () => R): R => (uncopied === undefined ? read() : withinBudget(uncopied, read));

  const staged = withDocumentOperation(source, () => {
    const { boxes, page, foundResources, catalog, structure, extra } = outside(() => {
      const boxes = readBoxes(edited, entry);
      const page = edited.resolve(entry.reference.objectNumber, entry.reference.generation);
      if (page.kind !== 'dictionary') {
        throw new ParseError(`page ${String(entry.reference.objectNumber)} ${String(entry.reference.generation)} R is not a dictionary`, 0);
      }
      const foundResources = inherited(edited, entry, { key: RESOURCES });
      const trailer = edited.trailer(internals.structure.trailer);
      const catalog = copyCatalog(edited, trailer);
      const structure = structureNumbers(catalog, internals.pages, trailer);
      return { boxes, page, foundResources, catalog, structure, extra: extraRoots?.(edited, catalog.entries) ?? [] };
    });
    const contents = contentStreams(edited, page.entries.get(CONTENTS), { uncopied, aside: uncopied === undefined ? undefined : outside });
    const resources = foundResources?.value;
    const group = pageGroup === 'copy' ? page.entries.get(GROUP) : undefined;
    const roots: Array<CopyRoot> = [];
    if (resources !== undefined) {
      roots.push({ value: resources, role: 'resources' });
    }
    for (const value of [group, ...contents, ...extra]) {
      if (value !== undefined) {
        roots.push({ value, role: 'value' });
      }
    }
    const reader = uncopied === undefined ? edited : lookingThrough(edited, outside);
    const walk = walkClosure(
      {
        edited,
        structure,
        earlier: existing?.sources.get(edited),
        views: id => {
          const copy = existing?.copies[id];
          return copy?.kind === 'stream' && copy.views;
        },
        copyData: streamData === 'copy',
        maxObjects,
        maxBytes,
        uncopied,
        aside: uncopied === undefined ? undefined : outside,
        reader,
      },
      roots,
    );
    const { closure } = walk;
    markAnew(closure);
    let objects = 0;
    let bytes = walk.rootBytes;
    for (const [index, isAnew] of closure.anew.entries()) {
      if (isAnew) {
        objects++;
        bytes += closure.bytes[index] ?? 0;
      }
    }
    if (objects > maxObjects) {
      throw objectsLimit(maxObjects);
    }
    if (bytes > maxBytes) {
      throw bytesLimit(maxBytes);
    }

    // Copy ids: objects copied anew follow every copy the target holds, in walk order; reused ones keep theirs.
    const base = existing?.copies.length ?? 0;
    const ids: Array<number> = [];
    let next = base;
    for (const [index, isAnew] of closure.anew.entries()) {
      ids.push(isAnew ? next++ : (closure.prior[index]?.id ?? NO_COPY));
    }

    const tags = subsetTags({ target, reader, outside, closure, direct: walk.fonts, existing, taken: takenTags(fontHost.existingTags) });

    const copiedReference = (reference: PdfReference, role: CopyRole): number | undefined => {
      const index = current(edited, reference) ? closure.indices[role].get(reference.objectNumber) : undefined;
      const id = index === undefined ? undefined : ids[index];
      return id === NO_COPY ? undefined : id;
    };
    const copier = new ValueCopier(
      (reference, role) => {
        const id = copiedReference(reference, role);
        return id === undefined ? { kind: 'null' } : { kind: 'reference', objectNumber: id, generation: 0 };
      },
      walk.severedValues,
      walk.resourceOwners,
      (from, to) => {
        retagEntries(tags, from, to);
      },
    );
    const copies: Array<CopiedObject> = [];
    for (const [index, isAnew] of closure.anew.entries()) {
      const value = closure.values[index];
      const role = closure.roles[index];
      if (!isAnew || value === undefined || role === undefined) {
        continue;
      }
      copies.push(copyObject({ copier, value, role, data: closure.data[index], source: edited, reader, tag: tags.names.get(index) }));
    }
    const result: Omit<CopiedPage, 'boxes'> = {
      resources: resources === undefined ? undefined : copier.value(resources, 'resources'),
      group: group === undefined ? undefined : copier.value(group, 'value'),
      contents: contentIds(contents, closure, ids, edited),
      copied: { objects, bytes, reused: closure.numbers.length - objects },
      leftBehind: { severedReferences: walk.severedReferences, droppedEntries: walk.droppedEntries, resourceless: walk.resourceless },
    };
    const prepared = prepare({
      source: internals,
      page: page.entries,
      catalog: catalog.entries,
      inheritedResources: foundResources?.from !== undefined,
      resourceReference: resources,
      copy: result,
      boxes,
      at: copyLookup(existing?.copies, copies, base),
      references: closure.numbers.flatMap((number, index) => {
        const generation = closure.generations[index];
        const id = ids[index];
        return generation === undefined || id === undefined || closure.roles[index] === 'name-map' ? [] : [{ reference: pdfReference(number, generation), id }];
      }),
      hasNonStreamContents: () =>
        contents.some(member => {
          if (member.kind !== 'reference') {
            return member.kind !== 'null';
          }
          const index = current(edited, member) ? closure.indices.value.get(member.objectNumber) : undefined;
          const value = index === undefined ? undefined : closure.values[index];
          return index === SEVERED || (value !== undefined && value.kind !== 'stream' && value.kind !== 'null');
        }),
    });
    return { prepared, closure, ids, copies, tags };
  });

  // Nothing above changed the host; everything below cannot fail.
  const host = placementHostFor(target);
  for (const copy of staged.copies) {
    host.copies.push(copy);
  }
  let copied = host.sources.get(edited);
  if (copied === undefined) {
    copied = new Map();
    host.sources.set(edited, copied);
  }
  const { closure, ids } = staged;
  for (const [index, isAnew] of closure.anew.entries()) {
    if (!isAnew) {
      continue;
    }
    copied.set(sourceCopyKey(closure.numbers[index] ?? -1, closure.generations[index] ?? -1, closure.roles[index] ?? 'value'), {
      id: ids[index] ?? NO_COPY,
      change: closure.changes[index],
      targets: (closure.targets[index] ?? []).map(target => (target === NO_COPY ? NO_COPY : (ids[target] ?? NO_COPY))),
    });
  }
  if (staged.tags.listed !== undefined) {
    host.fontsListed = true;
    for (const tag of staged.tags.listed) {
      fontHost.existingTags.add(tag);
    }
  }
  for (const { tag } of staged.tags.entries.values()) {
    fontHost.existingTags.add(tag);
  }
  for (const tag of staged.tags.names.values()) {
    fontHost.existingTags.add(tag);
  }
  return staged.prepared;
};

// ISO 32000-1:2008, Table 30, Contents: "a single stream or an array of streams". An indirect array is read through, as appending content reads it; its members are the roots, not the array object.
// Reading an indirect array, which the copy does not copy, counts against `uncopied`. Reading a stream counts there only as the walk counts every stream it copies, so finding where a stream whose Length is wrong ends counts only against the operation, whether Contents names the stream or an array names it.
const contentStreams = (
  edited: EditedObjects,
  contents: PdfDirectObject | undefined,
  { uncopied, aside }: { readonly uncopied: WorkBudget | undefined; readonly aside: Aside | undefined },
): ReadonlyArray<PdfDirectObject> => {
  if (contents === undefined || contents.kind === 'null') {
    return [];
  }
  if (contents.kind === 'reference') {
    if (!current(edited, contents)) {
      return [];
    }
    const change = edited.changes.get(contents.objectNumber);
    if (change !== undefined) {
      return 'value' in change && change.value.kind === 'array' ? change.value.items : [contents];
    }
    const meter = currentMeter();
    const before = meter.used;
    const counted = uncopied?.used ?? 0;
    // Read without a stream's data, which the walk takes as views later, so that a content stream split across segments is not copied to tell it from an array.
    const value = edited.store.loadWithoutData(contents.objectNumber, aside)?.value;
    if (value?.kind !== 'array') {
      return [contents];
    }
    // What reads in `aside` counted against `uncopied` is not counted twice.
    uncopied?.charge(meter.used - before - (uncopied.used - counted));
    return value.items;
  }
  if (contents.kind === 'array') {
    return contents.items;
  }
  throw new ParseError('the Contents of the page is neither a stream nor an array', 0);
};

// The copy ids of the content streams, in order; a member that is no reference to a copied stream is skipped (ISO 32000-1:2008, 7.3.10 reads a reference to a free object as null).
const contentIds = (contents: ReadonlyArray<PdfDirectObject>, closure: Closure, ids: ReadonlyArray<number>, edited: EditedObjects): ReadonlyArray<number> => {
  const list: Array<number> = [];
  for (const member of contents) {
    if (member.kind !== 'reference' || !current(edited, member)) {
      continue;
    }
    const index = closure.indices.value.get(member.objectNumber);
    if (index === undefined || index === SEVERED || closure.values[index]?.kind !== 'stream') {
      continue;
    }
    list.push(ids[index] ?? NO_COPY);
  }
  return list;
};

const copyObject = (input: {
  readonly copier: ValueCopier;
  readonly value: PdfObject;
  readonly role: CopyRole;
  readonly data: StreamData | undefined;
  readonly source: EditedObjects;
  readonly reader: ObjectReader;
  // The tag a name object is given.
  readonly tag: string | undefined;
}): CopiedObject => {
  const { copier, value, role, data, source, reader, tag } = input;
  if (value.kind !== 'stream') {
    const copy = copier.value(value, role);
    return { kind: 'value', value: copy.kind === 'name' && tag !== undefined ? retagged(copy, tag) : copy };
  }
  const xobject = isXObject(reader, value.dictionary);
  const dictionary = copier.dictionary(value.dictionary, key => {
    const name = latin1(key);
    return name !== LENGTH && !(xobject && DROPPED.has(name));
  });
  // Data read unchanged from the file, the only data with a span, is taken from the source's segments as views, or from a paged source as a range read when the target reads it; ByteSource holds fixed buffers only. An edit's data is kept as the edit holds it.
  const span = data?.span;
  const meter = currentMeter();
  const bytes = span === undefined ? value.data : source.store.source.streamBytes(span.start, span.end, meter);
  if (data?.join !== true) {
    // Data left in a paged source holds only the source's reads past its cache, so that the target keeps neither the source's page cache nor its document alive.
    return { kind: 'stream', dictionary, data: isSourceStreamBytes(bytes) ? bytes.pastCacheOnly() : bytes, views: true };
  }
  if (isUint8Array(bytes)) {
    meter.charge(bytes.byteLength);
    return { kind: 'stream', dictionary, data: copiedBytes(bytes, 'the copy of the stream data'), views: false };
  }
  // Data in a paged source is read a page at a time, so that a source whose maxReadBytes is a page can be copied from.
  return { kind: 'stream', dictionary, data: isSourceStreamBytes(bytes) ? copySourceSpans(bytes, meter) : heldContiguousBytes(bytes, meter), views: false };
};

// ISO 32000-1:2008, Table 110: the font types, whose dictionaries name the font in BaseFont (Tables 111, 112, 117 and 121).
const FONT_SUBTYPES = new Set(['Type0', 'Type1', 'MMType1', 'Type3', 'TrueType', 'CIDFontType0', 'CIDFontType2']);

/** The subset tags a font copied in one call must not take: those the target's FontHost holds, read in place, and those this call adds. */
interface TakenTags {
  readonly has: (tag: string) => boolean;
  readonly add: (tag: string) => void;
}

const takenTags = (held: ReadonlySet<string>): TakenTags => {
  const added = new Set<string>();
  return {
    has: tag => held.has(tag) || added.has(tag),
    add: tag => {
      added.add(tag);
    },
  };
};

// A font dictionary or font descriptor the page reaches, held as an object of its own or as a direct value inside a copied value.
interface FontNode {
  readonly entries: PdfDictionaryEntries;
  // The entry that holds the font's name: BaseFont or FontName.
  readonly key: Uint8Array;
  // The closure index of the object whose value it is, or undefined for a direct value.
  readonly index: number | undefined;
  // The closure index of the object that holds it, itself for an object, or -1 for a value inside a direct root.
  readonly owner: number;
}

/** Where a subset tag a copy carries is: in the name entry of a font dictionary or font descriptor, or in a name object such an entry references. */
type TagHolder =
  | { readonly kind: 'entry'; readonly node: FontNode; readonly tag: string }
  | { readonly kind: 'name'; readonly index: number; readonly tag: string };

interface Tags {
  // The tag each font dictionary or descriptor copied anew is given, by the source dictionary its copy is made from, with the entry that holds it.
  readonly entries: ReadonlyMap<PdfDictionaryEntries, { readonly key: Uint8Array; readonly tag: string }>;
  // The tag each name object copied anew is given, by closure index.
  readonly names: ReadonlyMap<number, string>;
  // The subset tags of a loaded target's own fonts, when this call listed them.
  readonly listed: ReadonlyArray<string> | undefined;
}

// The entry of a font dictionary or font descriptor that holds its name, with or without Type: BaseFont of a font of a type of Table 110, and FontName of a descriptor, which has Flags (Table 122).
const tagKeyOf = (edited: ObjectReader, value: PdfObject): Uint8Array | undefined => {
  if (value.kind !== 'dictionary') {
    return undefined;
  }
  const { entries } = value;
  if (!entries.has(BASE_FONT) && !entries.has(FONT_NAME)) {
    return undefined;
  }
  const type = nameThrough(edited, entries.get(TYPE));
  if (entries.has(BASE_FONT) && (type === 'Font' || FONT_SUBTYPES.has(nameThrough(edited, entries.get(SUBTYPE)) ?? ''))) {
    return BASE_FONT;
  }
  return entries.has(FONT_NAME) && (type === 'FontDescriptor' || entries.has(FLAGS)) ? FONT_NAME : undefined;
};

// The tag the earlier copy of an object holder carries.
const tagOfCopy = (copy: CopiedObject | undefined, key: Uint8Array | undefined): string | undefined => {
  if (copy?.kind !== 'value') {
    return undefined;
  }
  if (key === undefined) {
    return subsetTagOf(copy.value);
  }
  return copy.value.kind === 'dictionary' ? subsetTagOf(copy.value.entries.get(key)) : undefined;
};

// A name with its subset tag replaced by `tag`.
const retagged = (name: Extract<PdfDirectObject, { kind: 'name' }>, tag: string): PdfDirectObject => {
  const bytes = copiedBytes(name.bytes, 'the bytes of a name');
  for (let index = 0; index < 6; index++) {
    bytes[index] = tag.codePointAt(index) ?? 0x41;
  }
  return { kind: 'name', bytes };
};

/**
 * The tag holders grouped by font: a font with its descendant fonts, their descriptors and the name objects they hold their names in, joined through FontDescriptor, DescendantFonts, BaseFont and FontName (ISO 32000-1:2008, Tables 117 and 121) whether each is an object of its own or a direct value, with a union of sets.
 * `direct` lists the font dictionaries and descriptors the walk found as direct values. The groups and their holders are in walk order; each font node is charged once, as is each item of an array of descendant fonts however many fonts name it, and the work is linear in both.
 */
const fontGroups = (edited: ObjectReader, closure: Closure, direct: ReadonlyArray<FontNode>): Array<Array<TagHolder>> => {
  const nodes: Array<FontNode> = [];
  for (const [index, value] of closure.values.entries()) {
    if (closure.roles[index] === 'name-map') {
      continue;
    }
    const key = tagKeyOf(edited, value);
    if (key !== undefined && value.kind === 'dictionary') {
      nodes.push({ entries: value.entries, key, index, owner: index });
    }
  }
  for (const node of direct) {
    nodes.push(node);
  }
  // Start nodes for the same dictionary in one group, retaining each node's owner for copy and reuse checks.
  const ids = new Map<PdfDictionaryEntries, number>();
  const parent: Array<number> = [];
  for (const [id, { entries }] of nodes.entries()) {
    const first = ids.get(entries);
    parent.push(first ?? id);
    if (first === undefined) {
      ids.set(entries, id);
    }
  }
  // Name objects get ids after the font nodes.
  const nameIds = new Map<number, number>();
  const find = (id: number): number => {
    let root = id;
    while ((parent[root] ?? root) !== root) {
      root = parent[root] ?? root;
    }
    for (let node = id; node !== root;) {
      const next = parent[node] ?? root;
      parent[node] = root;
      node = next;
    }
    return root;
  };
  const join = (left: number, right: number | undefined): void => {
    if (right !== undefined) {
      parent[find(right)] = find(left);
    }
  };
  const indexOf = (value: PdfDirectObject | undefined): number | undefined => {
    if (value?.kind !== 'reference' || !current(edited, value)) {
      return undefined;
    }
    const index = closure.indices.value.get(value.objectNumber);
    return index === undefined || index === SEVERED ? undefined : index;
  };
  // The node of a member a font names, an object or a direct value.
  const member = (value: PdfDirectObject | undefined): number | undefined => {
    const target = value?.kind === 'dictionary' ? value : closure.values[indexOf(value) ?? -1];
    return target?.kind === 'dictionary' ? ids.get(target.entries) : undefined;
  };
  const holders: Array<{ readonly holder: TagHolder; readonly id: number }> = [];
  // The first font each array of descendant fonts lists, whose group holds the array's others once the array is read.
  const listed = new Map<ReadonlyArray<PdfDirectObject>, number | undefined>();
  const meter = currentMeter();
  for (const [id, node] of nodes.entries()) {
    meter.charge(VALUE_WEIGHT);
    const name = node.entries.get(node.key);
    const held = indexOf(name);
    const nameObject = held === undefined ? undefined : closure.values[held];
    if (held !== undefined && nameObject?.kind === 'name') {
      let nameId = nameIds.get(held);
      if (nameId === undefined) {
        nameId = parent.length;
        parent.push(nameId);
        nameIds.set(held, nameId);
      }
      join(id, nameId);
      const tag = subsetTagOf(nameObject);
      if (tag !== undefined) {
        holders.push({ holder: { kind: 'name', index: held, tag }, id: nameId });
      }
    } else {
      const tag = subsetTagOf(name);
      if (tag !== undefined) {
        holders.push({ holder: { kind: 'entry', node, tag }, id });
      }
    }
    join(id, member(node.entries.get(FONT_DESCRIPTOR)));
    const descendants = node.entries.get(DESCENDANT_FONTS);
    const array = descendants?.kind === 'array' ? descendants : closure.values[indexOf(descendants) ?? -1];
    if (array?.kind === 'array') {
      if (!listed.has(array.items)) {
        chargeItems(array.items.length);
        const members = array.items.map(member).filter(font => font !== undefined);
        const [first] = members;
        for (const font of members) {
          join(first ?? font, font);
        }
        listed.set(array.items, first);
      }
      join(id, listed.get(array.items));
    }
  }
  // A name object several fonts hold their names in is one holder.
  const groups = new Map<number, Array<TagHolder>>();
  const named = new Set<number>();
  for (const { holder, id } of holders) {
    if (holder.kind === 'name') {
      if (named.has(holder.index)) {
        continue;
      }
      named.add(holder.index);
    }
    const root = find(id);
    const group = groups.get(root) ?? [];
    group.push(holder);
    groups.set(root, group);
  }
  return [...groups.values()];
};

// Whether a holder is copied in this call: an object copied anew, or a direct value inside one or inside a direct root.
const holderAnew = (closure: Closure, holder: TagHolder): boolean => {
  const owner = holder.kind === 'name' ? holder.index : holder.node.owner;
  return owner < 0 || closure.anew[owner] === true;
};

/**
 * Chooses one subset tag for each font a copy holds anew, so that "Different subsets in the same PDF file shall have different tags" (ISO 32000-1:2008, 9.6.4):
 * the tag a reused member of the font carries, else the font's own tag when the target holds no font with it, else the next tag by nextTag that neither the target nor another copied font holds.
 * Only a member that is an object of its own is read for a reused tag: a direct member of a reused object is reused with it, and the object reaches the rest of the font, so the font has a reused member of its own whenever one of its direct members is reused and another member is copied anew.
 * The taken tags are the target's FontHost tags, which hold the tags copied into it before, the tags of the fonts a loaded target holds, listed once per target, so that a font added to the target later is not seen, and those of the fonts it built.
 * The tags that are kept are settled first, so that a moved tag never lands on a tag another copied font keeps; moved fonts are taken in the order of their tags, with one cursor that only advances, so the steps are linear in the taken and moved tags, and each step is charged.
 */
const subsetTags = (input: {
  readonly target: PdfDocument | LoadedDocument;
  readonly reader: ObjectReader;
  // Runs a read of the target, which is a read of the source when the target is the source.
  readonly outside: <R>(read: () => R) => R;
  readonly closure: Closure;
  readonly direct: ReadonlyArray<FontNode>;
  readonly existing: PlacementHost | undefined;
  readonly taken: TakenTags;
}): Tags => {
  const { target, reader, outside, closure, direct, existing, taken } = input;
  const decided: Array<{ readonly holders: ReadonlyArray<TagHolder>; readonly tag: string }> = [];
  const undecided: Array<{ readonly holders: ReadonlyArray<TagHolder>; readonly tag: string }> = [];
  for (const holders of fontGroups(reader, closure, direct)) {
    if (!holders.some(holder => holderAnew(closure, holder))) {
      continue;
    }
    let reused: string | undefined;
    for (const holder of holders) {
      const index = holder.kind === 'name' ? holder.index : holder.node.index;
      const prior = index === undefined ? undefined : closure.prior[index];
      if (index !== undefined && closure.anew[index] === false && prior !== undefined) {
        reused ??= tagOfCopy(existing?.copies[prior.id], holder.kind === 'name' ? undefined : holder.node.key);
      }
    }
    const [first] = holders;
    if (reused !== undefined) {
      decided.push({ holders, tag: reused });
    } else if (first !== undefined) {
      undecided.push({ holders, tag: first.tag });
    }
  }
  let listed: Array<string> | undefined;
  if (undecided.length > 0 && 'page' in target) {
    if (existing?.fontsListed !== true) {
      listed = [];
      for (const font of outside(() => listFonts(target, { shownOn: false })).fonts) {
        if (font.subset.state !== 'not-subset' && font.subset.tag !== undefined) {
          listed.push(font.subset.tag);
          taken.add(font.subset.tag);
        }
      }
    }
    for (const tag of internalsOf(target)?.builtFontTags() ?? []) {
      taken.add(tag);
    }
  }
  const moved: Array<{ readonly holders: ReadonlyArray<TagHolder>; readonly tag: string }> = [];
  for (const group of undecided) {
    if (taken.has(group.tag)) {
      moved.push(group);
    } else {
      taken.add(group.tag);
      decided.push(group);
    }
  }
  const meter = currentMeter();
  let cursor: string | undefined;
  for (const group of moved.toSorted((left, right) => (left.tag < right.tag ? -1 : left.tag > right.tag ? 1 : 0))) {
    // Every tag from the group's own to the cursor is taken, so the first free tag after the cursor is the first after the group's own.
    let chosen = cursor !== undefined && cursor > group.tag ? cursor : group.tag;
    while (taken.has(chosen)) {
      meter.charge(VALUE_WEIGHT);
      chosen = nextTag(chosen);
    }
    taken.add(chosen);
    cursor = chosen;
    decided.push({ holders: group.holders, tag: chosen });
  }
  const entries = new Map<PdfDictionaryEntries, { readonly key: Uint8Array; readonly tag: string }>();
  const names = new Map<number, string>();
  for (const { holders, tag } of decided) {
    for (const holder of holders) {
      if (!holderAnew(closure, holder)) {
        continue;
      }
      if (holder.kind === 'name') {
        names.set(holder.index, tag);
      } else {
        entries.set(holder.node.entries, { key: holder.node.key, tag });
      }
    }
  }
  return { entries, names, listed };
};

// Gives the copy of a font dictionary or descriptor the tag chosen for it.
const retagEntries = (tags: Tags, from: PdfDictionaryEntries, to: PdfDictionaryEntries): void => {
  const chosen = tags.entries.get(from);
  const name = chosen === undefined ? undefined : to.get(chosen.key);
  if (chosen !== undefined && name?.kind === 'name') {
    to.set(chosen.key, retagged(name, chosen.tag));
  }
};
