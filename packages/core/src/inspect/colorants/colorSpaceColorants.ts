import type { InspectWarning } from '../../content/inspectWarning.ts';
import type { ObjectResolver } from '../../document/loadedPage.ts';
import type { PdfDictionaryEntries } from '../../object/pdfDictionaryEntries.ts';
import type { PdfObject, PdfReference } from '../../object/pdfObject.ts';

import { unreadable } from '../../content/unreadable.ts';
import { dictionaryOf, latin1, numberOf } from '../../font/fontValues.ts';
import { md5 } from '../../hash/md5.ts';
import { pdfName } from '../../object/pdfObject.ts';

const SUBTYPE = pdfName('Subtype').bytes;
const PROCESS = pdfName('Process').bytes;
const COMPONENTS = pdfName('Components').bytes;
const COLORANTS = pdfName('Colorants').bytes;

// Nested spaces (an Indexed base, a Pattern base, a DeviceN colorant's Separation) are followed this deep, which ends cycles through references.
const MAX_DEPTH = 8;

/** What a colorant is: a spot colorant, a process colorant, or one of the special names All and None of ISO 32000-1:2008, 8.6.6.4. */
export type ColorantKind = 'spot' | 'process' | 'all' | 'none';

/** An alternate space a colorant is defined with, so that one colorant defined two ways can be found. */
export interface AlternateSummary {
  /** The alternate space's family name, such as DeviceCMYK or ICCBased. */
  readonly family: string;
  /** Equal for two definitions whose alternate spaces and tint transforms are equal in value, references resolved and stream data compared. */
  readonly definition: string;
}

/** A colorant a colour space names. */
export interface SpaceColorant {
  readonly name: Uint8Array;
  readonly kind: ColorantKind;
  /** False for a colorant the Colorants dictionary of a DeviceN space's attributes lists without it being a component of the space; in an NChannel space, the entry for a colorant the space's own Process dictionary names is ignored. */
  readonly component: boolean;
  /** The alternate of the Separation space that defines the colorant alone: the space itself, or its entry in the Colorants dictionary of a DeviceN space's attributes, whatever their Subtype, except an entry an NChannel space's own Process dictionary names, which is ignored; undefined where there is no such space, and for an entry that is not a Separation space for the colorant it is the key of. */
  readonly alternate: AlternateSummary | undefined;
}

export interface SpaceColorants {
  readonly colorants: ReadonlyArray<SpaceColorant>;
  readonly warnings: ReadonlyArray<InspectWarning>;
}

// 8.6.6.4 describes a Separation space for "individual colour components of a device colour space for a subtractive device" without reserving names; these are taken as process colorants, the names 8.6.6.5 reserves for NChannel spaces.
const PROCESS_NAMES = new Set(['Cyan', 'Magenta', 'Yellow', 'Black']);

const hex = (bytes: Uint8Array): string => [...bytes].map(byte => byte.toString(16).padStart(2, '0')).join('');

const numberText = (object: PdfObject): string => String(numberOf(object) ?? 0);

const entriesText = (entries: PdfDictionaryEntries, item: (value: PdfObject) => string): string => {
  const pairs = [...entries.entries()].map(([key, value]) => `${hex(key)}=${item(value)}`);
  return `<<${pairs.toSorted().join(' ')}>>`;
};

// A text form of a value that is equal for equal values: references resolved, dictionary keys sorted, stream data digested.
const canonical = (resolver: ObjectResolver, value: PdfObject | undefined, depth: number): string => {
  const item = (inner: PdfObject): string => canonical(resolver, inner, depth + 1);
  const object = value?.kind === 'reference' ? resolver.deref(value) : value;
  if (object === undefined || depth > MAX_DEPTH) {
    return '?';
  }
  if (object.kind === 'name' || object.kind === 'string' || object.kind === 'invalid') {
    return `${object.kind}:${hex(object.bytes)}`;
  }
  if (object.kind === 'integer' || object.kind === 'real') {
    return `n:${numberText(object)}`;
  }
  if (object.kind === 'boolean') {
    return String(object.value);
  }
  if (object.kind === 'array') {
    return `[${object.items.map(item).join(' ')}]`;
  }
  if (object.kind === 'dictionary') {
    return entriesText(object.entries, item);
  }
  if (object.kind === 'stream') {
    return `${entriesText(object.dictionary, item)}stream:${hex(md5(object.data))}`;
  }
  return object.kind;
};

