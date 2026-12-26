import type { OptionalContentSelection, SelectedGroups } from '../content/optionalContent.ts';
import type { FormObjects, FormRecord, PdfForm, PlacedGroupRecord, PlacementReport } from '../document/formRecord.ts';
import type { LoadedDocument } from '../document/loadDocument.ts';
import type { BoxName, ObjectResolver, PlacementBoxes } from '../document/loadedPage.ts';
import type { PdfDocument } from '../document/pdfDocument.ts';
import type { PdfOptionalContentGroup } from '../document/writeOptionalContent.ts';
import type { PdfDirectObject, PdfObject, PdfReference } from '../object/pdfObject.ts';
import type { StreamBytes } from '../object/streamBytes.ts';
import type { SourceData } from '../save/emitter.ts';
import type { CopyPageOptions, PageCopy } from './copyPage.ts';
import type { PlacedOptionalContent } from './mergeOptionalContent.ts';
import type { CopiedObject } from './placementHost.ts';
import type { SelectedPlacement } from './selectedLayers.ts';

import { selectedGroups } from '../content/optionalContent.ts';
import { internalsOf } from '../document/documentInternals.ts';
import { formRecordsOf } from '../document/formRecord.ts';
import { createInheritedCache, inherited, readPlacementBoxes } from '../document/loadedPage.ts';
import { pageGeometry } from '../document/pageGeometry.ts';
import { versionNumber } from '../document/readStructure.ts';
import { copiedBytes } from '../error/allocation.ts';
import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { ParseError } from '../error/parseError.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { shownValue } from '../error/shownValue.ts';
import { unreadable } from '../error/unreadable.ts';
import { UnsupportedFeatureError } from '../error/unsupportedFeatureError.ts';
import { ValidationError } from '../error/validationError.ts';
import { structureBytesBudget, VALUE_WEIGHT } from '../error/workBudget.ts';
import { decodeStreamBytes } from '../filter/decodeStream.ts';
import { deflateStreamBytes } from '../flate/deflateStreamBytes.ts';
import { decodeTextString } from '../metadata/documentInfo.ts';
import { copyDictionaryWith, copyDirectWith } from '../object/cloneObject.ts';
import { dictionaryOf, latin1, nameEquals, nameOf, numberOf, referenceKey } from '../object/objectValues.ts';
import { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import { pdfArray, pdfDictionary, pdfName, pdfReal, pdfReference } from '../object/pdfObject.ts';
import { isSourceStreamBytes, streamBytesFromSpans, streamDescriptorBytes, streamSpans } from '../object/streamBytes.ts';
import { DEFAULT_COPY_LIMITS, ValueWalk } from '../object/valueWalk.ts';
import { chargeItems } from '../operation/itemWork.ts';
import { currentMeter, withinBudget } from '../operation/operation.ts';

import { preparePageCopy } from './copyPage.ts';
import { layerFilterBudget } from './filterLayers.ts';
import { listedGroups, prepareOptionalContent, registerOptionalContent } from './mergeOptionalContent.ts';
import { chargedNameText, oncePerObject } from './oncePerObject.ts';
import { placementHostFor, placementHostOf } from './placementHost.ts';
import { placeSelection } from './selectedLayers.ts';

const key = (name: string): Uint8Array => pdfName(name).bytes;
const groupPolicies: ReadonlySet<string> = new Set(['isolated', 'as-page', 'none']);
const boxNames = new Set<BoxName>(['MediaBox', 'CropBox', 'BleedBox', 'TrimBox', 'ArtBox']);
const TYPE = key('Type');
const SUBTYPE = key('Subtype');
const GROUP = key('Group');
const RESOURCES = key('Resources');
const S = key('S');
const CS = key('CS');
const I = key('I');
const K = key('K');
const FILTER = key('Filter');
const DECODE_PARMS = key('DecodeParms');
const XOBJECT = pdfName('XObject');
const FLATE_DECODE = pdfName('FlateDecode');
const OC = key('OC');
const TRUE = { kind: 'boolean', value: true } as const;

/** Selects the page boundary and transparency policy, the report fields to fill, and bounds the objects copied into a target and the source reads outside them. */
export interface PlacePageOptions extends CopyPageOptions {
  /** The box to place, intersected with MediaBox. Default 'CropBox'. Only this box, the MediaBox and, when the page does not set this box itself, the CropBox are read (ISO 32000-1:2008, 7.7.3.3, Table 30), so a malformed box outside those is ignored. */
  readonly box?: BoxName;
  /**
   * 'isolated' (default) isolates transparency from the target backdrop and preserves the source group's blending space and knockout setting.
   * 'as-page' copies the source Group unchanged, so a non-isolated form blends with the target backdrop.
   * 'none' writes no Group and does not copy the source Group, so the form is not a transparency group and its objects composite one by one where it is drawn (ISO 32000-1:2008, 8.10.3, 11.6.6), and `placement.group` is undefined. Under an alpha below 1, a soft mask or a blend mode other than Normal, overlapping objects then show through each other, and the source group's isolation, knockout and blending colour space are lost.
   * With 'isolated' or 'as-page', a source page with an explicit blending colour space requires a target page with the same blending space to match its appearance.
   */
  readonly group?: 'isolated' | 'as-page' | 'none';
  /**
   * 'merge' (default) carries the source default layer states of the groups the page reaches, and lists them flat in the target's layer order.
   * 'merge-all' carries every group the source configuration lists, reached or not, with the same states, locks, usage applications and radio groups, and the source default configuration's Order tree, with its labels and nesting, once for each group the target does not list yet. Reuse is per loaded source, so a caller that loads the source again for each placement gets every listed group and its tree once per load. A document placing itself keeps its own groups, copies none and reports the groups the page reaches, as with 'merge'.
   * 'refuse' rejects pages with optional content.
   * An `OptionalContentSelection` draws exactly what the page draws with the groups `on` holds on and every other group off, as `renderPage` draws it with that selection, as artwork with no optional content: the form names no group, `placement.optionalContent.groups` is empty and `kept` lists the selected groups the page's content names. The selection is read once, before anything is copied; an item that is not a reference with a positive safe-integer object number and a generation from 0 to 65535, or more than 1,000,000 items, throws InvalidArgumentError. The strings 'default', 'print' and 'ignore' that the inspectors accept are refused here; to bake the default states, select the groups `listOptionalContent` reports with `defaultState` 'on'.
   */
  readonly optionalContent?: 'merge' | 'merge-all' | 'refuse' | OptionalContentSelection;
  /**
   * With an `OptionalContentSelection`: 'keep' (default) draws content outside any optional content, including content under a group OCProperties does not list; 'drop' leaves it out, still drawing what a selected group shows inside a form drawn there.
   * Given with any other `optionalContent`, InvalidArgumentError.
   */
  readonly unlayered?: 'keep' | 'drop';
  /** With an `OptionalContentSelection`, the most content operations the filter reads, a form's at every draw, as `renderPage`'s `maxOperations` bounds what it interprets; past it ResourceLimitError `max-operations`. Checked on every call. Default 10,000,000. */
  readonly maxOperations?: number;
  /** With an `OptionalContentSelection`, the most decoded content bytes the filter reads, a form's at every draw, as `renderPage`'s `maxContentBytes`; past it ResourceLimitError `max-content-bytes`. Checked on every call. Default 268,435,456. */
  readonly maxContentBytes?: number;
  /**
   * The report fields to fill that read source objects only the report needs, each true by default.
   * A field set to false is absent from `placement`, and the call reads nothing for it. A key that names no field throws InvalidArgumentError.
   */
  readonly report?: {
    /** Reads the catalog's OutputIntents array and each intent it lists. */
    readonly outputIntents?: boolean;
    /** Reads the page's Annots array and each annotation it lists. */
    readonly printableAnnotations?: boolean;
    /** Reads the OCProperties Configs array, when the page uses optional content that is merged. */
    readonly alternateConfigurations?: boolean;
    /** Reads the Resources entry each page of the source has or inherits, to tell a shared Resources dictionary from the page's own. */
    readonly resources?: boolean;
  };
  /**
   * The most bytes, counted as maxProcessedBytes counts them, that one call processes reading source objects it does not copy; past it ResourceLimitError with reason `max-structure-bytes` is thrown.
   * Default the source's maxProcessedBytes, so that by default it refuses nothing that limit allows.
   */
  readonly maxStructureBytes?: number;
}

type ReportFields = Required<NonNullable<PlacePageOptions['report']>>;

// An object with `key` set to `value`, or with no keys when the value is undefined, so that a report field the caller left out is absent rather than undefined.
const present = <K extends string, V>(key: K, value: V | undefined): Partial<Record<K, V>> => {
  const result: Partial<Record<K, V>> = {};
  if (value !== undefined) {
    result[key] = value;
  }
  return result;
};

const reportSettings: ReadonlySet<unknown> = new Set([true, false, undefined]);
const reportFieldNames: ReadonlySet<string> = new Set<keyof ReportFields>(['outputIntents', 'printableAnnotations', 'alternateConfigurations', 'resources']);

const reportFields = (report: PlacePageOptions['report']): ReportFields => {
  // A caller without type checking can pass any value, and only undefined or an ordinary object, made by a literal or with a null prototype, selects fields, so an array, a Map or a class instance is refused rather than read for fields it may not hold.
  const given: unknown = report;
  const prototype: unknown = typeof given === 'object' && given !== null ? Object.getPrototypeOf(given) : undefined;
  if (given !== undefined && prototype !== Object.prototype && prototype !== null) {
    throw new InvalidArgumentError('placePage: report must be a plain object');
  }
  // A key that names no field, such as a misspelt one, would otherwise leave on the field it meant.
  for (const name of typeof given === 'object' && given !== null ? Object.keys(given) : []) {
    if (!reportFieldNames.has(name)) {
      throw new InvalidArgumentError(`placePage: report.${name} is not a report field`);
    }
  }
  const field = (name: keyof ReportFields): boolean => {
    const value = report?.[name];
    if (!reportSettings.has(value)) {
      throw new InvalidArgumentError(`placePage: report.${name} must be a boolean`);
    }
    return value ?? true;
  };
  return {
    outputIntents: field('outputIntents'),
    printableAnnotations: field('printableAnnotations'),
    alternateConfigurations: field('alternateConfigurations'),
    resources: field('resources'),
  };
};

type OptionalContentPolicy = 'merge' | 'merge-all' | 'refuse';

const isPolicy = (value: string): value is OptionalContentPolicy => value === 'merge' || value === 'merge-all' || value === 'refuse';

// A caller without type checking can pass anything; a selection is checked and copied before anything is copied, as the inspectors check theirs.
const optionalContentOf = (value: unknown): OptionalContentPolicy | SelectedGroups => {
  const given = value ?? 'merge';
  if (typeof given === 'string' && isPolicy(given)) {
    return given;
  }
  if (typeof given !== 'object') {
    throw new InvalidArgumentError(
      `placePage: optionalContent ${shownValue(given)} is not merge, merge-all, refuse or an object with an array of references on`,
    );
  }
  return selectedGroups(given, (path, shown, expected) => new InvalidArgumentError(`placePage: ${path} ${shownValue(shown)} is not ${expected}`));
};

const unlayeredOf = (value: unknown, optionalContent: OptionalContentPolicy | SelectedGroups): 'keep' | 'drop' => {
  if (value !== undefined && typeof optionalContent === 'string') {
    throw new InvalidArgumentError('placePage: unlayered is valid only with an optionalContent selection');
  }
  if (value !== undefined && value !== 'keep' && value !== 'drop') {
    throw new InvalidArgumentError(`placePage: unlayered ${shownValue(value)} is not keep or drop`);
  }
  return value ?? 'keep';
};

// What a placement under a selection carries: nothing.
const noOptionalContent = (alternateConfigurations: boolean): PlacedOptionalContent => ({
  used: false,
  hidden: 0,
  groups: [],
  applications: [],
  radios: [],
  originals: new Map(),
  reported: [],
  alternateConfigurations: alternateConfigurations ? 0 : undefined,
  order: undefined,
});

const maxStructureBytes = (value: number | undefined, source: LoadedDocument): number => {
  // An invalid source is refused when the copy starts; the fallback only keeps this check total.
  const limit = value ?? internalsOf(source)?.maxProcessedBytes ?? 1;
  if (!Number.isSafeInteger(limit) || limit <= 0) {
    throw new InvalidArgumentError(`placePage: maxStructureBytes ${shownValue(limit)} is not a positive safe integer`);
  }
  return limit;
};

// What `deref` and `featuresOf` read copies through: a page copy's own lookup, or one that writes some objects in place of their copies.
interface Copies {
  readonly at: PageCopy['at'];
}

const deref = (page: Copies, value: PdfDirectObject | undefined): PdfDirectObject | undefined => {
  if (value?.kind !== 'reference') {
    return value;
  }
  const object = page.at(value.objectNumber);
  return object?.kind === 'value' ? object.value : undefined;
};

const enabled = (value: PdfDirectObject | undefined): boolean => value?.kind === 'boolean' && value.value;

const blendsAs = (mode: PdfDirectObject | undefined): boolean => mode?.kind === 'name' && !nameEquals(mode, 'Normal') && !nameEquals(mode, 'Compatible');

// Whether a BM entry names a mode that blends; `known` keeps the answer for each array, which any number of graphics states can name.
const blends = (page: Copies, value: PdfDirectObject | undefined, known: Map<ReadonlyArray<PdfDirectObject>, boolean>): boolean => {
  const mode = deref(page, value);
  if (mode?.kind !== 'array') {
    return blendsAs(mode);
  }
  let answer = known.get(mode.items);
  if (answer === undefined) {
    chargeItems(mode.items.length);
    answer = mode.items.some(item => blendsAs(deref(page, item)));
    known.set(mode.items, answer);
  }
  return answer;
};

interface Features {
  readonly transparency: boolean;
  readonly membership: boolean;
  readonly expression: boolean;
  readonly layers: ReadonlySet<number | undefined>;
  readonly overprint: boolean;
  readonly colorants: ReadonlyArray<Uint8Array<ArrayBuffer>>;
}

// The copied values a placement scans for features: the page's Resources and Group, and its content streams.
const pageRoots = (page: PageCopy): Array<PdfDirectObject | undefined> => [
  page.copy.resources,
  page.copy.group,
  ...page.copy.contents.map((id): PdfDirectObject => ({ kind: 'reference', objectNumber: id, generation: 0 })),
];

// Scan copied dictionaries without decoding painting streams, so a single content stream can keep its encoding.
const featuresOf = (page: Copies, roots: ReadonlyArray<PdfDirectObject | undefined>): Features => {
  const pending: Array<PdfDirectObject | undefined> = [...roots];
  const visited = new Set<number>();
  const colorants = new Map<string, Uint8Array>();
  // The names arrays and name objects read for colorants, and the answers for the BM arrays, each read once however many spaces or graphics states name it.
  const namesRead = new Set<PdfDirectObject | ReadonlyArray<PdfDirectObject>>();
  const blendArrays = new Map<ReadonlyArray<PdfDirectObject>, boolean>();
  let transparency = false;
  let overprint = false;
  let membership = false;
  let expression = false;
  const layers = new Set<number | undefined>();
  const scan = (entries: PdfDictionaryEntries, isStream: boolean, id?: number): void => {
    const entry = (name: Uint8Array): PdfDirectObject | undefined => deref(page, entries.get(name));
    const type = entry(TYPE);
    const isMembership = nameEquals(type, 'OCMD');
    membership ||= isMembership;
    expression ||= isMembership && entries.has(key('VE'));
    if (nameEquals(type, 'OCG')) {
      layers.add(id);
    }
    // ISO 32000-1:2008, Tables 58, 89, 95 and 147: graphics states, images and nested forms can introduce transparency.
    if (isStream) {
      const subtype = entry(SUBTYPE);
      transparency ||=
        nameEquals(subtype, 'Image') &&
        ((entry(key('SMask'))?.kind ?? 'null') !== 'null' ||
          // SMask is a stream reference; deref only resolves direct objects.
          entries.get(key('SMask'))?.kind === 'reference' ||
          (numberOf(entry(key('SMaskInData'))) ?? 0) > 0);
      const group = entry(GROUP);
      transparency ||= nameEquals(subtype, 'Form') && group?.kind === 'dictionary' && nameEquals(deref(page, group.entries.get(S)), 'Transparency');
    } else {
      const mask = entry(key('SMask'));
      transparency ||=
        blends(page, entries.get(key('BM')), blendArrays) ||
        (numberOf(entry(key('CA'))) ?? 1) < 1 ||
        (numberOf(entry(key('ca'))) ?? 1) < 1 ||
        (mask !== undefined && mask.kind !== 'null' && !nameEquals(mask, 'None'));
      overprint ||= enabled(entry(key('OP'))) || enabled(entry(key('op')));
    }
    // Both indirect and direct resource dictionaries can carry these values.
    for (const [, value] of entries.entries()) {
      pending.push(value);
    }
  };
  const addColorant = (value: PdfDirectObject | undefined): void => {
    const name = deref(page, value);
    if (name?.kind === 'name' && !namesRead.has(name)) {
      namesRead.add(name);
      colorants.set(latin1(name.bytes), name.bytes);
    }
  };
  while (pending.length > 0) {
    const value = pending.pop();
    if (value === undefined) {
      continue;
    }
    currentMeter().charge(VALUE_WEIGHT);
    if (value.kind === 'reference') {
      if (visited.has(value.objectNumber)) {
        continue;
      }
      visited.add(value.objectNumber);
      const object = page.at(value.objectNumber);
      if (object?.kind === 'stream') {
        scan(object.dictionary, true);
      } else if (object?.kind === 'value' && object.value.kind === 'dictionary') {
        scan(object.value.entries, false, value.objectNumber);
      } else if (object?.kind === 'value') {
        pending.push(object.value);
      }
    } else if (value.kind === 'dictionary') {
      scan(value.entries, false);
    } else if (value.kind === 'array') {
      // ISO 32000-1:2008, 8.6.6.4 and 8.6.6.5: the second entry names the Separation or DeviceN colorants.
      const family = deref(page, value.items[0]);
      if (nameEquals(family, 'Separation')) {
        addColorant(value.items[1]);
      } else if (nameEquals(family, 'DeviceN')) {
        const names = deref(page, value.items[1]);
        if (names?.kind === 'array' && !namesRead.has(names.items)) {
          namesRead.add(names.items);
          chargeItems(names.items.length);
          for (const name of names.items) {
            addColorant(name);
          }
        }
      }
      for (const item of value.items) {
        pending.push(item);
      }
    }
  }
  const sorted = [...colorants].toSorted(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  return { transparency, membership, expression, layers, overprint, colorants: sorted.map(([, bytes]) => copiedBytes(bytes, 'the bytes of a colorant name')) };
};

interface FormGroup {
  readonly value: PdfDirectObject | undefined;
  readonly report: PlacementReport['group'];
}

const formGroup = (page: PageCopy, policy: NonNullable<PlacePageOptions['group']>, transparency: boolean): FormGroup => {
  if (policy === 'none') {
    return { value: undefined, report: undefined };
  }
  const source = deref(page, page.copy.group);
  if (source?.kind !== 'dictionary' && source !== undefined && source.kind !== 'null') {
    throw new ParseError('the page Group is not a dictionary', 0);
  }
  const original = source?.kind === 'dictionary' ? source.entries : undefined;
  if (original === undefined && (policy === 'as-page' || !transparency)) {
    return { value: undefined, report: undefined };
  }
  // ISO 32000-1:2008, 11.4.7: a page group composites onto the medium as if isolated.
  const isolated = policy === 'isolated' || enabled(deref(page, original?.get(I)));
  const knockout = enabled(deref(page, original?.get(K)));
  const space = deref(page, original?.get(CS));
  const colorSpace = nameOf(space?.kind === 'array' ? deref(page, space.items[0]) : space);
  const report = { isolated, knockout, colorSpace, added: original === undefined };
  if (policy === 'as-page') {
    return { value: page.copy.group, report };
  }
  const entries = new PdfDictionaryEntries(original?.entries() ?? [[S, pdfName('Transparency')]]);
  entries.set(I, TRUE);
  return { value: pdfDictionary(entries), report };
};

interface FormContents {
  readonly chunks: ReadonlyArray<Uint8Array>;
  readonly entries: ReadonlyArray<readonly [Uint8Array, PdfDirectObject]>;
}

const streamFromViews = (dictionary: PdfDictionaryEntries, chunks: ReadonlyArray<Uint8Array>): Extract<PdfObject, { kind: 'stream' }> => {
  currentMeter().charge(streamDescriptorBytes(chunks.length));
  const data = streamBytesFromSpans(
    chunks,
    chunks.reduce((length, chunk) => length + chunk.byteLength, 0),
  );
  return { kind: 'stream', dictionary, data };
};

// A copied stream as the target writes it: unless the writer reads it now, data in a paged source stays a range of the source, read when the target reads or saves it, and is charged the descriptor of the spans it stands for, as the views of a segment array are.
const copiedStream = (dictionary: PdfDictionaryEntries, data: StreamBytes, sourceData: SourceData): Extract<PdfObject, { kind: 'stream' }> => {
  if (sourceData === 'read' || !isSourceStreamBytes(data)) {
    return streamFromViews(dictionary, streamSpans(data));
  }
  currentMeter().charge(streamDescriptorBytes(data.spanCount));
  return { kind: 'stream', dictionary, data };
};

const formContents = (page: PageCopy): FormContents => {
  if (page.hasNonStreamContents()) {
    throw new ParseError('a member of the page Contents is not a stream', 0);
  }
  const [single] = page.copy.contents;
  if (single === undefined) {
    return { chunks: [], entries: [] };
  }
  if (page.copy.contents.length === 1) {
    const stream = page.at(single);
    if (stream?.kind !== 'stream') {
      throw new ParseError('page Contents does not resolve to a stream', 0);
    }
    const entries: Array<readonly [Uint8Array, PdfDirectObject]> = [];
    for (const name of [FILTER, DECODE_PARMS]) {
      const value = stream.dictionary.get(name);
      if (value !== undefined) {
        entries.push([name, value]);
      }
    }
    return { chunks: streamSpans(stream.data), entries };
  }
  const { spans, length } = decodedContents(page);
  currentMeter().charge(length);
  const encoded = deflateStreamBytes(streamBytesFromSpans(spans, length));
  return { chunks: [encoded], entries: [[FILTER, pdfName('FlateDecode')]] };
};

/** The page's content streams decoded and joined, a line feed between each two, as the spans of the joined bytes and their length. */
const decodedContents = (page: PageCopy): { readonly spans: ReadonlyArray<Uint8Array>; readonly length: number } => {
  const spans: Array<Uint8Array> = [];
  const { maxDecodedBytes } = page.source;
  let total = 0;
  for (const [index, id] of page.copy.contents.entries()) {
    const stream = page.at(id);
    if (stream?.kind !== 'stream') {
      throw new ParseError(`content stream ${String(index)} does not resolve to a stream`, 0);
    }
    let decoded: StreamBytes;
    try {
      decoded = decodeStreamBytes(stream, {
        maxDecodedBytes,
        meter: currentMeter(),
        deref: value => deref(page, value),
        warn: () => {
          // Recovered decoder warnings leave the content usable.
        },
      });
    } catch (error: unknown) {
      if (!unreadable(error)) {
        throw error;
      }
      throw new ParseError(`content stream ${String(index)} cannot be read: ${error.message}`, 0);
    }
    total += decoded.byteLength;
    if (total > maxDecodedBytes) {
      throw new ResourceLimitError('max-decoded-bytes', `the content of a page decodes to more than maxDecodedBytes (${String(maxDecodedBytes)} bytes)`);
    }
    if (index > 0) {
      spans.push(Uint8Array.of(0x0a));
    }
    for (const span of streamSpans(decoded)) {
      if (span.length > 0) {
        spans.push(span);
      }
    }
  }
  // ISO 32000-1:2008, Table 30: the streams are concatenated at lexical token boundaries, retaining state across streams.
  return { spans, length: Math.max(0, total + page.copy.contents.length - 1) };
};

interface ResourceSharing {
  readonly revision: number;
  readonly shared: ReadonlySet<string>;
}

const resourceSharing = new WeakMap<PageCopy['source']['pages'], ResourceSharing>();

// ISO 32000-1:2008, 7.7.3.4 and 7.8.3: a page can share its effective Resources with pages that name or inherit the same dictionary.
const sharedResources = ({ objects, pages }: PageCopy['source']): ReadonlySet<string> => {
  const revision = objects.objectRevision;
  const known = resourceSharing.get(pages);
  if (known?.revision === revision) {
    return known.shared;
  }
  const cache = createInheritedCache();
  const seen = new Set<string>();
  const shared = new Set<string>();
  const meter = currentMeter();
  const resolver: ObjectResolver = {
    resolve: (number, generation) => {
      meter.charge(VALUE_WEIGHT);
      return objects.resolve(number, generation);
    },
    deref: value => (value?.kind === 'reference' ? resolver.resolve(value.objectNumber, value.generation) : value),
  };
  for (const entry of pages) {
    meter.charge(VALUE_WEIGHT);
    try {
      const value = inherited(resolver, entry, { key: RESOURCES, cache })?.value;
      if (value?.kind === 'reference') {
        const id = referenceKey(value);
        if (seen.has(id)) {
          shared.add(id);
        }
        seen.add(id);
      }
    } catch (error: unknown) {
      if (!unreadable(error)) {
        throw error;
      }
    }
  }
  resourceSharing.set(pages, { revision, shared });
  return shared;
};

const resourceOrigin = (page: PageCopy): PlacementReport['resources'] => {
  if (page.inheritedResources) {
    return 'inherited';
  }
  const reference = page.resourceReference;
  return reference?.kind === 'reference' && sharedResources(page.source).has(referenceKey(reference)) ? 'shared' : 'own';
};

type OutputIntents = NonNullable<PlacementReport['outputIntents']>;

const outputIntents = (page: PageCopy, catalog: PdfDictionaryEntries | undefined): OutputIntents => {
  // ISO 32000-1:2008, Table 365: S identifies the conformance standard and OutputConditionIdentifier is a text string.
  const { objects, structure } = page.source;
  const array = objects.deref(catalog?.get(key('OutputIntents')));
  if (array?.kind !== 'array') {
    return [];
  }
  const version = Math.max(versionNumber(structure.headerVersion), versionNumber(nameOf(objects.deref(catalog?.get(key('Version')))) ?? ''));
  // An array can list one intent many times, and many intents can share the objects that hold their text.
  const deref = (value: PdfDirectObject | undefined): PdfObject | undefined => objects.deref(value);
  const subtypeOf = oncePerObject(deref, chargedNameText);
  const identifierOf = oncePerObject(deref, object => {
    if (object?.kind !== 'string') {
      return undefined;
    }
    currentMeter().charge(object.bytes.length);
    return decodeTextString(object.bytes, version).text;
  });
  const intentOf = oncePerObject(deref, (object): OutputIntents => {
    const intent = dictionaryOf(object);
    const subtype = subtypeOf(intent?.get(S));
    const outputConditionIdentifier = identifierOf(intent?.get(key('OutputConditionIdentifier')));
    return subtype === undefined || outputConditionIdentifier === undefined ? [] : [{ subtype, outputConditionIdentifier }];
  });
  return array.items.flatMap(item => {
    currentMeter().charge(VALUE_WEIGHT);
    return intentOf(item);
  });
};

const printableAnnotations = (page: PageCopy): number => {
  // ISO 32000-1:2008, Table 165: bit 3 of F enables printing and bit 2 hides the annotation everywhere.
  const { objects } = page.source;
  const annotations = objects.deref(page.page.get(key('Annots')));
  let count = 0;
  if (annotations?.kind === 'array') {
    for (const item of annotations.items) {
      currentMeter().charge(VALUE_WEIGHT);
      const flags = numberOf(objects.deref(dictionaryOf(objects.deref(item))?.get(key('F')))) ?? 0;
      if ((flags & 6) === 4) {
        count++;
      }
    }
  }
  return count;
};

interface Copier {
  readonly reference: (id: number) => PdfReference;
  readonly dictionary: (entries: PdfDictionaryEntries) => PdfDictionaryEntries;
  /** Writes the copies referenced since the last call, and the copies they reference. */
  readonly flush: () => void;
}

/** Remaps copy ids to the target's object numbers, reserving a number for each copy the first time it is referenced, so that only the objects referenced are written. */
const copier = (at: PageCopy['at'], layers: PlacedOptionalContent, objects: FormObjects): Copier => {
  const pending: Array<{ readonly number: number; readonly copy: CopiedObject }> = [];
  const reference = (id: number): PdfReference => {
    const original = layers.originals.get(id);
    if (original !== undefined) {
      return original;
    }
    const copy = at(id);
    if (copy === undefined) {
      throw new ValidationError('a placed form is missing a copied object');
    }
    let number = objects.copies.get(copy);
    if (number === undefined) {
      number = objects.reserve();
      objects.copies.set(copy, number);
      pending.push({ number, copy });
    }
    return pdfReference(number, 0);
  };
  const leaf = (value: PdfDirectObject): PdfDirectObject => (value.kind === 'reference' ? reference(value.objectNumber) : value);
  const map = (value: PdfDirectObject): PdfDirectObject => copyDirectWith(value, new ValueWalk('a placed value', DEFAULT_COPY_LIMITS), leaf);
  const dictionary = (entries: PdfDictionaryEntries): PdfDictionaryEntries =>
    copyDictionaryWith(entries, new ValueWalk('a placed dictionary', DEFAULT_COPY_LIMITS), leaf);
  const flush = (): void => {
    for (const { number, copy } of pending) {
      objects.write(number, copy.kind === 'value' ? map(copy.value) : copiedStream(dictionary(copy.dictionary), copy.data, objects.sourceData));
    }
    pending.length = 0;
  };
  return { reference, dictionary, flush };
};

// Writes the copies of the groups the placement carries and what they reference, then registers its optional content.
const registerGroups = (copies: Copier, layers: PlacedOptionalContent, objects: FormObjects): void => {
  for (const group of layers.groups) {
    copies.reference(group.id);
  }
  copies.flush();
  registerOptionalContent(layers, objects, copies.reference);
};

/** Writes the form and the objects it references. */
const materialize = (
  at: PageCopy['at'],
  entries: PdfDictionaryEntries,
  chunks: ReadonlyArray<Uint8Array>,
  layers: PlacedOptionalContent,
  objects: FormObjects,
): number => {
  const copies = copier(at, layers, objects);
  const root = objects.reserve();
  objects.write(root, streamFromViews(copies.dictionary(entries), chunks));
  registerGroups(copies, layers, objects);
  return root;
};

// The record retains the copied objects and stream chunks; its builder needs no source document.
const formRecord = (
  at: PageCopy['at'],
  entries: PdfDictionaryEntries,
  chunks: ReadonlyArray<Uint8Array>,
  layers: PlacedOptionalContent,
  expression: boolean,
  createdGroups: ReadonlyArray<PdfReference>,
): FormRecord => ({
  createdGroups,
  // ISO 32000-1:2008, Tables 98, 99 and 101 distinguish optional content from visibility expressions and locks.
  optionalContentVersion: expression || layers.groups.some(group => group.locked) ? 16 : layers.used ? 15 : 0,
  build: objects => materialize(at, entries, chunks, layers, objects),
});

// A target group as the handle a placement reports stands for it: the source's own group for a document placing itself, else the group's copy, written and registered with the rest of the placement's optional content.
const placedGroupRecord = (at: PageCopy['at'], layers: PlacedOptionalContent, form: FormRecord, id: number): PlacedGroupRecord => {
  const original = layers.originals.get(id);
  const copy = at(id);
  return {
    kind: 'placed',
    optionalContentVersion: form.optionalContentVersion,
    register: objects => {
      registerGroups(copier(at, layers, objects), layers, objects);
    },
    reference: copies => {
      if (original !== undefined) {
        return original;
      }
      const number = copy === undefined ? undefined : copies.get(copy);
      return number === undefined ? undefined : pdfReference(number, 0);
    },
  };
};

/**
 * Places a zero-based page of a loaded PDF as a Form XObject for use with `content.form` in the target.
 * The caller may place into a created or loaded document, including the source itself. The form's size includes source rotation and UserUnit.
 * Match the target page's blending colour space to the source page group's explicit blending space for the same appearance. 'isolated' separates the form from the target backdrop; 'as-page' keeps the original group's policy; 'none' writes no group.
 * With streamData: 'view', changing the source input bytes after placement can change what the target saves. From a document loaded from a RandomAccessSource, that data is read from the source when the target reads it, as `CopyPageOptions.streamData` describes, and with 'copy' during the call.
 * Reachable optional content groups in the source configuration are registered with their default states on the first draw into a loaded target, or on save for a created target, of the form or of content under the `target` handle the report gives for one of them. Use optionalContent: 'merge-all' to register every listed group and the source layer order as well, 'refuse' to reject pages that use layers, or an `OptionalContentSelection` to draw only the chosen groups as artwork with no optional content, the page and the forms it draws rewritten to keep what the selection draws (ISO 32000-1:2008, 8.11.3.1): hidden text stays as invisible text that text extraction finds, and the copy caps count the page's whole copy, since the filter runs after the copy.
 * Throws UnsupportedFeatureError for refused optional content, incompatible layer configurations, external-file streams or streams generated on save; ResourceLimitError past a copy cap, maxStructureBytes, a decoding limit or, under a selection, maxOperations, maxContentBytes or a nesting limit, `max-nesting` among them when the rewritten Resources, which hold each Type 3 font written directly in them with a copy of its own Resources, would nest deeper than the source's maxNesting, or for a source loaded from a RandomAccessSource, a read past its maxSourceReadBytes or longer than its maxReadBytes; ValidationError for a box with no area; and ParseError for unreadable page data, including a malformed box the placement reads: the chosen box, the MediaBox, the CropBox the chosen box defaults to, Rotate or UserUnit. A malformed box it does not read is ignored.
 * Throws InvalidArgumentError for an invalid document handle, page index or option. Drawing the returned form in a different target throws ValidationError with reason 'foreign-form'.
 */
export const placePage = (target: PdfDocument | LoadedDocument, source: LoadedDocument, pageIndex: number, options: PlacePageOptions = {}): PdfForm => {
  const records = formRecordsOf(target);
  if (records === undefined) {
    throw new InvalidArgumentError('placePage: the target was not made by createDocument or loadDocument');
  }
  const box = options.box ?? 'CropBox';
  const policy = options.group ?? 'isolated';
  const optionalContent = optionalContentOf(options.optionalContent);
  const unlayered = unlayeredOf(options.unlayered, optionalContent);
  const budget = layerFilterBudget('placePage', options);
  if (!boxNames.has(box)) {
    throw new InvalidArgumentError('placePage: box must name a page boundary');
  }
  if (!groupPolicies.has(policy)) {
    throw new InvalidArgumentError(`placePage: unsupported group policy ${shownValue(policy)}`);
  }
  const fields = reportFields(options.report);
  const uncopied = structureBytesBudget(maxStructureBytes(options.maxStructureBytes, source));
  const outside = <R>(read: () => R): R => withinBudget(uncopied, read);
  // ISO 32000-1:2008, 8.11.3.1: the page filtered to what it draws under the selection, written over its copy.
  const selected = (page: PageCopy<PlacementBoxes>, selection: SelectedGroups): SelectedPlacement => {
    // Page dictionaries are outside the form closure, and page-level OC has no form-independent meaning (8.11.3).
    if (page.page.has(OC)) {
      throw new UnsupportedFeatureError('the source page uses optional content that cannot be placed', 'optional-content');
    }
    const resources = deref(page, page.copy.resources);
    if (resources !== undefined && resources.kind !== 'null' && resources.kind !== 'dictionary') {
      throw new ParseError('the effective page Resources is not a dictionary', 0);
    }
    if (page.hasNonStreamContents()) {
      throw new ParseError('a member of the page Contents is not a stream', 0);
    }
    const { spans, length } = decodedContents(page);
    return placeSelection({ page, content: streamBytesFromSpans(spans, length), selection, unlayered, budget, outside });
  };
  const prepare = (page: PageCopy<PlacementBoxes>) => {
    const { bbox, rotate, userUnit, width, height, matrix } = pageGeometry(page.boxes, box);
    const { catalog } = page;
    const placed = typeof optionalContent === 'string' ? undefined : selected(page, optionalContent);
    const copies: Copies = placed ?? page;
    const features = placed === undefined ? featuresOf(page, pageRoots(page)) : featuresOf(placed, [pdfDictionary(placed.resources), page.copy.group]);
    const { colorants, overprint, transparency } = features;
    const layers =
      typeof optionalContent === 'string'
        ? outside(() => prepareOptionalContent(target, page, catalog, optionalContent, features, { alternateConfigurations: fields.alternateConfigurations }))
        : noOptionalContent(fields.alternateConfigurations);
    const group = formGroup(page, policy, transparency);
    const contents: FormContents = placed === undefined ? formContents(page) : { chunks: [placed.content], entries: [[FILTER, FLATE_DECODE]] };
    const resources = deref(page, page.copy.resources);
    if (resources !== undefined && resources.kind !== 'null' && resources.kind !== 'dictionary') {
      throw new ParseError('the effective page Resources is not a dictionary', 0);
    }
    // One handle for each target group: the one an earlier placement made for the group, or a new one that the target keeps once this call succeeds.
    // A document placing itself reaches its own groups, and one created in it has a handle already.
    const known = placementHostOf(target)?.optionalGroups;
    const createdGroups: Array<PdfReference> = [];
    const handles = new Map<number, PdfOptionalContentGroup>();
    const groups = layers.reported.map(({ id, source, name, state, added }) => {
      const created = layers.originals.has(id) ? records.createdGroups.get(source.objectNumber) : undefined;
      const reference = created === undefined ? undefined : records.optionalContentGroups.get(created);
      if (reference !== undefined) {
        createdGroups.push(reference);
      }
      const handle: PdfOptionalContentGroup = created ?? known?.get(id) ?? Object.freeze({ kind: 'PdfOptionalContentGroup' });
      handles.set(id, handle);
      return { source, name, state, added, target: handle };
    });
    const reported = outside(() => ({
      resources: fields.resources ? resourceOrigin(page) : undefined,
      outputIntents: fields.outputIntents ? outputIntents(page, catalog) : undefined,
      printableAnnotations: fields.printableAnnotations ? printableAnnotations(page) : undefined,
    }));
    // ISO 32000-1:2008, 8.10.2, Table 95: BBox, Matrix and Resources describe the page in the form's coordinate system.
    const entries = new PdfDictionaryEntries([
      [TYPE, XOBJECT],
      [SUBTYPE, pdfName('Form')],
      [key('BBox'), pdfArray(bbox.map(pdfReal))],
      [key('Matrix'), pdfArray(matrix.map(pdfReal))],
      [
        RESOURCES,
        placed !== undefined
          ? pdfDictionary(placed.resources)
          : resources?.kind === 'dictionary' && page.copy.resources !== undefined
            ? page.copy.resources
            : pdfDictionary(),
      ],
      ...contents.entries,
    ]);
    if (group.value !== undefined) {
      entries.set(GROUP, group.value);
    }
    const report: PlacementReport = {
      box,
      bbox,
      rotate,
      userUnit,
      group: group.report,
      ...present('resources', reported.resources),
      copied: page.copy.copied,
      structureBytes: uncopied.used,
      colorants,
      overprint,
      ...present('outputIntents', reported.outputIntents),
      optionalContent: {
        groups,
        hidden: layers.hidden,
        kept: placed?.kept ?? [],
        ...present('alternateConfigurations', layers.alternateConfigurations),
      },
      leftBehind: {
        ...page.copy.leftBehind,
        ...present('printableAnnotations', reported.printableAnnotations),
        // A key test on the catalog the copy has already read; it reads no object.
        sourceHasStructureTree: catalog?.has(key('StructTreeRoot')) ?? false,
      },
    };
    const handle: PdfForm = Object.freeze({ kind: 'PdfForm', width, height, placement: report });
    return { handle, record: formRecord(copies.at, entries, contents.chunks, layers, features.expression, createdGroups), layers, handles, at: copies.at };
  };
  const { handle, record, layers, handles, at } = preparePageCopy(
    target,
    source,
    pageIndex,
    options,
    readPlacementBoxes(box),
    prepare,
    uncopied,
    policy === 'none' ? 'omit' : 'copy',
    // A document placing itself keeps its own groups, so it copies none.
    optionalContent === 'merge-all' && target !== source ? listedGroups : undefined,
  );
  const known = placementHostFor(target).optionalGroups;
  for (const [id, group] of handles) {
    if (!known.has(id) && !records.optionalContentGroups.has(group)) {
      known.set(id, group);
      records.placedOptionalContentGroups.set(group, placedGroupRecord(at, layers, record, id));
    }
  }
  records.forms.set(handle, record);
  return handle;
};
