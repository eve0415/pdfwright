import type { PageContentStreams } from '../content/pageContent.ts';
import type { PdfDate } from '../date/pdfDate.ts';
import type { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import type { PdfDirectObject, PdfObject, PdfReference, ReadonlyPdfDirectObject } from '../object/pdfObject.ts';
import type { PdfObject as PublicPdfObject, ReadonlyPdfObject as PublicReadonlyPdfObject } from '../object/publicObject.ts';
import type { ContentContext } from './appendContent.ts';
import type { ContentBuilder } from './contentBuilder.ts';
import type { PageGeometry } from './pageGeometry.ts';
import type { ResourceObjects } from './pageResources.ts';
import type { PageEntry, TreeNode } from './pageTree.ts';
import type { PdfRect } from './rect.ts';
import type { ResourceCategory } from './resourceSharing.ts';

import { pdfDateObject } from '../date/pdfDate.ts';
import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { ParseError } from '../error/parseError.ts';
import { shownValue } from '../error/shownValue.ts';
import { ValidationError } from '../error/validationError.ts';
import { formatLength } from '../length/length.ts';
import { DEFAULT_FRACTION_DIGITS } from '../number/formatNumber.ts';
import { cloneDirect, copyObject } from '../object/cloneObject.ts';
import { latin1, referenceKey, referenceLabel } from '../object/objectValues.ts';
import { parsedDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import { pdfArray, pdfName, pdfReal } from '../object/pdfObject.ts';
import { currentMeter } from '../operation/operation.ts';

import { appendPageContent } from './appendContent.ts';
import { pageGeometry } from './pageGeometry.ts';
import { addPageResource } from './pageResources.ts';
import { nodeEntries, PAGE_BOXES, pageDictionary } from './pageTree.ts';
import { rect } from './rect.ts';

/** One of the five page boundaries defined by ISO 32000-1:2008, 7.7.3.3, Table 30. */
export type BoxName = 'MediaBox' | 'CropBox' | 'BleedBox' | 'TrimBox' | 'ArtBox';

const BOX_NAMES: ReadonlySet<unknown> = new Set(PAGE_BOXES);

const isBoxName = (value: unknown): value is BoxName => BOX_NAMES.has(value);

/** The page boundary that `call` is given as its parameter or option `argument`; any other value throws InvalidArgumentError `page-box-name`. */
export const requireBoxName = (call: string, value: unknown, argument = 'box'): BoxName => {
  // A caller without type checking can pass any value, and the page dictionary would answer for an arbitrary key.
  if (!isBoxName(value)) {
    throw new InvalidArgumentError(`${call}: box ${shownValue(value)} is not one of ${PAGE_BOXES.join(', ')}`, 'page-box-name', argument);
  }
  return value;
};

/** A normalized page boundary with its explicit or inherited origin; inherited CropBox, BleedBox, TrimBox, and ArtBox values use ISO 32000-1:2008, 7.7.3.3, Table 30 defaults. */
export interface EffectiveBox {
  /** Normalised to lower-left and upper-right corners. */
  readonly rect: readonly [number, number, number, number];
  /** Whether the page or an ancestor sets the box, rather than an ISO 32000-1:2008, Table 30 default applying. */
  readonly explicit: boolean;
  /** The page tree node the value is inherited from. */
  readonly inheritedFrom?: PdfReference;
}

/** The five effective page boxes plus rotation and user-unit scaling after inheritance and defaults under ISO 32000-1:2008, 7.7.3.3–7.7.3.4. */
export type EffectiveBoxes = Readonly<Record<BoxName, EffectiveBox>> & { readonly rotate: number; readonly userUnit: number };

/** A page's Resources entry as written and the page tree node it is inherited from (ISO 32000-1:2008, 7.7.3.4, Table 30). */
export interface ResourcesEntry {
  /** The entry, borrowed: a reference for an indirect Resources, and the dictionary the document holds for a direct one. Undefined when neither the page nor an ancestor has one; an entry that is null or refers to a missing object counts as absent (7.3.7 and 7.3.10). */
  readonly value: ReadonlyPdfDirectObject | undefined;
  /** The page tree node the entry is inherited from, absent when the page holds it. */
  readonly inheritedFrom?: PdfReference;
}

/** Reads effective page boxes and resources and edits boxes, content, date, and page-piece data; changed boxes must have nonzero area inside MediaBox when saved, or save raises ValidationError under the writer's policy for ISO 32000-1:2008, 7.7.3.3, Table 30 boundaries. */
export interface LoadedPage {
  readonly index: number;
  readonly reference: PdfReference;
  /** The five page boxes with inheritance and defaults applied (ISO 32000-1:2008, 7.7.3.3, Table 30 and 7.7.3.4). */
  boxes: () => EffectiveBoxes;
  /** One page box with inheritance and defaults applied, read with only the boxes it defaults to: the MediaBox, and the CropBox for any other box (ISO 32000-1:2008, 7.7.3.3, Table 30), so a malformed box it does not need is never read. */
  box: (name: BoxName) => EffectiveBox;
  /** The page's UserUnit, 1 by default (ISO 32000-1:2008, 7.7.3.4, Table 30). */
  userUnit: () => number;
  /**
   * The page as shown by `box`, the CropBox by default as `renderPage` shows it: the box clipped to the MediaBox (ISO 32000-1:2008, 14.11.2), the page's Rotate and UserUnit, the size of the rotated box in points (7.7.3.3, Table 30), and a frozen matrix mapping the page's unrotated default user space onto that box at the origin, which `placePage` writes as the form's Matrix (8.10.1, Table 95). It reads only that box, the boxes it defaults to, the MediaBox, Rotate and UserUnit, so a malformed box it does not need is never read.
   * A box with no area inside the MediaBox throws ValidationError with reason `page-box-empty`, a Rotate that is not a multiple of 90 ParseError with reason `page-rotate`, and a box, Rotate or UserUnit that cannot be read, or a UserUnit that gives no finite positive size or no finite matrix, ParseError. A `box` that is not one of the five boxes throws InvalidArgumentError with reason `page-box-name` before anything is read.
   */
  geometry: (box?: BoxName) => PageGeometry;
  /** The effective resource dictionary, own or inherited, as a fresh copy; a Resources that does not parse or is not a dictionary throws ParseError. */
  resources: () => PdfDictionaryEntries;
  /**
   * The page's content streams decoded, each into an array of the caller's own, with their positions in the Contents array and their references (ISO 32000-1:2008, 7.7.3.3, Table 30 and 7.8.2), in order; every stream is decoded before the call returns.
   * A null item, or a reference to a missing object, is skipped without a warning (7.3.10). An item that cannot be read, is not a stream or cannot be decoded, such as one with a filter pdfwright does not decode, is left out with a `content-unreadable` warning carrying the `reason` of the error behind it where that error has one, and the items after it are still read. Decoder repair warnings, such as a Flate checksum mismatch, are left out.
   * Each stream is decoded and charged as `decodeStream` decodes and charges it, the copy of unfiltered data included. Together the streams are bounded by the smaller of the document's `maxDecodedBytes` and `options.maxDecodedBytes`, which can only lower it: each stream is decoded with what the streams before it leave of that total, and past it the call throws ResourceLimitError with reason `max-decoded-bytes`.
   * `options.maxHeldBytes`, capped by the document's own `LoadOptions.maxHeldBytes`, bounds the bytes the call holds at once as `decodeStream`'s `maxHeldBytes` counts them, every entry already decoded counted, its array's bytes and a fixed figure for its objects, until the call returns, past which it throws ResourceLimitError with reason `max-held-bytes` (CWE-770). An option that is not a non-negative safe integer throws InvalidArgumentError with reason `invalid-limit`, and options that are not an object with reason `stream-options`.
   */
  contentStreams: (options?: { maxDecodedBytes?: number; maxHeldBytes?: number }) => PageContentStreams;
  /** The page's Resources entry as written, own or inherited, with the page tree node it is inherited from; the value is borrowed, as `LoadedDocument.read` returns objects, and is not checked to be a dictionary, while a reference to an object that does not parse throws ParseError, since whether it names null decides whether the entry is present (ISO 32000-1:2008, 7.3.10). */
  resourcesEntry: () => ResourcesEntry;
  /**
   * Sets one of the page's own boxes, or removes it with undefined so that the inherited value or the ISO 32000-1:2008, Table 30 default applies.
   * Only the page object changes, never an ancestor it inherits from; save validates changed boxes at its fractionDigits, requiring non-zero area inside the written MediaBox. A changed MediaBox moves no other box: save writes one it leaves outside as it is, with the warning `page-box-outside-media-box`.
   */
  setBox: (box: BoxName, rect: PdfRect | undefined) => void;
  /**
   * Adds a resource under the first free name made of the prefix and a number (CS1, CS2, … for colour spaces by default) and returns the name's bytes.
   * The value, which can be borrowed from `LoadedDocument.read`, is copied, and a stream value is added as a new object that keeps its data, as `LoadedDocument.set` does. Only the page, its own resources object, or new copies of resources other pages share are changed; while another page's Resources does not parse, a category object read from the file is copied once, since that Resources may name it, and later additions change the copy in place.
   * A Resources that does not parse or is not a dictionary throws ParseError before anything changes.
   */
  addResource: (category: ResourceCategory, value: PublicPdfObject | PublicReadonlyPdfObject, options?: { prefix?: string }) => Uint8Array<ArrayBuffer>;
  /**
   * Adds a content stream after the existing ones, which are never rewritten: raw content bytes, or content drawn with a builder whose resources are added to the page under unused names.
   * With isolate (the default) the existing content is wrapped in q and Q, so the new content starts in the default graphics state. That content is decoded and read for the wrapper to end what it leaves open, a graphics state save, a path, a text object or a marked-content sequence, and to hold one q more for each Q it has no q for (ISO 32000-1:2008, 8.4.2). Such a Q, which readers otherwise ignore, then restores the state the page starts with, so what the existing content draws after it can change; `isolate: false` leaves it as it was. Existing content that cannot be read, an operand nested deeper than `maxNesting` included, that leaves an inline image without its ID or EI (8.9.7), or that needs more than the 28 levels of Annex C, Table C.1 for those, throws ValidationError with reason `page-content-unchecked`, and content that decodes to more than `maxDecodedBytes` throws ResourceLimitError with reason `max-decoded-bytes`; `isolate: false` reads nothing of it, so drawn content that paints all-zero DeviceCMYK without setting its overprint state throws ValidationError with reason `invisible-overprint`, and raw content that paints throws it with reason `raw-content-unchecked`, since that content can leave overprint mode 1 on (8.6.7), unless the page has no content of its own or an earlier append isolated it. Content an earlier append isolated, and drawn content appended since, is neither read nor wrapped again until an edit changes it, so many appends to one page nest it no deeper than one.
   * Drawn content that uses a resource on a page whose Resources does not parse or is not a dictionary throws ParseError before anything changes; content that needs no resources is still appended, and that Resources is left as it is.
   * Raw content that ends what it did not begin, or that leaves a graphics state save, a marked-content sequence, a text object, an inline image or a path neither painted nor clipped open, throws ValidationError with reason `raw-content-unchecked`; drawn content that leaves such a path open throws reason `text-object`.
   * Raw content whose `length` is not a non-negative safe integer throws InvalidArgumentError with reason `invalid-stream-data`, and a copy of it that the engine refuses to allocate throws ResourceLimitError with reason `allocation-failed`.
   */
  appendContent: (content: Uint8Array | ((content: ContentBuilder) => void), options?: { isolate?: boolean }) => void;
  lastModified: () => PublicPdfObject | undefined;
  /**
   * Sets the page's LastModified date, or removes it with undefined; no other edit changes it.
   * Removing it is refused while the page has PieceInfo, which ISO 32000-1:2008, Table 30 says requires it.
   */
  setLastModified: (date: PdfDate | undefined) => void;
  pieceInfo: () => PublicPdfObject | undefined;
}

/** The objects a page reads and changes. */
export type PageObjects = ResourceObjects;

/** Resolves indirect objects, including changes made to the document. */
export interface ObjectResolver {
  resolve: (objectNumber: number, generation: number) => PdfObject;
  deref: (value: PdfDirectObject | undefined) => PdfObject | undefined;
}

const MEDIA_BOX = pdfName('MediaBox').bytes;
const CROP_BOX = pdfName('CropBox').bytes;
const ROTATE = pdfName('Rotate').bytes;
const USER_UNIT = pdfName('UserUnit').bytes;
const RESOURCES = pdfName('Resources').bytes;
const LAST_MODIFIED = pdfName('LastModified').bytes;
const PIECE_INFO = pdfName('PieceInfo').bytes;

/** Reads a number, or throws ParseError naming the object and key; a real may hold an exact length set by an edit. */
export const numberValue = (value: PdfObject | undefined, where: string): number => {
  if (value?.kind === 'integer') {
    return value.value;
  }
  if (value?.kind === 'real') {
    return typeof value.value === 'number' ? value.value : Number(formatLength(value.value, DEFAULT_FRACTION_DIGITS));
  }
  const found = value?.kind === 'invalid' ? `the token ${latin1(value.bytes)}` : (value?.kind ?? 'nothing');
  throw new ParseError(`${where} must be a number but is ${found}`, 0);
};

// ISO 32000-1:2008, 7.9.5: "A rectangle shall be written as an array of four numbers giving the coordinates of a pair of diagonally opposite corners." Rectangles are normalised, as its NOTE says readers should be prepared to do.
export const readPageRectangle = (resolver: Pick<ObjectResolver, 'deref'>, value: PdfDirectObject, where: string): EffectiveBox['rect'] => {
  const array = resolver.deref(value);
  if (array?.kind !== 'array' || array.items.length !== 4) {
    throw new ParseError(`${where} is not an array of four numbers`, 0);
  }
  const [x1, y1, x2, y2] = array.items.map((item, index) => numberValue(resolver.deref(item), `${where}[${String(index)}]`));
  return [Math.min(x1 ?? 0, x2 ?? 0), Math.min(y1 ?? 0, y2 ?? 0), Math.max(x1 ?? 0, x2 ?? 0), Math.max(y1 ?? 0, y2 ?? 0)];
};

export interface Found {
  readonly value: PdfDirectObject;
  readonly from?: PdfReference;
}

// What a page or page tree node inherits for one key: the value found, or what reading it threw.
type Inheritance = { readonly found: Found | undefined } | { readonly error: unknown };

/** Inherited values shared by pages and their ancestors during one load or comparison, with the errors reading them threw. */
export interface InheritedCache {
  readonly pages: WeakMap<PageEntry, Map<string, Inheritance>>;
  readonly ancestors: WeakMap<TreeNode, Map<string, Inheritance>>;
  /** What following a reference threw, by object number and generation, so that an object several pages name is parsed once even when it cannot be. */
  readonly failed: Map<string, { readonly error: unknown }>;
}

export const createInheritedCache = (): InheritedCache => ({ pages: new WeakMap(), ancestors: new WeakMap(), failed: new Map() });

const remember = <Holder extends object>(holders: WeakMap<Holder, Map<string, Inheritance>>, holder: Holder, name: string, inheritance: Inheritance): void => {
  let values = holders.get(holder);
  if (values === undefined) {
    values = new Map();
    holders.set(holder, values);
  }
  values.set(name, inheritance);
};

const settle = (inheritance: Inheritance): Found | undefined => {
  if ('error' in inheritance) {
    throw inheritance.error;
  }
  return inheritance.found;
};

// ISO 32000-1:2008, 7.3.10 reads a reference to a missing object as null, and 7.3.7 treats a null value as an absent entry.
const present = (resolver: ObjectResolver, value: PdfDirectObject | undefined): value is PdfDirectObject =>
  value !== undefined && resolver.deref(value)?.kind !== 'null';

// As present, throwing again what following the same reference threw before rather than parsing its object again.
const presentOnce = (resolver: ObjectResolver, value: PdfDirectObject | undefined, cache: InheritedCache | undefined): value is PdfDirectObject => {
  if (cache === undefined || value?.kind !== 'reference') {
    return present(resolver, value);
  }
  const key = referenceKey(value);
  const known = cache.failed.get(key);
  if (known !== undefined) {
    throw known.error;
  }
  try {
    return present(resolver, value);
  } catch (error: unknown) {
    cache.failed.set(key, { error });
    throw error;
  }
};

// The nearest ancestor value of a page. Every node read is remembered with what it inherits, an error included, so that no page reads it again.
const fromAncestors = (
  resolver: ObjectResolver,
  entry: PageEntry,
  key: Uint8Array,
  { name, cache }: { name: string; cache: InheritedCache | undefined },
): Inheritance => {
  const visited: Array<TreeNode> = [];
  let inheritance: Inheritance = { found: undefined };
  for (let node = entry.parent; node !== undefined; node = node.parent) {
    const known = cache?.ancestors.get(node)?.get(name);
    if (known !== undefined) {
      inheritance = known;
      break;
    }
    visited.push(node);
    try {
      const value = nodeEntries(resolver, node.reference).get(key);
      if (presentOnce(resolver, value, cache)) {
        inheritance = { found: { value, from: node.reference } };
        break;
      }
    } catch (error: unknown) {
      inheritance = { error };
      break;
    }
  }
  if (cache !== undefined) {
    for (const node of visited) {
      remember(cache.ancestors, node, name, inheritance);
    }
  }
  return inheritance;
};

// 7.7.3.4: "If such an attribute is omitted from a page object, its value shall be inherited from an ancestor node in the page tree."
export const inherited = (
  resolver: ObjectResolver,
  entry: PageEntry,
  { key, cache }: { key: Uint8Array; cache?: InheritedCache | undefined },
): Found | undefined => {
  const name = cache === undefined ? '' : latin1(key);
  const known = cache?.pages.get(entry)?.get(name);
  if (known !== undefined) {
    return settle(known);
  }
  let inheritance: Inheritance;
  try {
    const own = nodeEntries(resolver, entry.reference).get(key);
    inheritance = presentOnce(resolver, own, cache) ? { found: { value: own } } : fromAncestors(resolver, entry, key, { name, cache });
  } catch (error: unknown) {
    inheritance = { error };
  }
  if (cache !== undefined) {
    remember(cache.pages, entry, name, inheritance);
  }
  return settle(inheritance);
};

/** The box a page sets, or for a MediaBox or CropBox the one it inherits, as written; undefined when it sets none, so that the Table 30 default applies. BleedBox, TrimBox and ArtBox are not inheritable. */
export const statedBox = (resolver: ObjectResolver, entry: PageEntry, name: BoxName): Found | undefined => {
  const key = pdfName(name).bytes;
  if (name === 'MediaBox' || name === 'CropBox') {
    return inherited(resolver, entry, { key });
  }
  const value = nodeEntries(resolver, entry.reference).get(key);
  return present(resolver, value) ? { value } : undefined;
};

const effectiveBox = (resolver: ObjectResolver, found: Found, where: string): EffectiveBox => {
  const corners = readPageRectangle(resolver, found.value, where);
  return found.from === undefined ? { rect: corners, explicit: true } : { rect: corners, explicit: true, inheritedFrom: { ...found.from } };
};

const mediaBoxOf = (resolver: ObjectResolver, entry: PageEntry, cache?: InheritedCache): EffectiveBox => {
  const page = referenceLabel(entry.reference);
  const media = inherited(resolver, entry, { key: MEDIA_BOX, cache });
  // Table 30, MediaBox: "(Required; inheritable)".
  if (media === undefined) {
    throw new ParseError(`page ${page} has no MediaBox, on itself or on an ancestor`, 0);
  }
  return effectiveBox(resolver, media, `the MediaBox of page ${page}`);
};

// Table 30, CropBox: "Default value: the value of MediaBox".
const cropBoxOf = (resolver: ObjectResolver, entry: PageEntry, mediaBox: EffectiveBox, cache?: InheritedCache): EffectiveBox => {
  const crop = inherited(resolver, entry, { key: CROP_BOX, cache });
  return crop === undefined
    ? { rect: [...mediaBox.rect], explicit: false }
    : effectiveBox(resolver, crop, `the CropBox of page ${referenceLabel(entry.reference)}`);
};

// Table 30, BleedBox, TrimBox and ArtBox: "Default value: the value of CropBox". Those three are not inheritable.
const productionBoxOf = (resolver: ObjectResolver, entry: PageEntry, name: 'BleedBox' | 'TrimBox' | 'ArtBox', cropBox: EffectiveBox): EffectiveBox => {
  const own = statedBox(resolver, entry, name);
  return own === undefined
    ? { rect: [...cropBox.rect], explicit: false }
    : effectiveBox(resolver, own, `the ${name} of page ${referenceLabel(entry.reference)}`);
};

/** The page's UserUnit, 1 where it has none. */
export const userUnitOf = (resolver: ObjectResolver, entry: PageEntry): number => {
  const unit = nodeEntries(resolver, entry.reference).get(USER_UNIT);
  // Table 30, UserUnit: "(Optional; PDF 1.6) ... Default value: 1.0".
  return present(resolver, unit) ? numberValue(resolver.deref(unit), `the UserUnit of page ${referenceLabel(entry.reference)}`) : 1;
};

export const effectivePageBox = (resolver: ObjectResolver, entry: PageEntry, name: BoxName, knownMediaBox?: EffectiveBox): EffectiveBox => {
  // A BleedBox, TrimBox or ArtBox of the page's own needs neither the CropBox nor the MediaBox.
  if (name !== 'MediaBox' && name !== 'CropBox') {
    const own = statedBox(resolver, entry, name);
    if (own !== undefined) {
      return effectiveBox(resolver, own, `the ${name} of page ${referenceLabel(entry.reference)}`);
    }
  }
  const mediaBox = knownMediaBox ?? mediaBoxOf(resolver, entry);
  if (name === 'MediaBox') {
    return mediaBox;
  }
  const cropBox = cropBoxOf(resolver, entry, mediaBox);
  return name === 'CropBox' ? cropBox : productionBoxOf(resolver, entry, name, cropBox);
};

/** What placing a page by one box reads: that box, the MediaBox it is clipped to, Rotate and UserUnit. */
export interface PlacementBoxes {
  readonly box: EffectiveBox;
  readonly mediaBox: EffectiveBox;
  readonly rotate: number;
  readonly userUnit: number;
}

const rotateOf = (resolver: ObjectResolver, entry: PageEntry, cache?: InheritedCache): number => {
  const rotate = inherited(resolver, entry, { key: ROTATE, cache });
  // Table 30, Rotate: "(Optional; inheritable) ... Default value: 0".
  return rotate === undefined ? 0 : numberValue(resolver.deref(rotate.value), `the Rotate of page ${referenceLabel(entry.reference)}`);
};

/** Reads only what placing the page by `name` needs: the box and the boxes it defaults to (ISO 32000-1:2008, 7.7.3.3, Table 30), the MediaBox, Rotate and UserUnit, so a malformed box it does not use is never read. */
export const effectivePlacementBoxes = (resolver: ObjectResolver, entry: PageEntry, name: BoxName): PlacementBoxes => {
  const mediaBox = mediaBoxOf(resolver, entry);
  return {
    box: effectivePageBox(resolver, entry, name, mediaBox),
    mediaBox,
    rotate: rotateOf(resolver, entry),
    userUnit: userUnitOf(resolver, entry),
  };
};

// A box that shares nothing with the one read from the source: its rectangle and the reference to the node it is inherited from are new.
export const ownBox = (box: EffectiveBox): EffectiveBox => {
  const rect: EffectiveBox['rect'] = [box.rect[0], box.rect[1], box.rect[2], box.rect[3]];
  const from = box.inheritedFrom;
  return from === undefined
    ? { rect, explicit: box.explicit }
    : { rect, explicit: box.explicit, inheritedFrom: { kind: 'reference', objectNumber: from.objectNumber, generation: from.generation } };
};

/** The boxes, Rotate and UserUnit a placement by `box` reads, with nothing shared with the source's page tree. */
export const readPlacementBoxes =
  (box: BoxName) =>
  (resolver: ObjectResolver, entry: PageEntry): PlacementBoxes => {
    const read = effectivePlacementBoxes(resolver, entry, box);
    return { box: ownBox(read.box), mediaBox: ownBox(read.mediaBox), rotate: read.rotate, userUnit: read.userUnit };
  };

export const effectiveBoxes = (resolver: ObjectResolver, entry: PageEntry, cache?: InheritedCache): EffectiveBoxes => {
  const mediaBox = mediaBoxOf(resolver, entry, cache);
  const cropBox = cropBoxOf(resolver, entry, mediaBox, cache);
  const production = (name: 'BleedBox' | 'TrimBox' | 'ArtBox'): EffectiveBox => productionBoxOf(resolver, entry, name, cropBox);
  return {
    MediaBox: mediaBox,
    CropBox: cropBox,
    BleedBox: production('BleedBox'),
    TrimBox: production('TrimBox'),
    ArtBox: production('ArtBox'),
    rotate: rotateOf(resolver, entry, cache),
    userUnit: userUnitOf(resolver, entry),
  };
};

export const effectiveResources = (resolver: ObjectResolver, entry: PageEntry, cache?: InheritedCache): PdfDictionaryEntries | undefined => {
  const found = inherited(resolver, entry, { key: RESOURCES, cache });
  if (found === undefined) {
    return undefined;
  }
  const value = resolver.deref(found.value);
  if (value?.kind !== 'dictionary') {
    throw new ParseError(`the Resources of page ${referenceLabel(entry.reference)} is not a dictionary`, 0);
  }
  return value.entries;
};

// ISO 32000-1:2008, 7.7.3.3, Table 30 defines the page boundaries; writer policy requires non-zero area and containment within MediaBox, as for created pages.
export const checkPageBox = (name: BoxName, corners: ReadonlyArray<number>, mediaBox: EffectiveBox['rect']): void => {
  const [left = 0, bottom = 0, right = 0, top = 0] = corners;
  if (left >= right || bottom >= top) {
    throw new ValidationError(`the ${name} has zero area after rounding; pdfwright requires page boxes with non-zero area`);
  }
  if (name === 'MediaBox') {
    return;
  }
  const [mediaLeft, mediaBottom, mediaRight, mediaTop] = mediaBox;
  if (left < mediaLeft || bottom < mediaBottom || right > mediaRight || top > mediaTop) {
    throw new ValidationError(`the ${name} extends beyond the MediaBox; pdfwright requires every page box to lie within it`);
  }
};

const setBox = (objects: PageObjects, entry: PageEntry, [name, corners]: readonly [BoxName, PdfRect | undefined]): void => {
  const dictionary = pageDictionary(objects, entry.reference);
  const key = pdfName(name).bytes;
  if (corners === undefined) {
    // Table 30, MediaBox: "(Required; inheritable)"; removing the page's own value is refused when no ancestor supplies one, read as inheritance reads it.
    if (name === 'MediaBox') {
      let supplied = false;
      for (let node = entry.parent; node !== undefined; node = node.parent) {
        if (present(objects, nodeEntries(objects, node.reference).get(key))) {
          supplied = true;
          break;
        }
      }
      if (!supplied) {
        throw new ValidationError(`page ${referenceLabel(entry.reference)} inherits no MediaBox, so its own cannot be removed`);
      }
    }
    dictionary.delete(key);
  } else {
    const normalized = rect(...corners);
    // ISO 32000-1:2008, 7.9.5: "A rectangle shall be written as an array of four numbers".
    dictionary.set(key, pdfArray(normalized.map(length => pdfReal(length))));
  }
  objects.set(entry.reference, { kind: 'dictionary', entries: dictionary });
};

const copied = (value: PdfObject | undefined): PublicPdfObject | undefined => (value === undefined ? undefined : copyObject(value, currentMeter()));

export const createLoadedPage = (context: ContentContext, entry: PageEntry, index: number): Omit<LoadedPage, 'contentStreams'> => {
  const resolver = context.objects;
  return {
    index,
    reference: { ...entry.reference },
    boxes: () => effectiveBoxes(resolver, entry),
    box: name => effectivePageBox(resolver, entry, name),
    userUnit: () => userUnitOf(resolver, entry),
    geometry: (box = 'CropBox') => pageGeometry(effectivePlacementBoxes(resolver, entry, box), box),
    resourcesEntry: () => {
      const found = inherited(resolver, entry, { key: RESOURCES });
      if (found === undefined) {
        return { value: undefined };
      }
      const { value, from } = found;
      return from === undefined ? { value } : { value, inheritedFrom: { kind: 'reference', objectNumber: from.objectNumber, generation: from.generation } };
    },
    resources: () => {
      const resources = effectiveResources(resolver, entry);
      return parsedDictionaryEntries(resources === undefined ? [] : [...resources.entries()].map(([key, value]) => [key, cloneDirect(value)] as const));
    },
    setBox: (name, corners) => {
      setBox(resolver, entry, [name, corners]);
    },
    appendContent: (content, options) => {
      appendPageContent(context, entry, { content, isolate: options?.isolate ?? true });
    },
    addResource: (category, value, options) =>
      addPageResource(context, entry, options?.prefix === undefined ? { category, value } : { category, value, prefix: options.prefix }),
    lastModified: () => copied(resolver.deref(nodeEntries(resolver, entry.reference).get(LAST_MODIFIED))),
    setLastModified: date => {
      const dictionary = pageDictionary(resolver, entry.reference);
      // Table 30, LastModified: "(Required if PieceInfo is present; optional otherwise; PDF 1.3)".
      if (date === undefined && dictionary.has(PIECE_INFO)) {
        throw new ValidationError(`page ${referenceLabel(entry.reference)} has PieceInfo, which requires LastModified`);
      }
      if (date === undefined) {
        dictionary.delete(LAST_MODIFIED);
      } else {
        dictionary.set(LAST_MODIFIED, pdfDateObject(date));
      }
      resolver.set(entry.reference, { kind: 'dictionary', entries: dictionary });
    },
    pieceInfo: () => copied(resolver.deref(nodeEntries(resolver, entry.reference).get(PIECE_INFO))),
  };
};