/** A Colorants dictionary, and what finds what has been read of it again: the indirect object that holds it, itself or as the attributes dictionary, so that a copy parsed again after the parsed-object cache drops it is the same dictionary; otherwise the dictionary read. */
interface ColorantDictionary {
  readonly entries: PdfDictionaryEntries;
  readonly key: string | PdfDictionaryEntries;
}

// What the attributes dictionary of a DeviceN space says about its colorants.
interface DeviceNAttributes {
  /** The names an NChannel space's Process dictionary gives its process components; empty for any other Subtype. */
  readonly process: ReadonlySet<string>;
  /** The Colorants dictionary, whatever the Subtype. */
  readonly colorants: ColorantDictionary | undefined;
}

const referenceText = ({ objectNumber, generation }: PdfReference): string => `${String(objectNumber)} ${String(generation)} R`;

const latin1Bytes = (text: string): Uint8Array => Uint8Array.from(text, character => character.codePointAt(0) ?? 0);

/** What has been read of one Colorants dictionary, by colorant name. */
export interface ColorantDictionaryState {
  /** The alternate of each entry summarised so far; undefined for an entry that is not a Separation space for the colorant it is the key of. */
  readonly alternates: Map<string, AlternateSummary | undefined>;
  /** The entries not yet listed as a colorant that is not a component of its space, with their names as bytes. */
  readonly pending: Map<string, Uint8Array>;
}

/**
 * The Colorants dictionaries of DeviceN spaces read so far, shared by reads of several colour spaces.
 * Each entry's alternate is summarised once, and each entry is listed once as a colorant that is not a component, by the first space read that neither has it as a component nor, in an NChannel space, names it in its Process dictionary; spaces that share a dictionary then cost what it holds once, not once for each space.
 */
export class ColorantDictionaries {
  private readonly states = new Map<string | PdfDictionaryEntries, ColorantDictionaryState>();

  state({ entries, key }: ColorantDictionary): ColorantDictionaryState {
    let state = this.states.get(key);
    if (state === undefined) {
      state = { alternates: new Map(), pending: new Map([...entries.entries()].map(([name]) => [latin1(name), name])) };
      this.states.set(key, state);
    }
    return state;
  }
}

class Reader {
  private readonly resolver: ObjectResolver;
  private readonly dictionaries: ColorantDictionaries;
  readonly colorants: Array<SpaceColorant> = [];
  readonly warnings: Array<InspectWarning> = [];

  constructor(resolver: ObjectResolver, dictionaries: ColorantDictionaries) {
    this.resolver = resolver;
    this.dictionaries = dictionaries;
  }

  // An object that cannot be read is reported and read as absent, so that the rest of the space is still read.
  private deref(value: PdfObject | undefined): PdfObject | undefined {
    try {
      return value?.kind === 'reference' ? this.resolver.deref(value) : value;
    } catch (error: unknown) {
      if (!unreadable(error)) {
        throw error;
      }
      this.unreadable(`an object of a colour space cannot be read: ${error.message}`);
      return undefined;
    }
  }

  private unreadable(detail: string): void {
    this.warnings.push({ code: 'colorspace-unreadable', detail });
  }

