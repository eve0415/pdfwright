import type { ColorSource } from '../color/createColorTransform.ts';
import type { LoadedDocument } from '../document/loadDocument.ts';
import type { IccProfile } from '../icc/iccProfile.ts';
import type { RenderingIntent, Xyz } from '../icc/iccStructure.ts';
import type { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import type { PdfDirectObject, PdfName, PdfObject } from '../object/pdfObject.ts';

import { NAMED_FAMILIES } from '../content/nameUses.ts';
import { requireInternals } from '../document/documentInternals.ts';
import { copiedBytes } from '../error/allocation.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { ValidationError } from '../error/validationError.ts';
import { decodedData } from '../filter/readStream.ts';
import { parseIccProfile } from '../icc/iccProfile.ts';
import { colorSpaceChannels } from '../icc/iccStructure.ts';
import { latin1, numberOf } from '../object/objectValues.ts';
import { pdfArray, pdfName } from '../object/pdfObject.ts';
import { chargeItems } from '../operation/itemWork.ts';

/** How deep colour spaces may nest within one another, in conversion to CMYK and in rendering. */
export const MAX_SPACE_DEPTH = 32;

export type SourceSpace =
  | { readonly kind: 'rgb'; readonly source: ColorSource }
  | { readonly kind: 'gray'; readonly source: ColorSource }
  | { readonly kind: 'deviceGray' }
  | {
      readonly kind: 'indexed';
      readonly base: SourceSpace;
      readonly hival: number;
      /** The colours that conversion reads, those of an RGB or gray base: the bytes that `hival` asks for, one more of a lookup that is longer, by which it is refused, and none for any other base. */
      readonly lookup: Uint8Array;
    }
  | {
      readonly kind: 'separation' | 'deviceN';
      readonly names: ReadonlyArray<Uint8Array>;
      readonly alternate: SourceSpace;
      readonly tint: PdfObject;
      /** The Separation spaces that the Colorants entry of a DeviceN space holds, where the caller asked for them and there are any. */
      readonly colorants?: ReadonlyArray<Colorant>;
    }
  | { readonly kind: 'pattern'; readonly underlying?: SourceSpace }
  | { readonly kind: 'deviceCmyk' }
  | { readonly kind: 'untouched' };

/** A colorant that the Colorants entry of a DeviceN attributes dictionary describes, and the Separation space it gives it. */
interface Colorant {
  readonly name: Uint8Array;
  readonly space: SourceSpace;
}

/** Whether conversion turns the components of a colour in `space` into those of a DeviceCMYK colour, where `deviceGray` is the option of that name in `RewriteColorOptions`. */
export const convertsToCmyk = (deviceGray: 'keep' | 'promote-to-cmyk' | undefined, space: SourceSpace): boolean =>
  space.kind === 'rgb' || space.kind === 'gray' || (space.kind === 'deviceGray' && deviceGray === 'promote-to-cmyk');

/** Whether conversion gives an image in `space` other samples. */
export const convertsSamples = ({ kind }: SourceSpace): boolean => kind === 'rgb' || kind === 'gray';

/** Whether conversion gives an image in `space`, or in an Indexed space over one, another tint transform. */
export const convertsTint = (space: SourceSpace): boolean => {
  const base = space.kind === 'indexed' ? space.base : space;
  return (base.kind === 'separation' || base.kind === 'deviceN') && convertsSamples(base.alternate);
};

/** Whether conversion gives an image in `space` another lookup or tint transform, which takes the intent that the image is painted with. */
export const convertsDefinition = (space: SourceSpace): boolean => (space.kind === 'indexed' && convertsSamples(space.base)) || convertsTint(space);

/** The intent of a colour space definition that any content can use, where the options ask for the `document` intent. */
export const DEFINITION_INTENT: RenderingIntent = 'relativeColorimetric';

export interface SourceSpaceOptions {
  readonly iccGray?: 'convert' | 'keep';
}

/** The ICCBased spaces and Indexed lookups that resolving colour spaces decoded, by the reference of the stream that holds them, so that one conversion decodes and parses each stream once however many operators and resource dictionaries name it. */
export interface SpaceCache {
  readonly profiles: Map<string, SourceSpace>;
  readonly lookups: Map<string, Uint8Array>;
  /** The key `spaceKey` gave each resolved space. */
  readonly keys: WeakMap<SourceSpace, string>;
}

export const spaceCache = (): SpaceCache => ({ profiles: new Map(), lookups: new Map(), keys: new WeakMap() });

interface ResolveContext {
  readonly document: LoadedDocument;
  readonly resources: PdfDictionaryEntries;
  readonly fallback: IccProfile;
  readonly options: SourceSpaceOptions;
  readonly depth: number;
  readonly allowDefault: boolean;
  /** Whether the name to resolve is an operand of cs or CS. */
  readonly operand: boolean;
  /** Whether the Colorants of a DeviceN space are resolved. */
  readonly colorants: boolean;
  readonly cache: SpaceCache | undefined;
  readonly lookUp: ((value: PdfDirectObject | undefined) => PdfObject | undefined) | undefined;
}

const COLOR_SPACE = pdfName('ColorSpace').bytes;
const COLORANTS = pdfName('Colorants').bytes;
const DEFAULT_RGB = pdfName('DefaultRGB').bytes;
const IDENTITY = [1, 0, 0, 0, 1, 0, 0, 0, 1] as const;
/** ISO 32000-1:2008, 8.9.7, Table 94: what inline images call the device spaces, instead of a ColorSpace resource. */
const ABBREVIATIONS: ReadonlyMap<string, string> = new Map([
  ['G', 'DeviceGray'],
  ['RGB', 'DeviceRGB'],
  ['CMYK', 'DeviceCMYK'],
]);
const DEVICE_SPACES: ReadonlySet<string> = new Set(ABBREVIATIONS.values());

const isDeviceName = (name: Uint8Array): boolean => {
  const text = latin1(name);
  return DEVICE_SPACES.has(ABBREVIATIONS.get(text) ?? text);
};

const invalid = (detail: string): never => {
  throw new ValidationError(detail, 'color-space');
};

const child = (context: ResolveContext, allowDefault = true): ResolveContext => ({
  ...context,
  depth: context.depth + 1,
  allowDefault,
  operand: false,
});

const deref = (context: ResolveContext, value: PdfDirectObject | undefined): PdfObject | undefined => {
  if (context.lookUp !== undefined) {
    return context.lookUp(value);
  }
  return requireInternals(context.document).objects.deref(value);
};

const array = (context: ResolveContext, value: PdfDirectObject | undefined): ReadonlyArray<PdfDirectObject> | undefined => {
  const found = deref(context, value);
  return found?.kind === 'array' ? found.items : undefined;
};

const dictionary = (context: ResolveContext, value: PdfDirectObject | undefined): PdfDictionaryEntries | undefined => {
  const found = deref(context, value);
  return found?.kind === 'dictionary' ? found.entries : undefined;
};

const number = (context: ResolveContext, value: PdfDirectObject | undefined): number | undefined => numberOf(deref(context, value));

const numbers = (context: ResolveContext, value: PdfDirectObject | undefined, length: number): Array<number> | undefined => {
  const items = array(context, value);
  if (items?.length !== length) {
    return undefined;
  }
  const result = items.map(item => number(context, item));
  if (result.some(item => item === undefined)) {
    return undefined;
  }
  return result.map(item => item ?? 0);
};

const whitePoint = (context: ResolveContext, entries: PdfDictionaryEntries): Xyz => {
  const values = numbers(context, entries.get(pdfName('WhitePoint').bytes), 3);
  if (values === undefined) {
    return invalid('calibrated colour space has no valid WhitePoint');
  }
  return { x: values[0] ?? 0, y: values[1] ?? 0, z: values[2] ?? 0 };
};

const calibrated = (context: ResolveContext, family: 'CalRGB' | 'CalGray', parameters: PdfDirectObject | undefined): SourceSpace => {
  // ISO 32000-1:2008, 8.6.5.2–8.6.5.3: WhitePoint is required; Gamma and Matrix have unit defaults.
  const entries = dictionary(context, parameters);
  if (entries === undefined) {
    return invalid(`${family} parameters are not a dictionary`);
  }
  const white = whitePoint(context, entries);
  if (family === 'CalGray') {
    const gamma = number(context, entries.get(pdfName('Gamma').bytes)) ?? 1;
    return context.options.iccGray === 'keep' ? { kind: 'untouched' } : { kind: 'gray', source: { kind: 'calGray', whitePoint: white, gamma } };
  }
  const gamma = numbers(context, entries.get(pdfName('Gamma').bytes), 3) ?? [1, 1, 1];
  const matrix = numbers(context, entries.get(pdfName('Matrix').bytes), 9) ?? IDENTITY;
  return {
    kind: 'rgb',
    source: {
      kind: 'calRGB',
      whitePoint: white,
      gamma: [gamma[0] ?? 1, gamma[1] ?? 1, gamma[2] ?? 1],
      matrix: [matrix[0], matrix[1], matrix[2], matrix[3], matrix[4], matrix[5], matrix[6], matrix[7], matrix[8]],
    },
  };
};

const cacheKey = (value: PdfDirectObject | undefined, detail: string): string | undefined =>
  value?.kind === 'reference' ? `${String(value.objectNumber)} ${String(value.generation)} ${detail}` : undefined;

const icc = (context: ResolveContext, reference: PdfDirectObject | undefined): SourceSpace => {
  const key = cacheKey(reference, context.options.iccGray ?? 'convert');
  const known = key === undefined ? undefined : context.cache?.profiles.get(key);
  if (known !== undefined) {
    return known;
  }
  const space = iccSpace(context, reference);
  if (key !== undefined) {
    context.cache?.profiles.set(key, space);
  }
  return space;
};

const iccSpace = (context: ResolveContext, reference: PdfDirectObject | undefined): SourceSpace => {
  // ISO 32000-1:2008, 8.6.5.5, Table 66: N gives the profile's number of colour components.
  const internals = requireInternals(context.document);
  const stream = deref(context, reference);
  if (stream?.kind !== 'stream') {
    return invalid('ICCBased profile is not a stream');
  }
  const bytes = decodedData(internals, stream);
  if (typeof bytes === 'string') {
    return invalid(`ICCBased profile cannot be read: ${bytes}`);
  }
  const profile = parseIccProfile(bytes);
  const components = number(context, stream.dictionary.get(pdfName('N').bytes));
  if (components !== colorSpaceChannels(profile.header.colorSpace)) {
    return invalid('ICCBased N disagrees with the profile');
  }
  if (components === 3 && profile.header.colorSpace === 'RGB') {
    return { kind: 'rgb', source: { kind: 'icc', profile } };
  }
  if (components === 1 && profile.header.colorSpace === 'Gray') {
    return context.options.iccGray === 'keep' ? { kind: 'untouched' } : { kind: 'gray', source: { kind: 'icc', profile } };
  }
  return { kind: 'untouched' };
};

/** `space`, or the name that it is an array of alone, since a colour space without parameters is written in either way (ISO 32000-1:2008, 8.6.3). */
export const bareSpace = <Space extends PdfObject | undefined>(
  space: Space,
  lookUp: (value: PdfDirectObject | undefined) => PdfObject | undefined,
): Space | PdfName => {
  const only = space?.kind === 'array' && space.items.length === 1 ? lookUp(space.items[0]) : undefined;
  return only?.kind === 'name' ? only : space;
};

type Resolver = (context: ResolveContext, value: PdfDirectObject | undefined) => SourceSpace;

const named = (context: ResolveContext, name: Uint8Array, visitSpace: Resolver): SourceSpace => {
  const text = latin1(name);
  const resources = dictionary(context, context.resources.get(COLOR_SPACE));
  const value = NAMED_FAMILIES.has(text) || (!context.operand && ABBREVIATIONS.has(text)) ? undefined : resources?.get(name);
  if (value !== undefined) {
    return visitSpace(child(context, context.allowDefault), value);
  }
  // An operand that no resource defines is read as the abbreviation it spells.
  const family = ABBREVIATIONS.get(text) ?? text;
  if (family === 'DeviceRGB') {
    // ISO 32000-1:2008, 8.6.5.6: DefaultRGB remaps DeviceRGB in the current resources.
    const replacement = context.allowDefault ? resources?.get(DEFAULT_RGB) : undefined;
    if (replacement !== undefined) {
      return visitSpace(child(context, false), replacement);
    }
    return { kind: 'rgb', source: { kind: 'icc', profile: context.fallback } };
  }
  if (family === 'DeviceGray') {
    return { kind: 'deviceGray' };
  }
  if (family === 'DeviceCMYK') {
    return { kind: 'deviceCmyk' };
  }
  if (family === 'Lab') {
    return { kind: 'untouched' };
  }
  if (family === 'Pattern') {
    return { kind: 'pattern' };
  }
  return invalid(`colour space resource ${text} is missing`);
};

// The components of a colour in an Indexed base whose lookup conversion reads.
const lookupChannels = (base: SourceSpace): number => (base.kind === 'rgb' ? 3 : base.kind === 'gray' ? 1 : 0);

const lookupBytes = (context: ResolveContext, value: PdfDirectObject | undefined, length: number): Uint8Array => {
  const key = cacheKey(value, `lookup ${String(length)}`);
  const known = key === undefined ? undefined : context.cache?.lookups.get(key);
  if (known !== undefined) {
    return known;
  }
  const bytes = copiedBytes(readLookup(context, value).subarray(0, length), 'an Indexed lookup');
  if (key !== undefined) {
    context.cache?.lookups.set(key, bytes);
  }
  return bytes;
};

const readLookup = (context: ResolveContext, value: PdfDirectObject | undefined): Uint8Array => {
  const lookup = deref(context, value);
  if (lookup?.kind === 'string') {
    return lookup.bytes;
  }
  if (lookup?.kind === 'stream') {
    const decoded = decodedData(requireInternals(context.document), lookup);
    if (typeof decoded === 'string') {
      return invalid(`Indexed lookup cannot be read: ${decoded}`);
    }
    return decoded;
  }
  return invalid('Indexed lookup is not a byte string or stream');
};

const indexed = (context: ResolveContext, items: ReadonlyArray<PdfDirectObject>, visitSpace: Resolver): SourceSpace => {
  // ISO 32000-1:2008, 8.6.6.3: hival is at most 255 and the lookup stores base-space components.
  const base = visitSpace(child(context), items[1]);
  const hival = number(context, items[2]);
  if (hival === undefined || !Number.isInteger(hival) || hival < 0 || hival > 255) {
    return invalid('Indexed hival must be from 0 to 255');
  }
  const channels = lookupChannels(base);
  // CWE-770: any number of images can name one lookup of any length, of which no more is copied than tells whether it has the right one.
  return { kind: 'indexed', base, hival, lookup: lookupBytes(context, items[3], channels === 0 ? 0 : channels * (hival + 1) + 1) };
};

const colorantNames = (context: ResolveContext, value: PdfDirectObject | undefined, family: 'Separation' | 'DeviceN'): Array<Uint8Array> => {
  // ISO 32000-1:2008, 8.6.6.4–8.6.6.5: colorant names are PDF names, so their decoded bytes are kept unchanged.
  const first = deref(context, value);
  if (family === 'Separation') {
    if (first?.kind !== 'name') {
      return invalid('Separation colorant name is invalid');
    }
    return [copiedBytes(first.bytes, 'the bytes of a name')];
  }
  if (first?.kind !== 'array') {
    return invalid('DeviceN colorant names are invalid');
  }
  const bytes: Array<Uint8Array> = [];
  for (const item of first.items) {
    const name = deref(context, item);
    if (name?.kind !== 'name') {
      return invalid('DeviceN colorant name is invalid');
    }
    bytes.push(copiedBytes(name.bytes, 'the bytes of a name'));
  }
  return bytes;
};

/** The Separation spaces that the Colorants of the DeviceN attributes dictionary `value` holds (ISO 32000-1:2008, 8.6.6.5, Table 71), whose alternates are converted as that of the DeviceN space itself is. */
const colorantSpaces = (context: ResolveContext, value: PdfDirectObject | undefined, visitSpace: Resolver): ReadonlyArray<Colorant> => {
  const entries = dictionary(context, dictionary(context, value)?.get(COLORANTS));
  // CWE-770: each dictionary that names the space for its own DefaultRGB resolves every colorant again.
  chargeItems(entries?.size ?? 0);
  return [...(entries?.entries() ?? [])].flatMap(([name, item]) => {
    // ISO 32000-1:2008, 7.3.7: an entry whose value is null is treated as absent.
    const space = deref(context, item)?.kind === 'null' ? undefined : visitSpace(child(context), item);
    return space?.kind === 'separation' ? [{ name, space }] : [];
  });
};

const special = (
  context: ResolveContext,
  spec: { items: ReadonlyArray<PdfDirectObject>; family: 'Separation' | 'DeviceN' },
  visitSpace: Resolver,
): SourceSpace => {
  const names = colorantNames(context, spec.items[1], spec.family);
  // No pass converts the Colorants of a space below this one.
  const below = { ...context, colorants: false };
  const alternate = visitSpace(child(below), spec.items[2]);
  const tint = deref(context, spec.items[3]);
  if (tint === undefined) {
    return invalid(`${spec.family} tint transform is missing`);
  }
  const colorants = context.colorants && spec.family === 'DeviceN' ? colorantSpaces(below, spec.items[4], visitSpace) : [];
  return { kind: spec.family === 'Separation' ? 'separation' : 'deviceN', names, alternate, tint, ...(colorants.length === 0 ? null : { colorants }) };
};

const resolve: Resolver = (context, value) => {
  if (context.depth > MAX_SPACE_DEPTH) {
    throw new ResourceLimitError('color-space-depth', `colour-space resource nesting exceeds ${String(MAX_SPACE_DEPTH)} levels`);
  }
  const found = deref(context, value);
  if (found?.kind === 'name') {
    return named(context, found.bytes, resolve);
  }
  const bare = bareSpace(found, item => deref(context, item));
  // Only an operand or the value of an entry names a resource, so the name in an array is that of a family.
  if (bare?.kind === 'name' && isDeviceName(bare.bytes)) {
    return named({ ...context, operand: false }, bare.bytes, resolve);
  }
  if (found?.kind !== 'array') {
    return invalid('colour space is not a name or array');
  }
  const family = deref(context, found.items[0]);
  if (family?.kind !== 'name') {
    return invalid('colour-space family is not a name');
  }
  const text = new TextDecoder('latin1').decode(family.bytes);
  if (text === 'ICCBased') {
    return icc(context, found.items[1]);
  }
  if (text === 'CalRGB' || text === 'CalGray') {
    return calibrated(context, text, found.items[1]);
  }
  if (text === 'Indexed' || text === 'I') {
    return indexed(context, found.items, resolve);
  }
  if (text === 'Separation' || text === 'DeviceN') {
    return special(context, { items: found.items, family: text }, resolve);
  }
  if (text === 'Pattern') {
    return found.items[1] === undefined ? { kind: 'pattern' } : { kind: 'pattern', underlying: resolve(child(context), found.items[1]) };
  }
  if (text === 'Lab') {
    return { kind: 'untouched' };
  }
  return invalid(`unsupported colour space ${text}`);
};

/** Resolves a content, image or shading colour space against the current resource dictionary. */
export const resolveSourceSpace = (
  document: LoadedDocument,
  value: PdfDirectObject,
  config: {
    readonly resources: PdfDictionaryEntries;
    readonly sourceRgbProfile: IccProfile;
    readonly options?: SourceSpaceOptions | undefined;
    /** Whether `value` is the operand of cs or CS, which abbreviates no device space (ISO 32000-1:2008, 8.6.8, Table 74). */
    readonly operand?: boolean;
    /** Whether to resolve the Colorants of a DeviceN space too, which converting the space as a definition reads and converting colours in it does not. */
    readonly colorants?: boolean;
    readonly cache?: SpaceCache | undefined;
    /** Looks up the objects the space names; the document's own lookup when absent. */
    readonly lookUp?: ((value: PdfDirectObject | undefined) => PdfObject | undefined) | undefined;
  },
): SourceSpace =>
  resolve(
    {
      document,
      resources: config.resources,
      fallback: config.sourceRgbProfile,
      options: config.options ?? {},
      depth: 0,
      allowDefault: true,
      operand: config.operand ?? false,
      colorants: config.colorants ?? false,
      cache: config.cache,
      lookUp: config.lookUp,
    },
    value,
  );

/**
 * The colour space `value` written so that it takes no ColorSpace resource by its name but in the definitions it holds: a name that is one of `resources` as what that names, and an Indexed space over such a name as one over what that names.
 * A value whose names cannot be followed is given as it is.
 */
export const writtenOut = (
  value: PdfDirectObject,
  place: { readonly resources: PdfDictionaryEntries; readonly lookUp: (value: PdfDirectObject | undefined) => PdfObject | undefined },
  depth = 0,
): PdfDirectObject => {
  const found = place.lookUp(value);
  if (found?.kind === 'name') {
    const spaces = place.lookUp(place.resources.get(COLOR_SPACE));
    const followed = depth < MAX_SPACE_DEPTH && !NAMED_FAMILIES.has(latin1(found.bytes));
    const named = spaces?.kind === 'dictionary' && followed ? spaces.entries.get(found.bytes) : undefined;
    return named === undefined ? value : writtenOut(named, place, depth + 1);
  }
  const [family, base, ...rest] = found?.kind === 'array' ? found.items : [];
  const holder = place.lookUp(family);
  if (base === undefined || holder?.kind !== 'name' || !['Indexed', 'I'].includes(latin1(holder.bytes))) {
    return value;
  }
  return pdfArray([pdfName('Indexed'), writtenOut(base, place, depth + 1), ...rest]);
};

const bytesKey = (bytes: Uint8Array): string => [...bytes].map(byte => byte.toString(16).padStart(2, '0')).join('');

// ISO 32000-1:2008, 8.6.6.3: "The colour table data shall be m × (hival + 1) bytes long", and conversion reads only those bytes of an RGB or gray lookup and none of any other, so bytes past them do not tell spaces apart; whether there are any does, because conversion refuses a lookup of another length.
const lookupKey = ({ base, hival, lookup }: Extract<SourceSpace, { kind: 'indexed' }>): string =>
  `${String(lookup.length)}:${bytesKey(lookup.subarray(0, lookupChannels(base) * (hival + 1)))}`;

const computeSpaceKey = (space: SourceSpace, cache: SpaceCache | undefined): string => {
  if (space.kind === 'rgb' || space.kind === 'gray') {
    const { source } = space;
    return `${space.kind}:${source.kind === 'icc' ? bytesKey(source.profile.identity) : JSON.stringify(source)}`;
  }
  if (space.kind === 'indexed') {
    return `indexed:${spaceKey(space.base, cache)}:${String(space.hival)}:${lookupKey(space)}`;
  }
  if (space.kind === 'separation' || space.kind === 'deviceN') {
    const colorants = (space.colorants ?? []).map(colorant => `${bytesKey(colorant.name)}=${spaceKey(colorant.space, cache)}`);
    return `${space.kind}:${space.names.map(name => bytesKey(name)).join(',')}:${spaceKey(space.alternate, cache)}${colorants.length === 0 ? '' : `<${colorants.join(',')}>`}`;
  }
  if (space.kind === 'pattern') {
    return `pattern:${space.underlying === undefined ? '' : spaceKey(space.underlying, cache)}`;
  }
  return space.kind;
};

/** Text that two resolved spaces share exactly when converting content colours, inline images and Indexed lookups in them gives the same result, and, for spaces resolved with their Colorants, those too; a key computed once is kept in `cache`. */
export const spaceKey = (space: SourceSpace, cache?: SpaceCache): string => {
  const known = cache?.keys.get(space);
  if (known !== undefined) {
    return known;
  }
  const key = computeSpaceKey(space, cache);
  cache?.keys.set(space, key);
  return key;
};
