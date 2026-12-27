import type { DocumentInternals } from '../document/documentInternals.ts';
import type { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import type { PdfDirectObject, PdfObject } from '../object/pdfObject.ts';
import type { SpaceComponents } from '../parse/inlineImageData.ts';

import { DEVICE_COMPONENTS } from '../document/color.ts';
import { isUnreadableObject } from '../document/unreadableObject.ts';
import { decodedData } from '../filter/readStream.ts';
import { dictionaryOf, latin1, numberOf, presentValue } from '../object/objectValues.ts';
import { pdfName } from '../object/pdfObject.ts';
import { currentMeter } from '../operation/operation.ts';

/** Reads a value, following a reference; undefined for a value that is absent or cannot be read, which the caller reports. */
export type ObjectReader = (value: PdfObject | undefined) => PdfObject | undefined;

const COLOR_SPACE = pdfName('ColorSpace').bytes;
const RANGE = pdfName('Range').bytes;
const COMPONENT_COUNT = pdfName('N').bytes;

// ISO 32000-1:2008, 8.6.5.6: DefaultGray, DefaultRGB and DefaultCMYK correspond to DeviceGray, DeviceRGB and DeviceCMYK.
const DEFAULT_SPACES: ReadonlyMap<string, Uint8Array> = new Map([
  ['DeviceGray', pdfName('DefaultGray').bytes],
  ['DeviceRGB', pdfName('DefaultRGB').bytes],
  ['DeviceCMYK', pdfName('DefaultCMYK').bytes],
]);

const UNIT_COMPONENTS: ReadonlyMap<string, number> = new Map([...Object.entries(DEVICE_COMPONENTS), ['CalGray', 1], ['CalRGB', 3], ['Separation', 1]]);

// The most components a space of any family but DeviceN has.
const MAX_FIXED_COMPONENTS = 4;

// 8.6.5.4, Table 65: a Lab space's Range for a* and b* defaults to [-100 100 -100 100].
const LAB_RANGE: ReadonlyArray<number> = [-100, 100, -100, 100];

// ISO 32000-1:2008, 8.6.3, Table 62: no family name is longer than DeviceGray, DeviceCMYK and Separation.
const LONGEST_FAMILY = 10;

/** The family name of a colour space: the name itself, or the first element of an array; undefined for anything else, a name longer than any family's included, whose text is never built, since each operation in a space can ask for its family (CWE-770). */
export const colorSpaceFamily = (read: ObjectReader, space: PdfObject | undefined): string | undefined => {
  const family = space?.kind === 'array' ? read(space.items[0]) : space;
  return family?.kind === 'name' && family.bytes.length <= LONGEST_FAMILY ? latin1(family.bytes) : undefined;
};

/** Whether a colour space is written without parameters: as its family's name, or as an array of that name alone (ISO 32000-1:2008, 8.6.3). A device space is one, so that a Default space replaces either spelling of it. */
export const withoutParameters = (space: PdfObject | undefined): boolean => space?.kind === 'name' || (space?.kind === 'array' && space.items.length === 1);

const parameter = (read: ObjectReader, space: PdfObject | undefined, index: number): PdfObject | undefined =>
  space?.kind === 'array' ? read(space.items[index]) : undefined;

// The numbers of an array of `length` items; undefined, none of its items read, for one of another length, which can be as long as a file makes it.
const numbers = (read: ObjectReader, value: PdfObject | undefined, length: number): Array<number> | undefined => {
  const array = read(value);
  if (array?.kind !== 'array' || array.items.length !== length) {
    return undefined;
  }
  const values = array.items.map(item => numberOf(read(item)));
  return values.every(item => item !== undefined) ? values : undefined;
};

/**
 * The minimum and maximum of each component of a colour space, flattened: 0 and 1 for device, CalGray, CalRGB, Separation and DeviceN components (ISO 32000-1:2008, 8.6.4); 0 to 100 for L* and the Range of a* and b* in a Lab space (Table 65); an ICCBased space's Range, 0 to 1 by default (Table 66); 0 to hival for an Indexed space (8.6.6.3).
 * Undefined for a Pattern space, which has no components of its own, and for a space that cannot be read.
 * A DeviceN space has as many components as it has names, so a caller asks `componentCount` first and reads the ranges only for a colour of that many components.
 */
export const componentRanges = (read: ObjectReader, space: PdfObject | undefined): ReadonlyArray<number> | undefined => {
  const family = colorSpaceFamily(read, space);
  if (family === undefined) {
    return undefined;
  }
  const count = UNIT_COMPONENTS.get(family);
  if (count !== undefined) {
    return Array.from({ length: count * 2 }, (_, index) => index % 2);
  }
  if (family === 'DeviceN') {
    const names = parameter(read, space, 1);
    return names?.kind === 'array' && names.items.length > 0 ? names.items.flatMap(() => [0, 1]) : undefined;
  }
  if (family === 'Lab') {
    const range = numbers(read, dictionaryOf(parameter(read, space, 1))?.get(RANGE), LAB_RANGE.length);
    return [0, 100, ...(range ?? LAB_RANGE)];
  }
  if (family === 'ICCBased') {
    const stream = parameter(read, space, 1);
    const dictionary = stream?.kind === 'stream' ? stream.dictionary : undefined;
    const components = numberOf(read(dictionary?.get(COMPONENT_COUNT)));
    if (components !== 1 && components !== 3 && components !== 4) {
      return undefined;
    }
    return numbers(read, dictionary?.get(RANGE), components * 2) ?? Array.from({ length: components * 2 }, (_, index) => index % 2);
  }
  if (family === 'Indexed') {
    const hival = numberOf(parameter(read, space, 2));
    return hival !== undefined && Number.isInteger(hival) && hival >= 0 ? [0, hival] : undefined;
  }
  return undefined;
};

/**
 * The number of components `componentRanges` gives a colour space, read without its Range or a Lab space's dictionary, which bound the components' values and not their count: 3 for Lab (ISO 32000-1:2008, 8.6.5.4, Table 65) and N for ICCBased (8.6.5.5, Table 66).
 * Undefined where `componentRanges` is.
 */
export const componentCount = (read: ObjectReader, space: PdfObject | undefined): number | undefined => {
  const family = colorSpaceFamily(read, space);
  if (family === undefined) {
    return undefined;
  }
  const count = UNIT_COMPONENTS.get(family);
  if (count !== undefined) {
    return count;
  }
  if (family === 'DeviceN') {
    const names = parameter(read, space, 1);
    return names?.kind === 'array' && names.items.length > 0 ? names.items.length : undefined;
  }
  if (family === 'Lab') {
    return 3;
  }
  if (family === 'ICCBased') {
    const stream = parameter(read, space, 1);
    const components = numberOf(read(stream?.kind === 'stream' ? stream.dictionary.get(COMPONENT_COUNT) : undefined));
    return components === 1 || components === 3 || components === 4 ? components : undefined;
  }
  if (family === 'Indexed') {
    const hival = numberOf(parameter(read, space, 2));
    return hival !== undefined && Number.isInteger(hival) && hival >= 0 ? 1 : undefined;
  }
  return undefined;
};

/**
 * The number of components of a colour space an inline image gives without describing it, a name being that of a space in the ColorSpace subdictionary of the resources (ISO 32000-1:2008, 8.9.7); undefined for one that cannot be read.
 * `resources` gives the resources of the content, and is asked at each such space only.
 */
export const inlineSpaceComponents = (
  deref: (value: PdfDirectObject | undefined) => PdfObject | undefined,
  resources: () => PdfDictionaryEntries | undefined,
): SpaceComponents => {
  const read: ObjectReader = value => (value?.kind === 'stream' ? value : deref(value));
  return space => {
    try {
      return componentCount(read, read(space.kind === 'name' ? dictionaryOf(read(resources()?.get(COLOR_SPACE)))?.get(space.bytes) : space));
    } catch (error: unknown) {
      if (isUnreadableObject(error)) {
        return undefined;
      }
      throw error;
    }
  };
};

/**
 * How many components a space that paints process colorants alone has: a device, CIE-based or ICCBased space, or the one an Indexed space is based on, whose colours a device paints in its process colorants (ISO 32000-1:2008, 8.6.3, 8.6.6.3).
 * Undefined for a Separation, DeviceN or Pattern space, which can paint spot colorants, and for a space that cannot be read.
 */
export const processComponents = (read: ObjectReader, space: PdfObject | undefined): number | undefined => {
  const base = colorSpaceFamily(read, space) === 'Indexed' ? parameter(read, space, 1) : space;
  const family = colorSpaceFamily(read, base);
  return family === 'Separation' || family === 'DeviceN' || family === 'Indexed' ? undefined : componentCount(read, base);
};

/**
 * Default colour spaces (ISO 32000-1:2008, 8.6.5.6): "When a device colour space is selected, the ColorSpace subdictionary of the current resource dictionary … is checked for the presence of an entry designating a corresponding default colour space", whose value "shall be used as the colour space for the operation currently being performed".
 * A space comes back as given when nothing replaces it, so a caller tells a substitution by comparing; a space made by replacing part of another is made once for each space and resource dictionary, so that callers keying by the space see one object.
 */
export class DefaultColorSpaces {
  private readonly read: ObjectReader;
  private readonly made = new WeakMap<PdfObject, Map<PdfDictionaryEntries | undefined, PdfObject>>();

  constructor(read: ObjectReader) {
    this.read = read;
  }

  // The value the resources give the Default space of a device family, as written there; undefined for another space or none given.
  private defaultOf(space: PdfObject | undefined, resources: PdfDictionaryEntries | undefined): PdfDirectObject | undefined {
    if (!withoutParameters(space) || resources === undefined) {
      return undefined;
    }
    const key = DEFAULT_SPACES.get(colorSpaceFamily(this.read, space) ?? '');
    if (key === undefined) {
      return undefined;
    }
    const value = dictionaryOf(this.read(resources.get(COLOR_SPACE)))?.get(key);
    return presentValue(this.read(value)) === undefined ? undefined : value;
  }

  /** A device space replaced by its Default space; any other space unchanged. Used for a space selected on its own, such as the alternate of a Separation or DeviceN space where it is actually selected. */
  device(space: PdfObject | undefined, resources: PdfDictionaryEntries | undefined): PdfObject | undefined {
    const value = this.defaultOf(space, resources);
    return value === undefined ? space : this.read(value);
  }

  /** The space a paint in `space` uses: a device space replaced by its Default space, and likewise "The underlying colour space of a Pattern colour space" and "The base colour space of an Indexed colour space"; a Separation's or DeviceN's alternate is left to `device`, since 8.6.5.6 replaces it "only if the alternate colour space is actually selected". */
  painted(space: PdfObject | undefined, resources: PdfDictionaryEntries | undefined): PdfObject | undefined {
    if (space?.kind !== 'array' || withoutParameters(space)) {
      return this.device(space, resources);
    }
    let byResources = this.made.get(space);
    const known = byResources?.get(resources);
    if (known !== undefined) {
      return known;
    }
    // Both families keep the space they are based on second: [/Indexed base hival lookup] (8.6.6.3) and [/Pattern underlying] (8.6.6.2).
    const family = colorSpaceFamily(this.read, space);
    const value = family === 'Indexed' || family === 'Pattern' ? this.defaultOf(this.read(space.items[1]), resources) : undefined;
    const substituted: PdfObject = value === undefined ? space : { kind: 'array', items: space.items.with(1, value) };
    if (byResources === undefined) {
      byResources = new Map();
      this.made.set(space, byResources);
    }
    byResources.set(resources, substituted);
    return substituted;
  }
}

/** The colour tables of Indexed colour spaces, each read once. */
export class IndexedPalettes {
  private readonly document: DocumentInternals;
  private readonly read: ObjectReader;
  private readonly tables = new WeakMap<PdfObject, Uint8Array | undefined>();
  /** Whether a lookup that is a string, not a stream, has been read. */
  readString = false;

  constructor(document: DocumentInternals, read: ObjectReader) {
    this.document = document;
    this.read = read;
  }

  // 8.6.6.3: lookup "may be either a stream or (PDF 1.2) a byte string".
  private table(space: PdfObject & { kind: 'array' }): Uint8Array | undefined {
    if (this.tables.has(space)) {
      return this.tables.get(space);
    }
    const lookup = this.read(space.items[3]);
    let bytes: Uint8Array | undefined;
    if (lookup?.kind === 'string') {
      bytes = lookup.bytes;
      this.readString = true;
    } else if (lookup?.kind === 'stream') {
      const data = decodedData(this.document, lookup);
      bytes = typeof data === 'string' ? undefined : data;
    }
    this.tables.set(space, bytes);
    return bytes;
  }

  /**
   * The colour an index selects in an Indexed space, in its base space (ISO 32000-1:2008, 8.6.6.3): each byte of the entry "shall be scaled to the range of the corresponding colour component in the base colour space; that is, 0 corresponds to the minimum value in the range for that component, and 255 corresponds to the maximum".
   * 8.6.6.3: "If the value is a real number, it shall be rounded to the nearest integer; if it is outside the range 0 to hival, it shall be adjusted to the nearest value within that range". Ghostscript 10.05.1, MuPDF 1.25.1 and Poppler 25.03 all round a half up and paint entry 0 below 0 down to -1.49, and so does this; past hival, and from -1.5 down, where it truncates the index plus 0.5 toward 0, Poppler paints black where the others paint the last or the first entry, so such an index, and one below -1, gives undefined rather than a colour one of them does not paint.
   * Also undefined for another space, a hival past 255 or written as a real, which 8.6.6.3 forbids, and a table too short for hival or that cannot be read.
   */
  lookup(space: PdfObject | undefined, value: number): ReadonlyArray<number> | undefined {
    if (space?.kind !== 'array' || colorSpaceFamily(this.read, space) !== 'Indexed') {
      return undefined;
    }
    const [, hival] = componentRanges(this.read, space) ?? [];
    // 8.6.6.3: hival "shall be an integer"; Poppler 25.03 refuses a real one.
    const written = this.read(space.items[2]);
    const base = this.read(space.items[1]);
    const width = componentCount(this.read, base);
    const index = Math.max(0, Math.floor(value + 0.5));
    if (hival === undefined || written?.kind !== 'integer' || hival > 255 || width === undefined || !Number.isFinite(value) || index > hival || value < -1) {
      return undefined;
    }
    const table = this.table(space);
    // 8.6.6.3: the lookup holds "m × (hival + 1)" bytes; Poppler 25.03 refuses a shorter one and paints black.
    if (table === undefined || table.length < (hival + 1) * width) {
      return undefined;
    }
    // Only a DeviceN base has more components than this, one for each colorant it names, which the operator that gives the index is not charged for.
    if (width > MAX_FIXED_COMPONENTS) {
      currentMeter().charge(width);
    }
    const ranges = componentRanges(this.read, base) ?? [];
    return Array.from({ length: width }, (_, component) => {
      const minimum = ranges[component * 2] ?? 0;
      const maximum = ranges[component * 2 + 1] ?? 1;
      return minimum + ((table[index * width + component] ?? 0) / 255) * (maximum - minimum);
    });
  }
}