  alternate(space: PdfObject | undefined, tint: PdfObject | undefined): AlternateSummary {
    const resolved = this.deref(space);
    const family = resolved?.kind === 'array' ? this.deref(resolved.items[0]) : resolved;
    let text = 'unreadable';
    try {
      text = canonical(this.resolver, space, 0) + canonical(this.resolver, tint, 0);
    } catch (error: unknown) {
      if (!unreadable(error)) {
        throw error;
      }
      this.unreadable(`the alternate space or tint transform of a colorant cannot be read: ${error.message}`);
    }
    return { family: family?.kind === 'name' ? latin1(family.bytes) : 'unknown', definition: hex(md5(latin1Bytes(text))) };
  }

  read(value: PdfObject | undefined, depth: number): void {
    const space = this.deref(value);
    if (space?.kind !== 'array' || depth > MAX_DEPTH) {
      return;
    }
    const [familyValue, first, second, third, fourth] = space.items;
    const family = this.deref(familyValue);
    const familyName = family?.kind === 'name' ? latin1(family.bytes) : undefined;
    if (familyName === 'Separation') {
      this.separation(this.deref(first), () => this.alternate(second, third), true);
    } else if (familyName === 'DeviceN') {
      this.deviceN(this.deref(first), { alternate: second, tint: third, attributes: fourth });
    }
    // 8.6.6.3: an Indexed space's base may be "(PDF 1.3) a Separation or DeviceN space"; 8.7.3.3: an uncoloured pattern paints in the Pattern space's underlying space.
    else if (familyName === 'Indexed' || familyName === 'Pattern') {
      this.read(first, depth + 1);
    }
  }

  // 8.6.6.4: "The special colorant name All shall refer collectively to all colorants available on an output device"; "The special colorant name None shall not produce any visible output".
  separation(name: PdfObject | undefined, alternate: () => AlternateSummary | undefined, component: boolean): void {
    if (name?.kind !== 'name') {
      this.unreadable('the colorant of a Separation space is not a name');
      return;
    }
    const text = latin1(name.bytes);
    let kind: ColorantKind = 'spot';
    if (text === 'All') {
      kind = 'all';
    } else if (text === 'None') {
      kind = 'none';
    } else if (PROCESS_NAMES.has(text)) {
      kind = 'process';
    }
    this.colorants.push({ name: name.bytes, kind, component, alternate: alternate() });
  }

  // Table 71: a Colorants dictionary may be present whatever the Subtype, and is required for an NChannel space with spot colorants; 8.6.6.5 gives the process rules "For colour spaces that have a value of NChannel for the Subtype entry".
  private attributes(attributes: PdfObject | undefined): DeviceNAttributes {
    const dictionary = dictionaryOf(this.deref(attributes));
    const subtype = this.deref(dictionary?.get(SUBTYPE));
    const names = new Set<string>();
    if (subtype?.kind === 'name' && latin1(subtype.bytes) === 'NChannel') {
      const process = dictionaryOf(this.deref(dictionary?.get(PROCESS)));
      const components = this.deref(process?.get(COMPONENTS));
      for (const item of components?.kind === 'array' ? components.items : []) {
        const component = this.deref(item);
        if (component?.kind === 'name') {
          names.add(latin1(component.bytes));
        }
      }
    }
    const value = dictionary?.get(COLORANTS);
    const entries = dictionaryOf(this.deref(value));
    if (entries === undefined) {
      return { process: names, colorants: undefined };
    }
    let key: string | PdfDictionaryEntries = entries;
    if (value?.kind === 'reference') {
      key = referenceText(value);
    } else if (attributes?.kind === 'reference') {
      key = `${referenceText(attributes)} Colorants`;
    }
    return { process: names, colorants: { entries, key } };
  }

