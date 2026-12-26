import type { InspectWarning, InspectWarningReason } from '../../content/inspectWarning.ts';
import type { PdfDictionaryEntries } from '../../object/pdfDictionaryEntries.ts';
import type { PdfObject } from '../../object/pdfObject.ts';
import type { DefinitionObjects } from './alternateDefinition.ts';

import { inspectWarning } from '../../content/inspectWarning.ts';
import { ResourceLimitError } from '../../error/resourceLimitError.ts';
import { unreadable } from '../../error/unreadable.ts';
import { holdsName, LongNameKeys } from '../../object/longNameKeys.ts';
import { dictionaryOf, latin1, nameEquals } from '../../object/objectValues.ts';
import { pdfName } from '../../object/pdfObject.ts';
import { chargeItems } from '../../operation/itemWork.ts';
import { currentMeter } from '../../operation/operation.ts';

import { alternateDefinition, writtenDefinition } from './alternateDefinition.ts';

const SUBTYPE = pdfName('Subtype').bytes;
const PROCESS = pdfName('Process').bytes;
const COMPONENTS = pdfName('Components').bytes;
const COLORANTS = pdfName('Colorants').bytes;

// Nested spaces (an Indexed base, a Pattern base, a DeviceN colorant's Separation) are followed this deep, which ends cycles through references.
const MAX_DEPTH = 8;

// A colour space is read again whenever its object is parsed again, which parses its Colorants dictionary again, so the entries of one dictionary can be read once for each operation.
const MAX_COLORANTS_ENTRIES = 65_536;

// The entries of one Colorants dictionary, walked once for all the colour spaces that share it.
interface ColorantsView {
  /** Each entry whose value is not a direct null, by the key its budget's `names` gives its name. */
  readonly entries: Map<string, ColorantsEntry>;
  /** The keys of the entries not yet visited as extra colorants, in dictionary order; each is listed at most once. */
  readonly unlisted: Set<string>;
}

// An entry is resolved and summarised when a space first needs it, and then kept.
interface ColorantsEntry {
  readonly key: Uint8Array;
  readonly value: PdfObject;
  /** The value resolved, once it has been read; its separation is undefined when it cannot be read. */
  resolved: { readonly separation: PdfObject | undefined } | undefined;
  alternate: AlternateSummary | undefined;
}

/** What one page has read of Colorants dictionaries, whichever colour spaces hold them: the count of entries read, which fails once it passes 65,536, and each dictionary read. */
export interface ColorantsBudget {
  entries: number;
  readonly views: WeakMap<PdfDictionaryEntries, ColorantsView>;
  /** The keys of the names the page's DeviceN spaces hold. */
  readonly names: LongNameKeys;
}

/** What a colorant is: a spot colorant, a process colorant, or one of the special names All and None of ISO 32000-1:2008, 8.6.6.4. */
export type ColorantKind = 'spot' | 'process' | 'all' | 'none';

/** An alternate space a colorant is defined with, so that one colorant defined two ways can be found. */
export interface AlternateSummary {
  /** The alternate space's family name, such as DeviceCMYK or ICCBased. */
  readonly family: string;
  /** Equal for two definitions whose alternate spaces and tint transforms are equal in value, references resolved and stream data compared as it is encoded. Where one cannot be read, refers to itself or nests more than 64 levels deep, which a `colorspace-unreadable` warning reports, it is equal only for two written alike. */
  readonly definition: string;
}

/** A colorant a colour space names. */
export interface SpaceColorant {
  readonly name: Uint8Array;
  readonly kind: ColorantKind;
  /** False for a colorant the Colorants dictionary of a DeviceN space's attributes lists without it being a component of the space, except one an NChannel space's own Process dictionary names, which is not listed. */
  readonly component: boolean;
  /** The alternate of the Separation space that defines the colorant alone: the space itself, or its entry in the Colorants dictionary of a DeviceN space's attributes, whatever their Subtype. */
  readonly alternate: AlternateSummary | undefined;
}

export interface SpaceColorants {
  readonly colorants: ReadonlyArray<SpaceColorant>;
  readonly warnings: ReadonlyArray<InspectWarning>;
}

/** The names of the process colorants: ISO 32000-1:2008, 8.6.6.4 describes a Separation space for "individual colour components of a device colour space for a subtractive device" without reserving names; these are taken as process colorants, the names 8.6.6.5 reserves for NChannel spaces. */
export const PROCESS_NAMES: ReadonlySet<string> = new Set(['Cyan', 'Magenta', 'Yellow', 'Black']);

