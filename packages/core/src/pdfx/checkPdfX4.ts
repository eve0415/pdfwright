import type { DocumentInternals } from '../document/documentInternals.ts';
import type { LoadedDocument } from '../document/loadDocument.ts';
import type { BoxName, EffectiveBox, Found, ObjectResolver } from '../document/loadedPage.ts';
import type { PageEntry } from '../document/pageTree.ts';
import type { DocumentMetadata } from '../metadata/readMetadata.ts';
import type { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import type { PdfDirectObject, PdfObject, PdfReference } from '../object/pdfObject.ts';
import type { StreamBytes } from '../object/streamBytes.ts';
import type { PdfX4RuleId, RuleAuthority } from './pdfX4Rules.ts';

import { readContentByteSpans } from '../content/contentOperations.ts';
import { pageContent } from '../content/pageContent.ts';
import { internalsOf, withDocumentOperation } from '../document/documentInternals.ts';
import { documentVersion } from '../document/documentVersion.ts';
import { readPageRectangle, statedBox } from '../document/loadedPage.ts';
import { isUnreadableObject } from '../document/unreadableObject.ts';
import { PdfwrightError } from '../error/pdfwrightError.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { decodedBytes, decodedData } from '../filter/readStream.ts';
import { parseIccProfile } from '../icc/iccProfile.ts';
import { decodeTextString } from '../metadata/documentInfo.ts';
import { PDFX_ID_NAMESPACE, PDF_NAMESPACE, XMP_MM_NAMESPACE } from '../metadata/mapping.ts';
import { readMetadata } from '../metadata/readMetadata.ts';
import { dictionaryOf, nameEquals, nameOf, referenceKey } from '../object/objectValues.ts';
import { pdfName } from '../object/pdfObject.ts';
import { mustPropagate } from '../operation/operation.ts';
import { reachableObjects } from '../resourceGraph/reachableObjects.ts';

import { pdfX4Rules } from './pdfX4Rules.ts';
import { registeredPrintingConditions } from './printingConditions.ts';

export { pdfX4Rules } from './pdfX4Rules.ts';
export type { PdfX4Rule, PdfX4RuleId, RuleAuthority } from './pdfX4Rules.ts';

/** One PDF/X-4 structural check with its rule, authority, source, status, and location; unchecked requirements remain `not-checked` under ISO 15930-7:2010, clause 6. */
export interface PdfX4Finding {
  readonly rule: PdfX4RuleId;
  readonly authority: RuleAuthority;
  readonly source: string;
  readonly status: 'violation' | 'passed' | 'not-checked';
  readonly location?: string | undefined;
  readonly detail: string;
}

/** Structural PDF/X-4 findings and a summary of violations found by those checks; it does not assert full conformance under ISO 15930-7:2010, clause 6. */
export interface PdfX4Report {
  readonly findings: ReadonlyArray<PdfX4Finding>;
  readonly summary: 'no-violation-found-by-these-rules' | 'violations-found';
}

type Outcome = Pick<PdfX4Finding, 'status' | 'detail' | 'location'>;
type Check = (context: Context) => Outcome;

interface Context {
  readonly document: LoadedDocument;
  readonly internals: DocumentInternals;
  readonly catalog: PdfDictionaryEntries;
  readonly metadata: DocumentMetadata;
  readonly reachable: ReadonlyMap<number, number>;
  readonly unreadable: number;
  /** The PDF version the document conforms to, which decides how its text strings are decoded. */
  readonly version: number;
  /** The one walk of every reachable object that the rules searching them share; a rule calls it only when every reachable object could be read. */
  readonly walk: () => Walk;
}

const key = (name: string): Uint8Array => pdfName(name).bytes;
const textOf = (value: PdfObject | undefined, version: number): string | undefined =>
  value?.kind === 'string' ? decodeTextString(value.bytes, version).text : undefined;
const passed = (detail: string): Outcome => ({ status: 'passed', detail });
const violation = (detail: string, location?: string): Outcome => ({ status: 'violation', detail, location });
const unchecked = (detail: string): Outcome => ({ status: 'not-checked', detail });
const needsClause = (clause: string): Outcome => unchecked(`ISO 15930-7:2010, ${clause} sets this requirement, and this rule does not check it`);

const xmpText = (metadata: DocumentMetadata, namespace: string, localName: string): string | undefined => {
  const { xmp } = metadata;
  if (xmp === undefined || !('packet' in xmp)) {
    return undefined;
  }
  const matches = xmp.packet.properties.filter(property => property.namespace === namespace && property.localName === localName);
  const value = matches.length === 1 ? matches[0]?.value : undefined;
  return value?.kind === 'text' ? value.text : undefined;
};

const entriesOf = (context: Context, value: PdfDirectObject | undefined): PdfDictionaryEntries | undefined => {
  const resolved = context.internals.objects.deref(value);
  if (resolved?.kind === 'dictionary') {
    return resolved.entries;
  }
  return resolved?.kind === 'stream' ? resolved.dictionary : undefined;
};
// ISO 32000-1:2008, 7.3.10: an indirect reference may stand wherever a direct object may appear.
const resolvedName = (context: Context, value: PdfDirectObject | undefined): string | undefined => nameOf(context.internals.objects.deref(value));
const resolvedText = (context: Context, entries: PdfDictionaryEntries, name: string): string | undefined => {
  const stored = entries.get(key(name));
  return textOf(context.internals.objects.deref(stored), context.version);
};

const unreadObject = (error: Error): Outcome => unchecked(`an object this rule needs could not be read: ${error.message}`);

// What `run` decides, or not-checked when an object it needs cannot be read, such as one a reference names by another generation; a budget running out ends the check.
const unlessUnreadable = (run: () => Outcome): Outcome => {
  try {
    return run();
  } catch (error: unknown) {
    if (!isUnreadableObject(error)) {
      throw error;
    }
    return unreadObject(error);
  }
};

interface PdfxIntent {
  /** The entries of the first GTS_PDFX intent. */
  readonly entries: PdfDictionaryEntries;
  /** Whether OutputIntents holds another GTS_PDFX intent, not only another reference to the first. */
  readonly several: boolean;
}

// The first GTS_PDFX intent. An intent that cannot be read is passed over, and throws only when no other is found.
const outputIntent = (context: Context): PdfxIntent | undefined => {
  const value = context.internals.objects.deref(context.catalog.get(key('OutputIntents')));
  if (value?.kind !== 'array') {
    return undefined;
  }
  let refused: Error | undefined;
  let first: { readonly entries: PdfDictionaryEntries; readonly item: PdfDirectObject } | undefined;
  for (const item of value.items) {
    if (first?.item.kind === 'reference' && item.kind === 'reference' && referenceKey(first.item) === referenceKey(item)) {
      continue;
    }
    try {
      const entries = entriesOf(context, item);
      if (entries === undefined || !nameEquals(context.internals.objects.deref(entries.get(key('S'))), 'GTS_PDFX')) {
        continue;
      }
      if (first !== undefined) {
        return { entries: first.entries, several: true };
      }
      first = { entries, item };
    } catch (error: unknown) {
      if (!isUnreadableObject(error)) {
        throw error;
      }
      refused ??= error;
    }
  }
  if (first !== undefined) {
    return { entries: first.entries, several: false };
  }
  if (refused !== undefined) {
    throw refused;
  }
  return undefined;
};

const checkIntentPresent: Check = context => {
  const intent = outputIntent(context);
  if (intent === undefined) {
    return violation('no GTS_PDFX output intent is present');
  }
  return intent.several
    ? unchecked('ISO 15930-7:2010 sets output-intent requirements, and this rule does not check whether they permit the several GTS_PDFX intents present')
    : passed('GTS_PDFX output intent is present');
};

// A check of the first GTS_PDFX intent, whose pass says nothing of the others.
const ofFirstIntent =
  (check: (context: Context, intent: PdfDictionaryEntries) => Outcome): Check =>
  context => {
    const intent = outputIntent(context);
    if (intent === undefined) {
      return unchecked('ISO 15930-7:2010 sets output-intent requirements, and this rule cannot check them because no GTS_PDFX intent is present');
    }
    const outcome = check(context, intent.entries);
    return intent.several && outcome.status === 'passed' ? unchecked('this rule checks only the first of the several GTS_PDFX intents present') : outcome;
  };

const checkIntentEntries = ofFirstIntent((context, intent) => {
  const identifier = resolvedText(context, intent, 'OutputConditionIdentifier');
  if (identifier === undefined || identifier.length === 0) {
    return violation('OutputConditionIdentifier is missing or not a text string');
  }
  const registered = registeredPrintingConditions.some(condition => condition.identifier === identifier);
  const info = resolvedText(context, intent, 'Info');
  if (!registered && (info === undefined || info.length === 0)) {
    return violation('an unregistered output condition needs Info');
  }
  const registry = resolvedText(context, intent, 'RegistryName');
  if (registered && registry === undefined) {
    return passed('required entries are present; CGATS Application Notes (2006), 3.3 recommends RegistryName for this registered identifier');
  }
  return passed('required output intent entries are present');
});

const checkProfile = ofFirstIntent((context, intent) => {
  let bytes: Uint8Array | string;
  try {
    const value = context.internals.objects.deref(intent.get(key('DestOutputProfile')));
    if (value?.kind !== 'stream') {
      return violation('DestOutputProfile is not an embedded ICC stream');
    }
    bytes = decodedData(context.internals, value);
  } catch (error: unknown) {
    if (!isUnreadableObject(error)) {
      throw error;
    }
    return unchecked('DestOutputProfile could not be read');
  }
  if (typeof bytes === 'string') {
    return violation(`DestOutputProfile could not be decoded: ${bytes}`);
  }
  try {
    const profile = parseIccProfile(bytes);
    const space = profile.header.colorSpace;
    if (space !== 'Gray' && space !== 'RGB' && space !== 'CMYK') {
      const label = typeof space === 'string' ? space : `${String(space.colorants)}-colorant`;
      return violation(`output profile colour space ${label} was not expected`);
    }
    if (profile.pcsToDevice[0] === undefined && profile.pcsToDevice[1] === undefined && profile.pcsToDevice[2] === undefined) {
      return violation('output profile has no BToA transform');
    }
    const identifier = resolvedText(context, intent, 'OutputConditionIdentifier');
    const registered = registeredPrintingConditions.some(condition => condition.identifier === identifier);
    if (!registered && profile.deviceToPcs[1] === undefined) {
      return unchecked(
        'CGATS 3.3 calls for AtoB1 on unregistered conditions in PDF/X-1a; ISO 15930-7:2010, 6.4 sets the PDF/X-4 requirement, and this rule does not check it',
      );
    }
    if (profile.header.profileClass !== 'output') {
      return unchecked('the profile is not output class; ISO 15930-7:2010, 6.4 sets the applicable profile-class requirement, and this rule does not check it');
    }
    return passed('an embedded ICC profile with an output transform was parsed');
  } catch (error: unknown) {
    // The operation's budget running out ends the check rather than leaving one rule unchecked.
    if (mustPropagate(error)) {
      throw error;
    }
    if (error instanceof ResourceLimitError) {
      return unchecked(
        `ISO 15930-7:2010 sets output-profile requirements, and this rule cannot check them because the profile exceeds a parsing limit: ${error.message}`,
      );
    }
    if (error instanceof PdfwrightError) {
      return violation(`output ICC profile is invalid or unsupported: ${error.message}`);
    }
    throw error;
  }
});

const within = (inner: ReadonlyArray<number>, outer: ReadonlyArray<number>): boolean =>
  (inner[0] ?? 0) >= (outer[0] ?? 0) && (inner[1] ?? 0) >= (outer[1] ?? 0) && (inner[2] ?? 0) <= (outer[2] ?? 0) && (inner[3] ?? 0) <= (outer[3] ?? 0);

const boxesPassed = passed('each page has one print-area box inside its media, bleed and crop boxes');

type Rectangle = EffectiveBox['rect'];

/** One box of a page, read by itself: a rectangle only when all of it could be read. */
interface PageBox {
  readonly name: BoxName;
  /** Whether the page has the box, undefined when that cannot be read. */
  readonly stated: boolean | undefined;
  readonly rect?: Rectangle;
  /** Why the box is wrong, whatever the objects it names that cannot be read hold. */
  readonly malformed?: string;
  /** What reading an object the box needs threw. */
  readonly unread?: Error;
}

const readPageBox = (objects: ObjectResolver, page: PageEntry, name: BoxName): PageBox => {
  const where = `page ${String(page.reference.objectNumber)} ${String(page.reference.generation)} R`;
  let found: Found | undefined;
  try {
    found = statedBox(objects, page, name);
  } catch (error: unknown) {
    if (!isUnreadableObject(error)) {
      throw error;
    }
    return { name, stated: undefined, unread: error };
  }
  if (found === undefined) {
    // ISO 32000-1:2008, 7.7.3.3, Table 30, MediaBox: "(Required; inheritable)".
    return name === 'MediaBox' ? { name, stated: false, malformed: `${where} has no MediaBox, on itself or on an ancestor` } : { name, stated: false };
  }
  let unread: Error | undefined;
  // A number that cannot be read stands as 0, so that an item after it that is no number is still found.
  const deref = (value: PdfDirectObject | undefined): PdfObject | undefined => {
    try {
      return objects.deref(value);
    } catch (error: unknown) {
      if (!isUnreadableObject(error)) {
        throw error;
      }
      unread ??= error;
      return { kind: 'integer', value: 0 };
    }
  };
  try {
    const rect = readPageRectangle({ deref }, found.value, `the ${name} of ${where}`);
    return unread === undefined ? { name, stated: true, rect } : { name, stated: true, unread };
  } catch (error: unknown) {
    if (!isUnreadableObject(error)) {
      throw error;
    }
    return { name, stated: true, malformed: error.message };
  }
};

// What the boxes that can be read decide, and not-checked when they decide nothing and another cannot be read.
const pageBoxes = (objects: ObjectResolver, page: PageEntry, location: string): Outcome => {
  const media = readPageBox(objects, page, 'MediaBox');
  const crop = readPageBox(objects, page, 'CropBox');
  const bleed = readPageBox(objects, page, 'BleedBox');
  const trim = readPageBox(objects, page, 'TrimBox');
  const art = readPageBox(objects, page, 'ArtBox');
  const boxes = [media, crop, bleed, trim, art];
  const malformed = boxes.find(box => box.malformed !== undefined)?.malformed;
  if (malformed !== undefined) {
    return violation(`a page box is missing or malformed: ${malformed}`, location);
  }
  if (trim.stated !== undefined && trim.stated === art.stated) {
    return violation('page needs either TrimBox or ArtBox, but not both', location);
  }
  for (const outer of [media, bleed, crop]) {
    for (const { rect } of [trim, art]) {
      if (rect !== undefined && outer.rect !== undefined && !within(rect, outer.rect)) {
        return violation(`print-area box extends beyond ${outer.name}`, location);
      }
    }
  }
  const unread = boxes.find(box => box.unread !== undefined)?.unread;
  return unread === undefined ? boxesPassed : { ...unreadObject(unread), location };
};

// The first page that violates the rule decides it, else the first whose boxes cannot be read.
const checkBoxes: Check = context => {
  let result = boxesPassed;
  for (const [index, page] of context.internals.pages.entries()) {
    const outcome = pageBoxes(context.internals.objects, page, `page ${String(index)}`);
    if (outcome.status === 'violation') {
      return outcome;
    }
    if (outcome.status === 'not-checked' && result.status === 'passed') {
      result = outcome;
    }
  }
  return result;
};

// Reads a name that may be an indirect reference; a reference the loader refuses reads as undefined, and the caller learns it was unresolved.
type NameReader = (value: PdfDirectObject | undefined) => string | undefined;
type Forbidden = (value: PdfObject, name: NameReader) => boolean;
type Stream = Extract<PdfObject, { kind: 'stream' }>;
type Dictionary = Extract<PdfObject, { kind: 'dictionary' }>;

// Whether a rule found a forbidden value among the reachable objects, and how many references the loader refused while it looked.
interface Scan {
  readonly found: boolean;
  readonly unresolved: number;
}

interface Search {
  readonly visit: (value: PdfObject) => void;
  readonly scan: () => Scan;
}

// A reference the loader refuses, such as one naming another generation, leaves its value unknown; a forbidden value found elsewhere, in the same dictionary too, is still reported.
const search = (context: Context, forbidden: Forbidden): Search => {
  let found = false;
  let unresolved = 0;
  const guarded = <T>(read: () => T, otherwise: T): T => {
    try {
      return read();
    } catch (error: unknown) {
      if (!isUnreadableObject(error)) {
        throw error;
      }
      unresolved += 1;
      return otherwise;
    }
  };
  const name: NameReader = value => guarded(() => resolvedName(context, value), undefined);
  return {
    visit: value => {
      if (!found) {
        found = guarded(() => forbidden(value, name), false);
      }
    },
    scan: () => ({ found, unresolved }),
  };
};

const hasName = (context: Context, value: PdfDirectObject | undefined, expected: string, name: NameReader = item => resolvedName(context, item)): boolean => {
  const resolved = context.internals.objects.deref(value);
  if (resolved?.kind === 'array') {
    // Each item is read by itself, so that one the loader refuses does not hide the expected name after it.
    return resolved.items.some(item => name(item) === expected);
  }
  return nameOf(resolved) === expected;
};

const inlineLzw = (context: Context, bytes: StreamBytes | ReadonlyArray<StreamBytes>): boolean => {
  for (const operation of readContentByteSpans(bytes, context.internals.maxNesting)) {
    if (operation.inlineImage === undefined) {
      continue;
    }
    const { parameters } = operation.inlineImage;
    for (let index = 0; index + 1 < parameters.length; index += 2) {
      const parameter = parameters[index];
      const value = parameters[index + 1];
      if (parameter?.kind !== 'name' || value?.kind === 'stray-delimiter') {
        continue;
      }
      const name = nameOf(parameter);
      if (name !== 'F' && name !== 'Filter') {
        continue;
      }
      if (hasName(context, value, 'LZW') || hasName(context, value, 'LZWDecode')) {
        return true;
      }
    }
  }
  return false;
};

const indirect = (value: PdfDirectObject | undefined): boolean => value?.kind === 'reference';

// Visits a value and every value inside it, without following references: a value before those inside it, and of those the last first.
const visitValues = (object: PdfObject | undefined, visit: (value: PdfObject) => void): void => {
  const work = object === undefined ? [] : [object];
  for (let value = work.pop(); value !== undefined; value = work.pop()) {
    visit(value);
    if (value.kind === 'array') {
      for (const item of value.items) {
        work.push(item);
      }
    } else if (value.kind === 'dictionary' || value.kind === 'stream') {
      const entries = value.kind === 'dictionary' ? value.entries : value.dictionary;
      for (const [, child] of entries.entries()) {
        work.push(child);
      }
    }
  }
};

// ISO 32000-1:2008, 7.8.2 and 8.9.7: inline images occur in content streams, which are page contents, form XObjects, tiling patterns, annotation appearance streams and Type 3 glyph descriptions.
// Glyph descriptions are found through the CharProcs of a Type 3 font (9.6.5, Table 112), and appearance streams through an annotation's AP entry (12.5.5, Table 168), whether or not their own dictionary carries a Subtype.
// The walk keeps only the numbers of the objects that are, or hold a dictionary that may name, a content stream, and reads those objects again one at a time when the LZW rule asks, so that the content streams of a large file are never in memory together: forms and tiling patterns in the order of the reachable objects, then glyphs and appearances from the last object to the first.
const contentStreams = (context: Context) => {
  const { objects } = context.internals;
  const subtypeKey = key('Subtype');
  const patternTypeKey = key('PatternType');
  const charProcsKey = key('CharProcs');
  const appearanceKey = key('AP');
  const subtypeOf = (entries: PdfDictionaryEntries): string | undefined => nameOf(objects.deref(entries.get(subtypeKey)));
  const isFormOrPattern = (entries: PdfDictionaryEntries): boolean => {
    const patternType = objects.deref(entries.get(patternTypeKey));
    return subtypeOf(entries) === 'Form' || (patternType?.kind === 'integer' && patternType.value === 1);
  };
  const mayName = (value: PdfObject): value is Dictionary =>
    value.kind === 'dictionary' && (value.entries.has(appearanceKey) || value.entries.has(charProcsKey) || indirect(value.entries.get(subtypeKey)));
  const forms: Array<PdfReference> = [];
  // By object number, since one object can hold several such dictionaries.
  const holders = new Map<number, PdfReference>();
  const streams = function* (): Generator<Stream> {
    // The objects read already in each place that names one, so that an object many dictionaries name is read once there. One dictionary can stand in several places, each of which reaches other streams through it.
    const read = { glyphs: new Set<number>(), appearances: new Set<number>(), appearance: new Set<number>(), entry: new Set<number>() };
    // A stream is a content stream both as an appearance and as an entry, so one read in either place, or as a form, is read in neither again.
    const readStream = (objectNumber: number): void => {
      read.appearance.add(objectNumber);
      read.entry.add(objectNumber);
    };
    const once = (place: keyof typeof read, value: PdfDirectObject | undefined): PdfObject | undefined => {
      if (value?.kind !== 'reference') {
        return value;
      }
      if (read[place].has(value.objectNumber)) {
        return undefined;
      }
      read[place].add(value.objectNumber);
      const object = objects.deref(value);
      if (object?.kind === 'stream' && (place === 'appearance' || place === 'entry')) {
        readStream(value.objectNumber);
      }
      return object;
    };
    const streamsIn = function* (entries: PdfDictionaryEntries | undefined): Generator<Stream> {
      for (const [, entry] of entries?.entries() ?? []) {
        const object = once('entry', entry);
        if (object?.kind === 'stream') {
          yield object;
        }
      }
    };
    for (const form of forms) {
      const object = objects.deref(form);
      if (object?.kind === 'stream' && isFormOrPattern(object.dictionary)) {
        readStream(form.objectNumber);
        yield object;
      }
    }
    for (const holder of [...holders.values()].toReversed()) {
      const dictionaries: Array<PdfDictionaryEntries> = [];
      visitValues(objects.deref(holder), value => {
        if (mayName(value)) {
          dictionaries.push(value.entries);
        }
      });
      for (const entries of dictionaries) {
        if (subtypeOf(entries) === 'Type3') {
          yield* streamsIn(dictionaryOf(once('glyphs', entries.get(charProcsKey))));
        }
        const appearances = dictionaryOf(once('appearances', entries.get(appearanceKey)));
        for (const name of ['N', 'R', 'D']) {
          // Table 168: each appearance is a stream, or a subdictionary of streams keyed by appearance state.
          const appearance = once('appearance', appearances?.get(key(name)));
          if (appearance?.kind === 'stream') {
            yield appearance;
          } else if (appearance?.kind === 'dictionary') {
            yield* streamsIn(appearance.entries);
          }
        }
      }
    }
  };
  return {
    visit: (value: PdfObject, holder: PdfReference): void => {
      if (mayName(value)) {
        holders.set(holder.objectNumber, holder);
      } else if (value.kind === 'stream') {
        const { dictionary } = value;
        if (indirect(dictionary.get(subtypeKey)) || indirect(dictionary.get(patternTypeKey)) || isFormOrPattern(dictionary)) {
          forms.push(holder);
        }
      }
    },
    streams,
  };
};

const embeddedFile: Forbidden = (value, name) => {
  if (value.kind !== 'dictionary' && value.kind !== 'stream') {
    return false;
  }
  const entries = value.kind === 'dictionary' ? value.entries : value.dictionary;
  return (
    entries.has(key('EmbeddedFiles')) ||
    entries.has(key('EF')) ||
    name(entries.get(key('Subtype'))) === 'FileAttachment' ||
    name(entries.get(key('Type'))) === 'EmbeddedFile'
  );
};

// ISO 32000-1:2008, 7.3.8.2, Table 5: F names "the file containing the stream data", which the file at hand then does not hold.
const externalContent: Forbidden = value => value.kind === 'stream' && ['Ref', 'Alternates', 'OPI', 'F'].some(name => value.dictionary.has(key(name)));

interface Walk {
  readonly javascript: () => Scan;
  readonly additionalActions: boolean;
  readonly lzw: Scan;
  readonly embedded: Scan;
  readonly external: Scan;
  // Throws what reading them throws.
  readonly contentStreams: () => Iterable<Stream>;
}

// Every rule that searches the reachable objects does so in this one walk, which resolves each object once and keeps none of them.
// A JavaScript name tree decides the JavaScript rule before it searches, so the walk keeps the references S entries hold and reads those action types only when the rule asks.
const walkReachable = (context: Context): Walk => {
  const actionTypeKey = key('S');
  const actionTypes: Array<PdfReference> = [];
  let javascriptAction = false;
  // ISO 32000-1:2008, 7.3.8.2, Table 5: FFilter names the filters of external stream data, as Filter does those of the stream's own. Each is searched by itself, so that one that cannot be read does not hide the other.
  const lzwIn = (entry: string): Search =>
    search(context, (value, name) => value.kind === 'stream' && hasName(context, value.dictionary.get(key(entry)), 'LZWDecode', name));
  const lzwFilters = [lzwIn('Filter'), lzwIn('FFilter')];
  const embedded = search(context, embeddedFile);
  const external = search(context, externalContent);
  const searches = [...lzwFilters, embedded, external];
  const streams = contentStreams(context);
  let additionalActions = false;
  for (const [objectNumber, generation] of context.reachable) {
    const holder: PdfReference = { kind: 'reference', objectNumber, generation };
    visitValues(context.internals.objects.resolve(objectNumber, generation), value => {
      for (const each of searches) {
        each.visit(value);
      }
      if (value.kind === 'dictionary') {
        const actionType = value.entries.get(actionTypeKey);
        javascriptAction ||= nameEquals(actionType, 'JavaScript');
        if (actionType?.kind === 'reference') {
          actionTypes.push(actionType);
        }
        additionalActions ||= value.entries.has(key('AA'));
      }
      streams.visit(value, holder);
    });
  }
  return {
    javascript: () => {
      if (javascriptAction) {
        return { found: true, unresolved: 0 };
      }
      const javascript = search(context, (value, name) => value.kind === 'reference' && name(value) === 'JavaScript');
      for (const actionType of actionTypes) {
        javascript.visit(actionType);
      }
      return javascript.scan();
    },
    additionalActions,
    lzw: {
      found: lzwFilters.some(filter => filter.scan().found),
      unresolved: lzwFilters.reduce((count, filter) => count + filter.scan().unresolved, 0),
    },
    embedded: embedded.scan(),
    external: external.scan(),
    contentStreams: streams.streams,
  };
};

const globalCheck = (context: Context, scanOf: (walk: Walk) => Scan, what: string): Outcome => {
  if (context.unreadable > 0) {
    return unchecked(
      `PDF/X-4 restricts ${what}, and this rule cannot check every occurrence because ${String(context.unreadable)} reachable objects could not be read`,
    );
  }
  const { found, unresolved } = scanOf(context.walk());
  if (found) {
    return violation(`${what} was found`);
  }
  if (unresolved > 0) {
    return unchecked(`PDF/X-4 restricts ${what}, and this rule cannot check every occurrence because ${String(unresolved)} references could not be resolved`);
  }
  return passed(`no ${what} was found in reachable objects`);
};

const lzw: Check = context => {
  const streams = globalCheck(context, walk => walk.lzw, 'LZWDecode filter');
  if (streams.status !== 'passed') {
    return streams;
  }
  try {
    for (const page of context.internals.pages) {
      const content = pageContent(context.internals, page);
      if (content.problems.length > 0) {
        return unchecked('PDF/X-4 prohibits LZW, and this rule cannot check inline images because page content could not be read');
      }
      if (inlineLzw(context, content.streams)) {
        return violation('LZW filter was found in an inline image');
      }
    }
    for (const object of context.walk().contentStreams()) {
      const bytes = decodedBytes(context.internals, object);
      if (typeof bytes === 'string') {
        return unchecked(
          'PDF/X-4 prohibits LZW, and this rule cannot check inline images because form, pattern, glyph or appearance content could not be read',
        );
      }
      if (inlineLzw(context, bytes)) {
        return violation('LZW filter was found in an inline image');
      }
    }
  } catch (error: unknown) {
    if (error instanceof PdfwrightError && !mustPropagate(error)) {
      return unchecked(`PDF/X-4 prohibits LZW, and this rule cannot check inline images because content could not be parsed: ${error.message}`);
    }
    throw error;
  }
  return passed('no LZW filter was found in reachable stream or inline-image dictionaries');
};

const javascript: Check = context => {
  const names = unlessUnreadable(() =>
    entriesOf(context, context.catalog.get(key('Names')))?.has(key('JavaScript')) === true
      ? violation('the JavaScript name tree is present')
      : passed('no JavaScript name tree is present'),
  );
  if (names.status === 'violation') {
    return names;
  }
  // An action found elsewhere is reported whether or not Names can be read.
  const script = globalCheck(context, walk => walk.javascript(), 'JavaScript action');
  if (script.status !== 'passed') {
    return script;
  }
  if (names.status !== 'passed') {
    return names;
  }
  return context.walk().additionalActions
    ? unchecked('ISO 15930-7:2010, 6.18 sets restrictions on non-JavaScript additional actions, and this rule does not check them')
    : script;
};

const forms: Check = context => {
  const form = entriesOf(context, context.catalog.get(key('AcroForm')));
  if (form === undefined) {
    return passed('no AcroForm is present');
  }
  if (form.has(key('XFA'))) {
    return violation('an XFA form is present');
  }
  const fields = context.internals.objects.deref(form.get(key('Fields')));
  if (fields?.kind !== 'array') {
    return unchecked('PDF/X-4 restricts form fields, and this rule cannot check them because AcroForm Fields is not a readable array');
  }
  return fields.items.length === 0 ? passed('AcroForm has no fields') : violation('AcroForm has fields');
};

const trapped: Check = context => {
  const info = context.metadata.info?.values.get('Trapped');
  const infoName = info?.kind === 'name' ? info.name : undefined;
  if (infoName !== 'True' && infoName !== 'False') {
    return violation('Info Trapped must be the name True or False');
  }
  return passed('Info Trapped is True or False');
};

const trappedXmp: Check = context => {
  const info = context.metadata.info?.values.get('Trapped');
  const infoName = info?.kind === 'name' ? info.name : undefined;
  const xmp = xmpText(context.metadata, PDF_NAMESPACE, 'Trapped');
  return infoName === xmp && (xmp === 'True' || xmp === 'False')
    ? passed('Info and XMP Trapped agree on True or False')
    : violation('XMP pdf:Trapped is absent or disagrees with Info Trapped');
};

const xmpVersion: Check = context =>
  xmpText(context.metadata, PDFX_ID_NAMESPACE, 'GTS_PDFXVersion') === 'PDF/X-4'
    ? passed('XMP identifies PDF/X-4')
    : violation('XMP lacks a single pdfxid:GTS_PDFXVersion value of PDF/X-4');

const xmpMm: Check = context => {
  const missing: Array<string> = [];
  for (const name of ['DocumentID', 'VersionID', 'RenditionClass']) {
    if (xmpText(context.metadata, XMP_MM_NAMESPACE, name) === undefined) {
      missing.push(`xmpMM:${name}`);
    }
  }
  const presence = missing.length === 0 ? 'xmpMM:DocumentID, xmpMM:VersionID and xmpMM:RenditionClass are present' : `${missing.join(', ')} absent`;
  return unchecked(`${presence}; ISO 15930-7:2010, 6.10 sets the identification requirements, and this rule does not check them`);
};

const checks: Readonly<Record<PdfX4RuleId, Check>> = {
  'X4-VERSION': context =>
    unchecked(`ISO 15930-7:2010, 6.1 sets the version requirement, and this rule does not check it; the header is ${context.document.structure.headerVersion}`),
  'X4-PDF17-KEYS': () => unchecked('ISO 15930-7:2010, 6.1 and 6.25 set the requirements for PDF 1.7-only keys, and this rule does not check them'),
  'X4-ENCRYPT': context => (context.document.structure.trailer.has(key('Encrypt')) ? violation('Encrypt is present') : passed('no Encrypt entry')),
  'X4-OI-PRESENT': checkIntentPresent,
  'X4-OI-ENTRIES': checkIntentEntries,
  'X4-OI-PROFILE': checkProfile,
  'X4-OI-PROFILE-VERSION': () => needsClause('6.4 (permitted ICC profile versions)'),
  'X4-XMP-VERSION': xmpVersion,
  'X4-XMP-MM': xmpMm,
  'X4-TRAPPED': trapped,
  'X4-TRAPPED-XMP': trappedXmp,
  'X4-BOXES': checkBoxes,
  'X4-JS': javascript,
  'X4-FORMS': forms,
  'X4-ANNOTS': () => needsClause('6.17 (print area and PrinterMark annotation placement)'),
  'X4-TRANSFER': () => needsClause('6.13 (whether TR2 /Default is permitted)'),
  'X4-LZW': lzw,
  'X4-EMBEDDED': context => globalCheck(context, walk => walk.embedded, 'embedded file or FileAttachment annotation'),
  'X4-EXTERNAL': context => globalCheck(context, walk => walk.external, 'reference XObject, alternate image, OPI entry or external stream data'),
  'X4-FONTS': () => needsClause('6.5 (font embedding exemptions, including invisible text)'),
  'X4-SPOT-ALTERNATE': () => needsClause('6.4 (what counts as the same spot alternate)'),
  'X4-PS': () => needsClause('6.14 (PostScript XObjects)'),
  'X4-BXEX': () => needsClause('6.19 (BX/EX operators)'),
  'X4-INTENTS': () => needsClause('6.23 (rendering intents)'),
  'X4-LIMITS': () => needsClause('6.25 (architectural limits)'),
  'X4-TRANSPARENCY': () => unchecked('ISO 15930-7:2010, 6.20 sets transparency requirements, and this rule does not check them'),
  'X4-OC': () => needsClause('6.24 (optional-content configurations)'),
};

/** Runs each rule of `pdfX4Rules` and reports it as `violation`, `passed` or `not-checked` with its source and authority; `summary` is `violations-found` when any rule reports a violation, else `no-violation-found-by-these-rules`, which is not a claim of PDF/X-4 conformance. */
export const checkPdfX4 = (document: LoadedDocument): PdfX4Report =>
  withDocumentOperation(document, () => {
    const internals = internalsOf(document);
    if (internals === undefined) {
      throw new TypeError('checkPdfX4 needs a document from loadDocument');
    }
    const reachable = reachableObjects(internals);
    let walk: Walk | undefined;
    const context: Context = {
      document,
      internals,
      catalog: document.catalog(),
      // The rules read Info and the catalog's packet only.
      metadata: readMetadata(document, { scope: 'catalog' }),
      reachable: reachable.objects,
      unreadable: reachable.unreadable.length,
      version: documentVersion(internals),
      walk: () => (walk ??= walkReachable(context)),
    };
    const findings: Array<PdfX4Finding> = pdfX4Rules.map(rule => {
      const outcome = unlessUnreadable(() => checks[rule.id](context));
      return { rule: rule.id, source: rule.source, authority: rule.authority, status: outcome.status, detail: outcome.detail, location: outcome.location };
    });
    return { findings, summary: findings.some(finding => finding.status === 'violation') ? 'violations-found' : 'no-violation-found-by-these-rules' };
  });