  // 8.6.6.5: "The special name All, used by Separation colour spaces, shall not be used"; a None component "shall never be painted on the page"; for NChannel spaces, "Any component not specified in the process dictionary shall be considered to be a spot colorant" and "The reserved names Cyan, Magenta, Yellow, and Black shall always be considered to be process colours".
  deviceN(
    names: PdfObject | undefined,
    { attributes }: { alternate: PdfObject | undefined; tint: PdfObject | undefined; attributes: PdfObject | undefined },
  ): void {
    if (names?.kind !== 'array') {
      this.unreadable('the names of a DeviceN space are not an array');
      return;
    }
    const { process, colorants } = this.attributes(attributes);
    const listed = new Set<string>();
    for (const item of names.items) {
      const name = this.deref(item);
      if (name?.kind !== 'name') {
        this.unreadable('a component of a DeviceN space is not a name');
        continue;
      }
      const text = latin1(name.bytes);
      listed.add(text);
      let kind: ColorantKind = 'spot';
      if (text === 'None') {
        kind = 'none';
      } else if (text === 'All') {
        kind = 'all';
        this.warnings.push({ code: 'devicen-all', detail: 'a DeviceN space names the colorant All' });
      } else if (PROCESS_NAMES.has(text) || process.has(text)) {
        kind = 'process';
      }
      // 8.6.6.5: a definition of a process colorant in the colorants dictionary "shall be ignored if the colorant is also present in the process dictionary".
      const alternate = process.has(text) ? undefined : this.colorantAlternate(colorants, name.bytes);
      this.colorants.push({ name: name.bytes, kind, component: true, alternate });
    }
    // Table 71, Colorants: "This dictionary may also include additional colorants not used by this colour space"; an entry the Process dictionary lists is ignored as above.
    if (colorants === undefined) {
      return;
    }
    const { pending } = this.dictionaries.state(colorants);
    for (const [text, key] of pending) {
      if (listed.has(text) || process.has(text)) {
        continue;
      }
      pending.delete(text);
      this.separation({ kind: 'name', bytes: key }, () => this.colorantAlternate(colorants, key), false);
    }
  }

  // Table 71, Colorants: each value is "an array defining a Separation colour space for that colorant", and "The key shall match the colorant name given in that colour space"; any other value defines nothing and is reported.
  private colorantAlternate(colorants: ColorantDictionary | undefined, name: Uint8Array): AlternateSummary | undefined {
    if (colorants === undefined) {
      return undefined;
    }
    const { alternates } = this.dictionaries.state(colorants);
    const text = latin1(name);
    if (alternates.has(text)) {
      return alternates.get(text);
    }
    const separation = this.deref(colorants.entries.get(name));
    const [family, colorant, alternate, tint] = separation?.kind === 'array' ? separation.items : [];
    const familyName = this.deref(family);
    const colorantName = this.deref(colorant);
    let summary: AlternateSummary | undefined;
    if (familyName?.kind === 'name' && latin1(familyName.bytes) === 'Separation' && colorantName?.kind === 'name' && latin1(colorantName.bytes) === text) {
      summary = this.alternate(alternate, tint);
    } else if (separation !== undefined && separation.kind !== 'null') {
      this.unreadable('an entry of the Colorants dictionary of a DeviceN space is not a Separation space for its colorant');
    }
    alternates.set(text, summary);
    return summary;
  }
}

/**
 * The colorants a colour space names (ISO 32000-1:2008, 8.6.6): a Separation space's colorant, a DeviceN space's components and the colorants its attributes' Colorants dictionary lists, and those of an Indexed or Pattern space's base.
 * Device, CIE-based and ICC-based spaces name none. The space is a value as a resource dictionary or an operand holds it, resolved; names stay bytes.
 * With `dictionaries` shared between calls, a Colorants dictionary entry already listed as a colorant that is not a component is not listed again, and a warning about an entry already read is not repeated.
 */
export const colorSpaceColorants = (
  resolver: ObjectResolver,
  space: PdfObject | undefined,
  dictionaries: ColorantDictionaries = new ColorantDictionaries(),
): SpaceColorants => {
  const reader = new Reader(resolver, dictionaries);
  reader.read(space, 0);
  return { colorants: reader.colorants, warnings: reader.warnings };
};