// What the attributes dictionary of a DeviceN space says about its colorants.
interface DeviceNAttributes {
  /** The keys of the names an NChannel space's Process dictionary gives its process components; empty for any other Subtype. */
  readonly process: ReadonlySet<string>;
  /** The Colorants dictionary, whatever the Subtype. */
  readonly colorants: ColorantsView | undefined;
}

// 8.6.6.4: "The special colorant name All shall refer collectively to all colorants available on an output device"; "The special colorant name None shall not produce any visible output".
const separationKind = (text: string): ColorantKind => {
  if (text === 'All') {
    return 'all';
  }
  if (text === 'None') {
    return 'none';
  }
  return holdsName(PROCESS_NAMES, text) ? 'process' : 'spot';
};

// The text of a name, charged its bytes: any number of spaces and items can refer to one name, and each page reads the spaces it shares with others again (CWE-770). Every colorant's name is read here, so the charge also bounds what is made of its bytes later, such as the key its uses are kept by.
const chargedText = (name: Uint8Array): string => {
  currentMeter().charge(name.length);
  return latin1(name);
};

class Reader {
  private readonly resolver: DefinitionObjects;
  private readonly budget: ColorantsBudget;
  readonly colorants: Array<SpaceColorant> = [];
  readonly warnings: Array<InspectWarning> = [];

  constructor(resolver: DefinitionObjects, budget: ColorantsBudget) {
    this.resolver = resolver;
    this.budget = budget;
  }

  // An object that cannot be read is reported and read as absent, so that the rest of the space is still read.
  private deref(value: PdfObject | undefined): PdfObject | undefined {
    try {
      return value?.kind === 'reference' ? this.resolver.deref(value) : value;
    } catch (error: unknown) {
      if (!unreadable(error)) {
        throw error;
      }
      this.unreadable(`an object of a colour space cannot be read: ${error.message}`, error.reason);
      return undefined;
    }
  }

  private unreadable(detail: string, reason?: InspectWarningReason): void {
    this.warnings.push(inspectWarning('colorspace-unreadable', detail, reason));
  }

  alternate(space: PdfObject | undefined, tint: PdfObject | undefined): AlternateSummary {
    const resolved = this.deref(space);
    const family = resolved?.kind === 'array' ? this.deref(resolved.items[0]) : resolved;
    let definition: string;
    try {
      definition = alternateDefinition(this.resolver, space, tint);
    } catch (error: unknown) {
      if (!unreadable(error)) {
        throw error;
      }
      this.unreadable(`the alternate space or tint transform of a colorant cannot be read: ${error.message}`, error.reason);
      definition = writtenDefinition(this.resolver, space, tint);
    }
    return { family: family?.kind === 'name' ? chargedText(family.bytes) : 'unknown', definition };
  }

  read(value: PdfObject | undefined, depth: number): void {
    const space = this.deref(value);
    if (space?.kind !== 'array' || depth > MAX_DEPTH) {
      return;
    }
    const [familyValue, first, second, third, fourth] = space.items;
    const family = this.deref(familyValue);
    if (nameEquals(family, 'Separation')) {
      this.separation(this.deref(first), { alternate: second, tint: third });
    } else if (nameEquals(family, 'DeviceN')) {
      this.deviceN(this.deref(first), { alternate: second, tint: third, attributes: this.deref(fourth) });
    }
    // 8.6.6.3: an Indexed space's base may be "(PDF 1.3) a Separation or DeviceN space"; 8.7.3.3: an uncoloured pattern paints in the Pattern space's underlying space.
    else if (nameEquals(family, 'Indexed') || nameEquals(family, 'Pattern')) {
      this.read(first, depth + 1);
    }
  }

  separation(name: PdfObject | undefined, { alternate, tint }: { alternate: PdfObject | undefined; tint: PdfObject | undefined }): void {
    if (name?.kind !== 'name') {
      this.unreadable('the colorant of a Separation space is not a name');
      return;
    }
    this.colorants.push({ name: name.bytes, kind: separationKind(chargedText(name.bytes)), component: true, alternate: this.alternate(alternate, tint) });
  }

  // Table 71: a Colorants dictionary may be present whatever the Subtype, and is required for an NChannel space with spot colorants; 8.6.6.5 gives the process rules "For colour spaces that have a value of NChannel for the Subtype entry".
  private attributes(attributes: PdfObject | undefined): DeviceNAttributes {
    const dictionary = dictionaryOf(attributes);
    const subtype = this.deref(dictionary?.get(SUBTYPE));
    const names = new Set<string>();
    if (nameEquals(subtype, 'NChannel')) {
      const process = dictionaryOf(this.deref(dictionary?.get(PROCESS)));
      const components = this.deref(process?.get(COMPONENTS));
      const items = components?.kind === 'array' ? components.items : [];
      chargeItems(items.length);
      for (const item of items) {
        const component = this.deref(item);
        if (component?.kind === 'name') {
          names.add(this.budget.names.keyOf(chargedText(component.bytes)));
        }
      }
    }
    // Table 71: Colorants is a dictionary, so a stream there lists nothing.
    const colorants = this.deref(dictionary?.get(COLORANTS));
    return { process: names, colorants: colorants?.kind === 'dictionary' ? this.view(colorants.entries) : undefined };
  }

