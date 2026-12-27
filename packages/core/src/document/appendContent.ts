import type { PdfDirectObject, PdfReference } from '../object/pdfObject.ts';
import type { SpaceComponents } from '../parse/inlineImageData.ts';
import type { BlendingSpace, ContentBuilder } from './contentBuilder.ts';
import type { Isolation } from './contentScope.ts';
import type { DocumentHandles } from './documentHandles.ts';
import type { EditedObjects, ObjectChange } from './editedObjects.ts';
import type { FontNumbers, FontObjects, FontRecord } from './fontRecord.ts';
import type { FormCatalogEdit, FormObjects, OptionalContentVersion } from './formRecord.ts';
import type { SoftMaskRecord, SoftMasks } from './image.ts';
import type { ResourceAddition, ResourceContext } from './pageResources.ts';
import type { PageEntry } from './pageTree.ts';
import type { RegisteredResource, ResourceNumbers, ResourcePrefix, ResourceRecord } from './resourceRecord.ts';
import type { ResourceCategory } from './resourceSharing.ts';

import { isRegular } from '../bytes/characterClass.ts';
import { inlineSpaceComponents } from '../content/defaultColorSpace.ts';
import { checkOperands } from '../content/operands.ts';
import { SpaceReadings } from '../content/spaceReadings.ts';
import { allocate } from '../error/allocation.ts';
import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { ParseError } from '../error/parseError.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { unreadable } from '../error/unreadable.ts';
import { ValidationError } from '../error/validationError.ts';
import { deflateZlib } from '../flate/deflate.ts';
import { formatLength } from '../length/length.ts';
import { formatNumber } from '../number/formatNumber.ts';
import { dictionaryOf, latin1, latin1Bytes, nameOf, numberOf, referenceKey, referenceLabel } from '../object/objectValues.ts';
import { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import { pdfArray, pdfDictionary, pdfName, pdfReference } from '../object/pdfObject.ts';
import { readContentByteSpans } from '../parse/contentOperations.ts';

import { createContentBuilder, isolateContent } from './contentBuilder.ts';
import { ContentScope } from './contentScope.ts';
import { numberFonts } from './fontRecord.ts';
import { groupObject } from './group.ts';
import { imageObject, softMaskObject } from './image.ts';
import { addPageResources, pageResources, takenNames } from './pageResources.ts';
import { pageDictionary } from './pageTree.ts';
import {
  colorSpaceValue,
  createContentHooks,
  createResourceRecord,
  graphicsStateDictionary,
  pageInitialState,
  refuseUndone,
  resourceDictionary,
} from './resourceRecord.ts';

export interface ContentFeatures {
  transparency: boolean;
  optionalContentVersion: OptionalContentVersion;
}

export interface ContentContext extends ResourceContext {
  readonly objects: ResourceContext['objects'] & Pick<EditedObjects, 'size' | 'setOwned' | 'changes' | 'objectRevision' | 'generationOf'>;
  readonly handles: DocumentHandles;
  /** Objects already written for the document's images and groups. */
  readonly placed: ResourceNumbers;
  readonly fractionDigits: number;
  /** Set when appended content uses a PDF 1.4 transparency feature, so that saving can raise the version. */
  readonly features: ContentFeatures;
  /** For each page appended to, by its object number, the leading streams of its Contents that together leave the overprint parameters the page starts with. */
  readonly knownStreams: Map<number, KnownStreams>;
  /** What stands for each edit that `knownStreams` and `softMasks` name, so that a replaced edit is told apart without being kept: `knownStreams` holds no data of one. */
  readonly editKeys: WeakMap<ObjectChange, symbol>;
  /** The soft masks appends wrote, each by its object number and the key of the edit that wrote it, so that a mask edited or undone since is written again. The table keeps each mask's encoded data for comparison as long as the document lives, whether or not its object still stands, as `placed` keeps the images that use it. */
  readonly softMasks: SoftMasks<{ readonly number: number; readonly edit: symbol | undefined }>;
  /** The operators that isolate the content the given items of a page's Contents array name from content after it, read with the spaces of the page's resources. */
  readonly isolation: (items: ReadonlyArray<PdfDirectObject>, components: SpaceComponents) => Isolation;
  readonly updateCatalog: (update: FormCatalogEdit) => void;
  /** The unit count, object numbers and subset tag each written font's objects were last built with. */
  readonly fontBuilds: Map<FontRecord, { readonly units: number; readonly numbers: FontNumbers; readonly tag: string | undefined }>;
}

/** An item of a Contents array that leaves the overprint parameters as it finds them, as it was when that was known: the object it names, and the key `editKeys` gives the edit that object had, which an edit since replaces. */
export interface KnownStream {
  readonly item: PdfDirectObject;
  readonly edit: symbol | undefined;
  /** Whether it leaves the rest of the graphics state too, and nothing open, where every stream before it does. */
  readonly settled: boolean;
}

/** Known streams, and the readings of them that found it out, of those whose inline images name spaces in the page's resources, which an edit since can make read otherwise. */
export interface KnownStreams {
  readonly streams: ReadonlyArray<KnownStream>;
  readonly readings: ReadonlyArray<Pick<SpaceReadings<unknown>, 'kept'>>;
}

export interface AppendRequest {
  readonly content: Uint8Array | ((content: ContentBuilder) => void);
  /** Ends every scope the existing content leaves open, inside q and Q unless an earlier append did, so the new content starts in the default graphics state; default true. */
  readonly isolate: boolean;
}

const CONTENTS = pdfName('Contents').bytes;
const GROUP = pdfName('Group').bytes;
const CS = pdfName('CS').bytes;
const N = pdfName('N').bytes;
const CATEGORY: Readonly<Record<ResourcePrefix, ResourceCategory>> = {
  GS: 'ExtGState',
  CS: 'ColorSpace',
  Sh: 'Shading',
  Im: 'XObject',
  Fm: 'XObject',
  F: 'Font',
  MC: 'Properties',
};
// The category that names each kind of resource an append can find already named.
const EXISTING = {
  separation: 'ColorSpace',
  ICCBased: 'ColorSpace',
  shading: 'Shading',
  image: 'XObject',
  group: 'XObject',
  form: 'XObject',
  font: 'Font',
  graphicsState: 'ExtGState',
  initialState: 'ExtGState',
} as const satisfies Record<RegisteredResource['kind'], ResourceCategory>;
// The prefix of a name given in each category to a resource whose own name the page came to give another.
const PREFIX = {
  ExtGState: 'GS',
  ColorSpace: 'CS',
  Shading: 'Sh',
  XObject: 'Im',
  Font: 'F',
  Properties: 'MC',
} as const satisfies Record<Exclude<ResourceCategory, 'Pattern'>, ResourcePrefix>;
// ISO 32000-1:2008, 7.8.3, Table 33: the category in which each operator the content builder writes looks a name up.
const NAMING: ReadonlyMap<string, ResourceCategory> = new Map([
  ['gs', 'ExtGState'],
  ['cs', 'ColorSpace'],
  ['CS', 'ColorSpace'],
  ['sh', 'Shading'],
  ['Do', 'XObject'],
  ['Tf', 'Font'],
  ['BDC', 'Properties'],
]);
const PAINT = new Set(['f', 'F', 'f*', 'S', 's', 'B', 'B*', 'b', 'b*', 'Do', 'sh', 'BI', 'Tj', 'TJ', "'", '"']);

// Raw content has no builder state, so what it leaves open would take in, or be ended by, whatever is appended after it: a path is not part of the graphics state (ISO 32000-1:2008, 8.4.1), so not even a later Q drops it. A resource graphics state or an overprint state it inherits, where `overprintInherited` says it can, can make a white paint invisible, so those paths need the builder instead.
const checkRawContent = (data: Uint8Array, overprintInherited: () => boolean, components: SpaceComponents): void => {
  const scope = new ContentScope();
  let inherited: boolean | undefined;
  try {
    for (const operation of readContentByteSpans(data, 256, undefined, components)) {
      const { operator, operands } = operation;
      if (checkOperands(operator, operands).kind !== 'known' || operator === 'gs' || operator === 'Do' || operator === 'sh') {
        throw new ValidationError(`raw content operator ${operator} cannot be checked for invisible overprint`, 'raw-content-unchecked');
      }
      if (!scope.follow(operation)) {
        throw new ValidationError(`raw content operator ${operator} has nothing of the content's own to act on`, 'raw-content-unchecked');
      }
      if (PAINT.has(operator) && (inherited ??= overprintInherited())) {
        throw new ValidationError(`raw content paint ${operator} can inherit overprint settings`, 'raw-content-unchecked');
      }
    }
    const { leftOpen } = scope;
    if (leftOpen !== undefined) {
      throw new ValidationError(`raw content leaves ${leftOpen} open`, 'raw-content-unchecked');
    }
  } catch (error: unknown) {
    if (error instanceof ParseError || error instanceof ResourceLimitError) {
      throw new ValidationError('raw content cannot be parsed for invisible overprint', 'raw-content-unchecked');
    }
    throw error;
  }
};

// The number of components of an ICCBased space's profile stream (ISO 32000-1:2008, 8.6.5.5, Table 66), or undefined where the stream cannot be read.
const iccComponents = (objects: ContentContext['objects'], profile: PdfDirectObject | undefined): number | undefined => {
  try {
    return numberOf(objects.deref(dictionaryOf(objects.deref(profile))?.get(N)));
  } catch (error: unknown) {
    if (unreadable(error)) {
      return undefined;
    }
    throw error;
  }
};

// ISO 32000-1:2008, 11.4.7: the page group's colour space is the blending space; without one, writer policy assumes DeviceCMYK, the space of print devices. A space of one or three components counts as DeviceGray or DeviceRGB, since only the number of components decides whether the zero components of a DeviceCMYK paint can leave plates unchanged (11.7.4.3).
const blendingSpace = (context: ContentContext, page: PageEntry): BlendingSpace => {
  const { objects } = context;
  const group = objects.deref(pageDictionary(objects, page.reference).get(GROUP));
  const space = group?.kind === 'dictionary' ? objects.deref(group.entries.get(CS)) : undefined;
  // 8.6.3: a colour space is an array led by its family's name, or the name alone for a family without parameters.
  const [family, parameter] = space?.kind === 'array' ? space.items : space?.kind === 'name' ? [space] : [];
  const name = nameOf(objects.deref(family));
  const components = name === 'ICCBased' ? iccComponents(objects, parameter) : undefined;
  if (name === 'DeviceRGB' || name === 'CalRGB' || components === 3) {
    return 'DeviceRGB';
  }
  return name === 'DeviceGray' || name === 'CalGray' || components === 1 ? 'DeviceGray' : 'DeviceCMYK';
};

// The key that stands for the edit object `objectNumber` has, which an edit since replaces; undefined for an object no edit changed.
const editKey = (context: ContentContext, objectNumber: number): symbol | undefined => {
  const change = context.objects.changes.get(objectNumber);
  if (change === undefined) {
    return undefined;
  }
  const { editKeys } = context;
  let edit = editKeys.get(change);
  if (edit === undefined) {
    edit = Symbol('edit');
    editKeys.set(change, edit);
  }
  return edit;
};

// The object number of the soft mask an earlier image alike in it wrote, or of one written now.
const softMaskNumber = (context: ContentContext, mask: SoftMaskRecord): number =>
  context.softMasks.share(
    mask,
    ({ number, edit }) => editKey(context, number) === edit,
    () => {
      const { objectNumber } = context.objects.add(softMaskObject(mask));
      return { number: objectNumber, edit: editKey(context, objectNumber) };
    },
  ).number;

// Writes the image and group objects a record uses, nested groups first, once per document, images with alike soft masks sharing one, the forms and placed optional content groups it uses, and reserves the objects of each font it uses, which materializeFonts fills.
const place = (context: ContentContext, record: ResourceRecord, forms: FormObjects): void => {
  const { objects, placed } = context;
  numberFonts(placed.fontNumbers, [...record.fonts.keys()], count => {
    const first = objects.size;
    for (let index = 0; index < count; index++) {
      objects.add({ kind: 'null' });
    }
    return first;
  });
  for (const image of record.images.keys()) {
    if (placed.imageNumbers.has(image)) {
      continue;
    }
    const mask = image.softMask === undefined ? undefined : softMaskNumber(context, image.softMask);
    const parent = objects.add(imageObject(image, mask)).objectNumber;
    placed.imageNumbers.set(image, mask === undefined ? { parent } : { parent, mask });
  }
  for (const form of record.forms.keys()) {
    // ISO 32000-1:2008, Table 58: the reset state uses PDF 1.4 transparency parameters.
    context.features.transparency = true;
    if (form.optionalContentVersion > context.features.optionalContentVersion) {
      context.features.optionalContentVersion = form.optionalContentVersion;
    }
    if (!placed.formNumbers.has(form)) {
      const number = form.build(forms);
      placed.formNumbers.set(form, number);
    }
  }
  // A placed group's copy is written, and its placement's optional content registered, by the first draw of its form or of content under it; a later draw of either registers nothing, so the target's own changes since stand.
  for (const target of record.optionalContentGroups.keys()) {
    if (target.kind === 'placed') {
      if (target.optionalContentVersion > context.features.optionalContentVersion) {
        context.features.optionalContentVersion = target.optionalContentVersion;
      }
      target.register(forms);
    }
  }
  for (const group of new Set([...record.groups.keys(), ...record.maskGroups.keys()])) {
    if (placed.groupNumbers.has(group)) {
      continue;
    }
    place(context, group, forms);
    const resources = resourceDictionary(group, placed) ?? pdfDictionary();
    placed.groupNumbers.set(group, objects.add(groupObject(group.attributes, group.content, resources, group.pieceInfo)).objectNumber);
    group.written = true;
  }
};

/** What a loaded document keeps for the fonts its appended content shows, and the subset tags its source's fonts already hold. */
export type FontState = Pick<ContentContext, 'objects' | 'placed' | 'fontBuilds' | 'fractionDigits'> & { readonly existingTags: ReadonlySet<string> };

/**
 * Builds the objects of every font content placed whose units or object numbers changed since its objects were last built, including units that groups drawn earlier recorded and a Type 0 font of a writing mode content drew for the first time.
 * Appending only records units and reserves the objects; the document calls this when an operation that may read them starts, so N appends without a read in between cost one build, and a read after each append costs one build each.
 * Every font is built before any object is set, so a build that throws leaves the document as it was. CIDs only grow, so content shown with an earlier build stays valid; each font's subset tag is chosen apart from the tags the other fonts and the source's fonts hold.
 */
export const materializeFonts = (state: FontState): void => {
  const { placed, fontBuilds } = state;
  const tags = new Map<FontRecord, string | undefined>([...fontBuilds].map(([font, build]) => [font, build.tag] as const));
  const built: Array<{ readonly font: FontRecord; readonly units: number; readonly numbers: FontNumbers; readonly objects: FontObjects }> = [];
  for (const [font, numbers] of placed.fontNumbers) {
    const units = font.unitCount();
    const previous = fontBuilds.get(font);
    if (previous?.units === units && previous.numbers === numbers) {
      continue;
    }
    const taken = new Set(state.existingTags);
    for (const [other, tag] of tags) {
      if (other !== font && tag !== undefined) {
        taken.add(tag);
      }
    }
    const objects = font.build(numbers, taken, state.fractionDigits);
    tags.set(font, objects.tag);
    built.push({ font, units, numbers, objects });
  }
  for (const { font, units, numbers, objects } of built) {
    for (const [index, value] of objects.objects.entries()) {
      state.objects.set(pdfReference(numbers.first + index, 0), value);
    }
    if (objects.second !== undefined) {
      state.objects.set(pdfReference(objects.second.number, 0), objects.second.value);
    }
    fontBuilds.set(font, { units, numbers, tag: objects.tag });
  }
};

interface NamedResource extends ResourceAddition {
  readonly category: keyof typeof PREFIX;
}

// The resources of appended content by the names it gives them.
const namedResources = (resources: PdfDirectObject | undefined): Array<NamedResource> => {
  const list: Array<NamedResource> = [];
  if (resources?.kind !== 'dictionary') {
    return list;
  }
  for (const [category, entries] of resources.entries.entries()) {
    if (entries.kind !== 'dictionary') {
      continue;
    }
    const name = latin1(category);
    if (name !== 'ExtGState' && name !== 'ColorSpace' && name !== 'Shading' && name !== 'XObject' && name !== 'Font' && name !== 'Properties') {
      throw new ValidationError(`unexpected resource category ${name}`);
    }
    for (const [key, value] of entries.entries.entries()) {
      list.push({ category: name, name: key, value });
    }
  }
  return list;
};

type NumberReader = (value: PdfDirectObject) => number | undefined;

// ISO 32000-1:2008, Annex C, Table C.1: the largest magnitude of a real a save writes.
const MAX_REAL = 3.403e38;

// A number as a save writes it: a real rounded to the document's fraction digits, and a whole one as an integer, which ISO 32000-1:2008, 7.3.3, NOTE 2 allows wherever a real is expected. A real past the range a save writes has no such form.
const writtenNumber = (value: PdfDirectObject, fractionDigits: number): number | undefined => {
  if (value.kind === 'integer') {
    return value.value;
  }
  const real = numberOf(value);
  if (value.kind !== 'real' || real === undefined || !(Math.abs(real) < MAX_REAL)) {
    return undefined;
  }
  return Number(typeof value.value === 'number' ? formatNumber(value.value, fractionDigits) : formatLength(value.value, fractionDigits));
};

// Deeper than any resource value appended content names, whose arrays and dictionaries nest three deep at most.
const KEY_DEPTH = 8;

// A text that two resource values share when they are the same, their numbers compared as `numberIn` reads them and their dictionaries as sets of entries. Undefined for a value no appended resource is the same as, whose values hold no strings: one holding a string, a stream or a number `numberIn` cannot read, or nesting past KEY_DEPTH.
const valueKey = (value: PdfDirectObject, numberIn: NumberReader, depth = 0): string | undefined => {
  switch (value.kind) {
    case 'integer':
    case 'real': {
      const number = numberIn(value);
      return number === undefined ? undefined : `${String(number)} `;
    }
    case 'name':
      return `/${String(value.bytes.length)}:${latin1(value.bytes)}`;
    case 'reference':
      return `r${referenceKey(value)} `;
    case 'boolean':
      return value.value ? 't' : 'f';
    case 'null':
      return 'n';
    case 'array': {
      if (depth >= KEY_DEPTH) {
        return undefined;
      }
      let key = '[';
      for (const item of value.items) {
        const itemKey = valueKey(item, numberIn, depth + 1);
        if (itemKey === undefined) {
          return undefined;
        }
        key += itemKey;
      }
      return `${key}]`;
    }
    case 'dictionary': {
      if (depth >= KEY_DEPTH) {
        return undefined;
      }
      const entries: Array<string> = [];
      for (const [name, item] of value.entries.entries()) {
        const itemKey = valueKey(item, numberIn, depth + 1);
        if (itemKey === undefined) {
          return undefined;
        }
        entries.push(`${String(name.length)}:${latin1(name)}${itemKey}`);
      }
      // No key is the start of another's, each beginning with its length, so sorting puts equal sets of entries in one order.
      return `<${String(value.entries.size)} ${entries.sort().join('')}>`;
    }
    default:
      return undefined;
  }
};

// ISO 32000-1:2008, 7.3.5: a name byte outside the printable ASCII range, a delimiter, a white-space character or NUMBER SIGN is written as a # escape; content refers to a resource by its name written verbatim, so only a name needing no escape can be reused.
const writtenVerbatim = (name: Uint8Array): boolean => name.every(byte => byte >= 0x21 && byte <= 0x7e && byte !== 0x23 && isRegular(byte));

/** What the page's resources of one category name, for one append. */
interface TakenNames {
  /** The object revision the entries were read at. */
  revision: number;
  entries: PdfDictionaryEntries;
  /** Every name taken in the category, the ones the content was given included. */
  readonly names: Set<string>;
  /** The first name of each value `entries` holds, by its key, made at the first question for one. */
  values: ReadonlyMap<string, string> | undefined;
}

// The first name the entries give each value, among the names content can write.
const namesByValue = (entries: PdfDictionaryEntries, numberIn: NumberReader): ReadonlyMap<string, string> => {
  const names = new Map<string, string>();
  for (const [name, value] of entries.entries()) {
    const key = writtenVerbatim(name) ? valueKey(value, numberIn) : undefined;
    if (key !== undefined && !names.has(key)) {
      names.set(key, latin1(name));
    }
  }
  return names;
};

// The value a name of the page would hold to stand for the resource: a colour space, shading or graphics state like it, or the image, group, form or font object an earlier append wrote; undefined when no page can name it yet.
const resourceValue = (context: ContentContext, resource: RegisteredResource): PdfDirectObject | undefined => {
  let number: number | undefined;
  if (resource.kind === 'image') {
    number = context.placed.imageNumbers.get(resource.record)?.parent;
  } else if (resource.kind === 'group') {
    number = context.placed.groupNumbers.get(resource.record);
  } else if (resource.kind === 'form') {
    number = context.placed.formNumbers.get(resource.record);
  } else if (resource.kind === 'font') {
    number = context.placed.fontNumbers.get(resource.record.font)?.[resource.record.writingMode];
  }
  let value: PdfDirectObject | undefined = number === undefined ? undefined : pdfReference(number, 0);
  if (resource.kind === 'shading') {
    value = resource.record.reference;
  }
  if (resource.kind === 'separation' || resource.kind === 'ICCBased') {
    value = colorSpaceValue(resource);
  }
  if (resource.kind === 'initialState') {
    value = pageInitialState();
  }
  if (resource.kind === 'graphicsState') {
    const { options, maskGroup } = resource;
    const mask = maskGroup === undefined ? undefined : context.placed.groupNumbers.get(maskGroup);
    // A soft mask whose group no append has written yet is on no page.
    if (maskGroup === undefined || mask !== undefined) {
      value = pdfDictionary(graphicsStateDictionary(options, mask === undefined ? undefined : pdfReference(mask, 0)));
    }
  }
  return value;
};

// How the numbers of a category's values are compared: a colour space matches one an earlier save rounded, while the numbers of a graphics state compare exactly, since a save can write more fraction digits than the content has.
const numberReader = (context: ContentContext, category: ResourceCategory): NumberReader =>
  category === 'ExtGState' ? numberOf : item => writtenNumber(item, context.fractionDigits);

// Drawn content with resource names replaced, each given after its category and a space. The builder writes each operation on a line of its own, its operands and operator parted by single spaces and its strings in hexadecimal, so a name is a whole word of the line its operator ends.
const renamedContent = (data: Uint8Array, renamed: ReadonlyMap<string, string>): Uint8Array =>
  latin1Bytes(
    latin1(data)
      .split('\n')
      .map(line => {
        const category = NAMING.get(line.slice(line.lastIndexOf(' ') + 1));
        if (category === undefined) {
          return line;
        }
        return line
          .split(' ')
          .map(word => {
            const name = word.startsWith('/') ? renamed.get(`${category} ${word.slice(1)}`) : undefined;
            return name === undefined ? word : `/${name}`;
          })
          .join(' ');
      })
      .join('\n'),
  );

// The name the page's resources of a category already give the resource, if any.
const existingName = (context: ContentContext, category: ResourceCategory, taken: TakenNames, resource: RegisteredResource): string | undefined => {
  const value = resourceValue(context, resource);
  if (value === undefined) {
    return undefined;
  }
  const numberIn = numberReader(context, category);
  const key = valueKey(value, numberIn);
  if (key === undefined) {
    return undefined;
  }
  taken.values ??= namesByValue(taken.entries, numberIn);
  return taken.values.get(key);
};

/** Where a loaded document writes the objects of the forms and optional content one edit registers. */
const formObjects = (objects: ContentContext['objects'], placed: ResourceNumbers, catalogEdits: Set<FormCatalogEdit>): FormObjects => ({
  copies: placed.copiedNumbers,
  registered: placed.registeredOptionalContent,
  catalogEdits,
  firstNewObject: objects.size,
  sourceData: 'part',
  reserve: () => objects.add({ kind: 'null' }).objectNumber,
  write: (id, value) => {
    objects.setOwned(pdfReference(id, 0), value);
  },
});

// Content drawn with the content builder, with resource names that the page does not use yet or gives the same resource; `write` then writes the objects it uses, adds them to the page's resources, and gives the content's bytes.
const built = (
  context: ContentContext,
  page: PageEntry,
  render: (content: ContentBuilder) => void,
  overprintInherited: (() => boolean) | undefined,
  catalogEdits: Set<FormCatalogEdit>,
): (() => Uint8Array) => {
  const taken = new Map<ResourceCategory, TakenNames>();
  // Read again only when an edit was made since, and indexed again only when that edit replaced the category.
  const takenIn = (category: ResourceCategory): TakenNames => {
    const revision = context.objects.objectRevision;
    const known = taken.get(category);
    if (known?.revision === revision) {
      return known;
    }
    const entries = takenNames(context, page, category);
    if (known?.entries === entries) {
      known.revision = revision;
      return known;
    }
    const names = known?.names ?? new Set<string>();
    for (const [key] of entries.entries()) {
      names.add(latin1(key));
    }
    const read: TakenNames = { revision, entries, names, values: undefined };
    taken.set(category, read);
    return read;
  };
  // For each prefix, the ordinals of one run whose names are all taken, so that the names a page holds are passed once and not once for each new name.
  const runs = new Map<ResourcePrefix, { readonly from: number; readonly to: number }>();
  const record = createResourceRecord();
  const freeName = (prefix: ResourcePrefix, ordinal: number): string => {
    const { names } = takenIn(CATEGORY[prefix]);
    const run = runs.get(prefix);
    const joins = run !== undefined && ordinal >= run.from && ordinal <= run.to + 1;
    let number = joins ? run.to + 1 : ordinal;
    while (names.has(`${prefix}${String(number)}`)) {
      number++;
    }
    const name = `${prefix}${String(number)}`;
    names.add(name);
    runs.set(prefix, { from: joins ? run.from : ordinal, to: number });
    return name;
  };
  const hooks = createContentHooks(record, context.handles.records, {
    blendingSpace: blendingSpace(context, page),
    existing: resource => {
      const category = EXISTING[resource.kind];
      return existingName(context, category, takenIn(category), resource);
    },
    name: freeName,
  });
  // As for created pages, the content is wrapped in q and Q, which counts as one level of the 28 that ISO 32000-1:2008, Annex C allows.
  hooks.maxDepth = 27;
  if (overprintInherited !== undefined) {
    hooks.overprintInherited = overprintInherited;
  }
  const session = createContentBuilder(context.fractionDigits, hooks);
  render(session.content);
  refuseUndone(context.handles.records, record);
  const data = isolateContent(session.finish().data);
  return () => {
    // ISO 32000-1:2008, 8.4.5, Table 58: CA, ca, BM and SMask are "(Optional; PDF 1.4)".
    for (const { options } of record.graphicsStates.values()) {
      if (options.fillAlpha !== undefined || options.strokeAlpha !== undefined || options.blendMode !== undefined || options.softMask !== undefined) {
        context.features.transparency = true;
      }
    }
    place(context, record, formObjects(context.objects, context.placed, catalogEdits));
    // The page can have come to give one of the content's names another resource since, by an edit the callback made or an append inside it. Both then keep what they name (ISO 32000-1:2008, 7.8.3): the content's resource takes a new name.
    const added: Array<ResourceAddition> = [];
    const renamed = new Map<string, string>();
    for (const { category, name, value } of namedResources(resourceDictionary(record, context.placed))) {
      const current = takenIn(category).entries.get(name);
      if (current === undefined) {
        added.push({ category, name, value });
        continue;
      }
      const numberIn = numberReader(context, category);
      const key = valueKey(value, numberIn);
      if (key === undefined || valueKey(current, numberIn) !== key) {
        const fresh = freeName(PREFIX[category], 1);
        renamed.set(`${category} ${latin1(name)}`, fresh);
        added.push({ category, name: pdfName(fresh).bytes, value });
      }
    }
    addPageResources(context, page, added);
    return renamed.size === 0 ? data : renamedContent(data, renamed);
  };
};

const contentStream = (context: ContentContext, data: Uint8Array, compress: boolean): PdfReference => {
  if (!compress) {
    return context.objects.add({ kind: 'stream', dictionary: new PdfDictionaryEntries(), data });
  }
  // ISO 32000-1:2008, 7.4.4 identifies FlateDecode as the filter for zlib-compressed data.
  const dictionary = new PdfDictionaryEntries([[pdfName('Filter').bytes, pdfName('FlateDecode')]]);
  return context.objects.add({ kind: 'stream', dictionary, data: deflateZlib(data) });
};

// The few operators of a stream that isolates content are written as they are; content that leaves very many scopes open needs as many operators, which compress to almost nothing.
const operatorStream = (context: ContentContext, operators: string): PdfReference =>
  contentStream(context, new TextEncoder().encode(operators), operators.length > 256);

const existingContents = (context: ContentContext, page: PageEntry): Array<PdfDirectObject> => {
  const contents = pageDictionary(context.objects, page.reference).get(CONTENTS);
  if (contents === undefined) {
    return [];
  }
  if (contents.kind === 'reference') {
    const target = context.objects.resolve(contents.objectNumber, contents.generation);
    // An indirect array of streams is read through; the page gets a direct array of its own.
    return target.kind === 'array' ? [...target.items] : [contents];
  }
  if (contents.kind === 'array') {
    return [...contents.items];
  }
  throw new ParseError(`the Contents of page ${referenceLabel(page.reference)} is neither a stream nor an array`, 0);
};

const knownStream = (context: ContentContext, item: PdfDirectObject, settled: boolean): KnownStream => ({
  item,
  edit: item.kind === 'reference' ? editKey(context, item.objectNumber) : undefined,
  settled,
});

const sameItem = (left: PdfDirectObject, right: PdfDirectObject): boolean =>
  left.kind === 'reference' && right.kind === 'reference'
    ? left.objectNumber === right.objectNumber && left.generation === right.generation
    : left.kind === 'null' && right.kind === 'null';

// ISO 32000-1:2008, 7.3.10: a reference to an object the file does not hold reads as null, which draws nothing.
const absent = (context: ContentContext, item: PdfDirectObject): boolean =>
  item.kind === 'null' || (item.kind === 'reference' && context.objects.generationOf(item.objectNumber) === undefined);

const NOTHING_KNOWN: KnownStreams = { streams: [], readings: [] };

// The page's first streams known to leave the overprint parameters as the page starts with them: those earlier appends recorded, unless an edit since changed one of them, the list they lead or the size of a space their inline images name, and the items after them that name no object.
const knownStreams = (
  context: ContentContext,
  page: PageEntry,
  { existing, components }: { readonly existing: ReadonlyArray<PdfDirectObject>; readonly components: SpaceComponents },
): KnownStreams => {
  const recorded = context.knownStreams.get(page.reference.objectNumber) ?? NOTHING_KNOWN;
  const unchanged = recorded.streams.every(({ item, edit }, index) => {
    const current = existing[index];
    return current !== undefined && sameItem(current, item) && knownStream(context, current, false).edit === edit;
  });
  const { streams, readings } = unchanged && recorded.readings.every(reading => reading.kept(components) !== undefined) ? recorded : NOTHING_KNOWN;
  const known = [...streams];
  for (const item of existing.slice(known.length)) {
    if (!absent(context, item)) {
      break;
    }
    known.push(knownStream(context, item, false));
  }
  return { streams: known, readings };
};

// Whether content appended to the page as it is now can inherit overprint parameters other than the initial ones, which only a reading of the content before it could tell; asked again without an edit in between, it answers from the last reading.
const overprintInheritance = (context: ContentContext, page: PageEntry, components: SpaceComponents): (() => boolean) => {
  let read: { readonly revision: number; readonly inherited: boolean } | undefined;
  return () => {
    const revision = context.objects.objectRevision;
    if (read?.revision !== revision) {
      const existing = existingContents(context, page);
      read = { revision, inherited: knownStreams(context, page, { existing, components }).streams.length < existing.length };
    }
    return read.inherited;
  };
};

/**
 * Adds content after the page's existing content streams, which are never rewritten.
 * ISO 32000-1:2008, 7.7.3.3, Table 30, Contents: "If the value is an array, the effect shall be as if all of the streams in the array were concatenated, in order, to form a single stream."
 */
export const appendPageContent = (context: ContentContext, page: PageEntry, request: AppendRequest): void => {
  const catalogEdits = new Set<FormCatalogEdit>();
  let write: () => Uint8Array;
  const drawn = typeof request.content === 'function';
  // The page's resources are read only at an inline image that names a space in them (ISO 32000-1:2008, 8.9.7), and one that cannot be read tells nothing of its size.
  const components = inlineSpaceComponents(
    value => context.objects.deref(value),
    () => pageResources(context.objects, page),
  );
  const checked = new SpaceReadings<true>();
  const overprintInherited = request.isolate ? undefined : overprintInheritance(context, page, components);
  if (typeof request.content === 'function') {
    write = built(context, page, request.content, overprintInherited, catalogEdits);
  } else {
    // One copy, so the bytes written are the bytes checked; set reads indexed bytes and never calls the content's own iterator.
    const { length } = request.content;
    if (!Number.isSafeInteger(length) || length < 0) {
      throw new InvalidArgumentError('raw content must be a Uint8Array', 'invalid-stream-data');
    }
    const raw = allocate(Uint8Array, length, 'the raw content');
    raw.set(request.content);
    checked.read(components, asked => {
      checkRawContent(raw, overprintInherited ?? (() => false), asked);
      return true;
    });
    write = () => raw;
  }
  // Read before anything the content uses is written, so that a page whose content is refused has cost no walk of the other pages' resources.
  const existing = existingContents(context, page);
  // Streams an earlier append isolated are not wrapped again, so that content appended many times nests no deeper than content appended once (ISO 32000-1:2008, Annex C, Table C.1: 28 levels).
  const known = knownStreams(context, page, { existing, components });
  const unsettled = known.streams.findIndex(stream => !stream.settled);
  const settled = existing.slice(0, unsettled === -1 ? known.streams.length : unsettled);
  const following = existing.slice(settled.length);
  const isolated = new SpaceReadings<Isolation>();
  const isolation = request.isolate && following.length > 0 ? isolated.read(components, asked => context.isolation(following, asked)) : undefined;
  const data = write();
  const appended = existing.length > 0 && !request.isolate ? allocate(Uint8Array, data.length + 1, 'the appended content') : data;
  if (appended !== data) {
    appended[0] = 0x0a;
    appended.set(data, 1);
  }
  const added = contentStream(context, appended, true);
  const before =
    isolation === undefined ? existing : [...settled, operatorStream(context, isolation.before), ...following, operatorStream(context, isolation.after)];
  const streams = [...before, added];
  const entries = pageDictionary(context.objects, page.reference);
  const [single] = streams;
  entries.set(CONTENTS, streams.length === 1 && single !== undefined ? single : pdfArray(streams));
  context.objects.set(page.reference, { kind: 'dictionary', entries });
  for (const update of catalogEdits) {
    context.updateCatalog(update);
  }
  const knownBefore = isolation === undefined ? known.streams : before.map(item => knownStream(context, item, true));
  if (knownBefore.length === before.length) {
    // Drawn content is a q and Q of its own, while raw content is written as given and can leave the state changed, though not the overprint parameters, which only the gs it is refused sets (ISO 32000-1:2008, 8.4.1, Table 53).
    context.knownStreams.set(page.reference.objectNumber, {
      streams: [...knownBefore, knownStream(context, added, drawn)],
      readings: [...known.readings, ...[isolated, checked].filter(reading => reading.dependent)],
    });
  }
};