  // Each entry counts against the page's budget once for each time its dictionary is parsed, however many spaces share the dictionary or name the entry.
  private view(colorants: PdfDictionaryEntries): ColorantsView {
    const known = this.budget.views.get(colorants);
    if (known !== undefined) {
      return known;
    }
    chargeItems(Math.min(colorants.size, MAX_COLORANTS_ENTRIES));
    const view: ColorantsView = { entries: new Map(), unlisted: new Set() };
    for (const [key, value] of colorants.entries()) {
      if (++this.budget.entries > MAX_COLORANTS_ENTRIES) {
        throw new ResourceLimitError('colorants-entries', `the page's colour spaces read more than ${String(MAX_COLORANTS_ENTRIES)} Colorants entries`);
      }
      const text = this.budget.names.keyOf(chargedText(key));
      view.entries.set(text, { key, value, resolved: undefined, alternate: undefined });
      view.unlisted.add(text);
    }
    this.budget.views.set(colorants, view);
    return view;
  }

  private separationOf(entry: ColorantsEntry): PdfObject | undefined {
    entry.resolved ??= { separation: this.deref(entry.value) };
    return entry.resolved.separation;
  }

  // Table 71, Colorants: each value is "an array defining a Separation colour space for that colorant".
  private entryAlternate(entry: ColorantsEntry): AlternateSummary {
    if (entry.alternate === undefined) {
      const separation = this.separationOf(entry);
      const [alternate, tint] = separation?.kind === 'array' ? separation.items.slice(2) : [];
      entry.alternate = this.alternate(alternate, tint);
    }
    return entry.alternate;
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
    chargeItems(names.items.length);
    for (const item of names.items) {
      const name = this.deref(item);
      if (name?.kind !== 'name') {
        this.unreadable('a component of a DeviceN space is not a name');
        continue;
      }
      const text = this.budget.names.keyOf(chargedText(name.bytes));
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
      const entry = colorants?.entries.get(text);
      const separation = entry === undefined ? undefined : this.separationOf(entry);
      this.colorants.push({
        name: name.bytes,
        kind,
        component: true,
        alternate: entry !== undefined && separation?.kind === 'array' ? this.entryAlternate(entry) : undefined,
      });
    }
    if (colorants === undefined) {
      return;
    }
    // Table 71, Colorants: "This dictionary may also include additional colorants not used by this colour space"; 8.6.6.5: a definition of a process colorant in the colorants dictionary "shall be ignored if the colorant is also present in the process dictionary".
    // An entry visited for one space that shares the dictionary is not visited again, so a space visits only the entries that every earlier space named as a component or a process colorant.
    for (const text of colorants.unlisted) {
      const entry = colorants.entries.get(text);
      if (entry === undefined || listed.has(text) || process.has(text)) {
        continue;
      }
      colorants.unlisted.delete(text);
      // 7.3.7: an entry whose value is null "shall be treated the same as if the entry does not exist", and 7.3.10 reads a reference to an undefined object as one to the null object.
      if (this.separationOf(entry)?.kind !== 'null') {
        this.colorants.push({ name: entry.key, kind: separationKind(text), component: false, alternate: this.entryAlternate(entry) });
      }
    }
  }
}

/**
 * The colorants a colour space names (ISO 32000-1:2008, 8.6.6): a Separation space's colorant, a DeviceN space's components and the colorants its attributes' Colorants dictionary lists, and those of an Indexed or Pattern space's base.
 * Device, CIE-based and ICC-based spaces name none. The space is a value as a resource dictionary or an operand holds it, resolved; names stay bytes.
 * The entries of a Colorants dictionary are counted in `budget` once for each parsed copy of the dictionary, and reading throws ResourceLimitError once the count passes 65,536. An extra colorant a dictionary lists is listed once for each `budget`, for the first space read that does not name it as a component or a process colorant.
 */
export const colorSpaceColorants = (
  resolver: DefinitionObjects,
  space: PdfObject | undefined,
  budget: ColorantsBudget = { entries: 0, views: new WeakMap(), names: new LongNameKeys() },
): SpaceColorants => {
  const reader = new Reader(resolver, budget);
  reader.read(space, 0);
  return { colorants: reader.colorants, warnings: reader.warnings };
};
