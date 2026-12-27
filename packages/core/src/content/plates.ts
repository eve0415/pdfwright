import type { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import type { PdfObject } from '../object/pdfObject.ts';
import type { RevisedObjects } from '../operation/itemWork.ts';
import type { ObjectReader } from './defaultColorSpace.ts';
import type { ColorSpaceUse, PlateGroup } from './graphicsState.ts';

import { latin1 } from '../object/objectValues.ts';
import { chargeItems } from '../operation/itemWork.ts';

import { colorSpaceFamily, DefaultColorSpaces, processComponents } from './defaultColorSpace.ts';

/** A set of printing plates as the bits of a 32-bit integer: one for each process plate, one for each of the first MAX_SPOTS spot colorants an interpretation meets, and one for all the others together. */
export type PlateSet = number;

/** The plates of cyan, magenta, yellow and black. */
export const PROCESS_PLATES: PlateSet = 0b1111;
/** Every plate a page can be printed on, and THE_PAGE. */
export const ALL_PLATES: PlateSet = -1;
/** Counted among the plates of a set for the page itself: every fill that marks the page takes it, so that what puts ink on no plate and changes none is hidden under any fill. */
export const THE_PAGE: PlateSet = 1 << 31;

const NO_PLATES: PlateSet = 0;
const BLACK_PLATE: PlateSet = 0b1000;
// The plates of the spot colorants that have no bit of their own.
const OTHER_PLATES: PlateSet = 0b1_0000;
const FIRST_SPOT_BIT = 5;
// One for each bit after the last of these and before THE_PAGE.
const MAX_SPOTS = 26;
// Annex C, Table C.1: a name has at most 127 bytes; a longer one is given no bit, so that the names kept are bounded (CWE-770).
const MAX_NAME_BYTES = 127;

// 8.6.6.4: None "shall not produce any visible output", and All refers "to all colorants available on an output device".
const NAMED_PLATES: ReadonlyMap<string, PlateSet> = new Map([
  ['Cyan', 0b0001],
  ['Magenta', 0b0010],
  ['Yellow', 0b0100],
  ['Black', BLACK_PLATE],
  ['None', NO_PLATES],
  ['All', ALL_PLATES],
]);

/** What a paint does to the plates where it marks the page (ISO 32000-1:2008, 8.6.7; 11.7.4.5, Table 149). */
export interface PaintedPlates {
  /** The plates the paint can put ink on. */
  readonly inks: PlateSet;
  /** The plates whose earlier content the paint replaces, with ink or with none, in every renderer. */
  readonly replaces: PlateSet;
  /** The plates whose earlier content the paint changes in some renderer, those of `replaces` among them. */
  readonly changes: PlateSet;
}

/** The plates of a text-show event's glyphs, which are seen where they put ink on a plate and where they change ink below them. */
export interface TextPlates extends PaintedPlates {
  /** Whether ink below the glyphs on one plate can change others, as in a blend mode that gives ink where the text and the page have none on a plate. */
  readonly mixes: boolean;
}

/** The plates of a paint in the colour and the overprint parameters a page starts with: black in DeviceGray, not overprinting (ISO 32000-1:2008, 8.4.1, Table 52). */
export const INITIAL_PLATES: TextPlates = { inks: BLACK_PLATE, replaces: ALL_PLATES, changes: ALL_PLATES, mixes: false };

/** The plates of glyphs whose colour is not known. */
export const UNKNOWN_PLATES: TextPlates = { inks: ALL_PLATES, replaces: NO_PLATES, changes: ALL_PLATES, mixes: true };

/** The overprint flag and mode a colour is painted under, and the resources of the streams that paint it, outermost first. */
export interface PlateContext {
  readonly overprint: boolean;
  readonly mode: 0 | 1;
  readonly resourceChain: ReadonlyArray<PdfDictionaryEntries | undefined>;
}

// The plates of a colour whatever the overprint flag is: those it can put ink on, and those an overprinting paint replaces and changes under each overprint mode.
interface ColourPlates {
  readonly inks: PlateSet;
  readonly replaces: readonly [PlateSet, PlateSet];
  readonly changes: readonly [PlateSet, PlateSet];
}

// A Pattern colour, and one in a space that cannot be read.
const UNKNOWN_COLOUR: ColourPlates = { inks: ALL_PLATES, replaces: [NO_PLATES, NO_PLATES], changes: [ALL_PLATES, ALL_PLATES] };

const union = (sets: ReadonlyArray<PlateSet>): PlateSet => sets.reduce((all, set) => all | set, NO_PLATES);

// 11.3.5.2, Table 136: the modes whose result is the backdrop's colour where the source has no ink, which Multiply and ColorBurn say of white and Darken gives by keeping the darker.
const KEEPS_UNDER_NO_INK: ReadonlySet<string> = new Set(['Multiply', 'Darken', 'ColorBurn']);
// The modes whose result on a plate is the backdrop's colour where the source has that colour too, as 11.7.4.5 gives an overprinting paint on the plates it does not specify. A nonseparable mode (11.3.5.3) makes each component of all of them.
const KEEPS_UNDER_ITSELF: ReadonlySet<string> = new Set(['Darken', 'Lighten']);

/** The plates of text that puts ink on `inks`, replaces and changes the others as given, and is composited in a blend mode with what lies below it (ISO 32000-1:2008, 11.3.5; 11.7.4.5). */
export const blendedPlates = (mode: string, text: TextPlates): TextPlates => {
  if (mode === 'Normal') {
    return text;
  }
  const { inks, replaces, changes, mixes } = text;
  const changed = inks | (KEEPS_UNDER_NO_INK.has(mode) ? NO_PLATES : changes) | (KEEPS_UNDER_ITSELF.has(mode) ? NO_PLATES : ~replaces);
  return { inks, replaces: replaces & changed, changes: changed, mixes: mixes || !KEEPS_UNDER_NO_INK.has(mode) };
};

/**
 * The plates of a glyph painted in each of `paints`, as where its fill and its stroke mark the page is not told apart.
 * A glyph that puts no ink on any plate is seen where it leaves a gap in the ink below it, so the process plates it changes, or whichever others, count as those it inks; one that changes none, or that is not painted, has the page alone.
 */
export const glyphPlates = (paints: ReadonlyArray<TextPlates>): TextPlates => {
  const inks = union(paints.map(paint => paint.inks));
  const changes = union(paints.map(paint => paint.changes));
  return {
    inks: inks || changes & PROCESS_PLATES || changes || THE_PAGE,
    replaces: paints.reduce((all, { replaces }) => all & replaces, changes),
    changes,
    mixes: paints.some(paint => paint.mixes),
  };
};

export const samePlates = (one: TextPlates, other: TextPlates): boolean =>
  one.inks === other.inks && one.replaces === other.replaces && one.changes === other.changes && one.mixes === other.mixes;

/** The innermost of `group` and the groups around it that `test` accepts. */
export const innermostGroup = (group: PlateGroup | undefined, test: (group: PlateGroup) => boolean): PlateGroup | undefined => {
  let at = group;
  while (at !== undefined && !test(at)) {
    at = at.parent;
  }
  return at;
};

/** The innermost isolated group of `group` and those around it. */
export const isolatedGroup = (group: PlateGroup | undefined): PlateGroup | undefined => innermostGroup(group, ({ isolated }) => isolated);

/** The innermost group of `group` and those around it whose result is converted to other inks. */
export const convertedGroup = (group: PlateGroup | undefined): PlateGroup | undefined => innermostGroup(group, ({ converted }) => converted);

/** Whether `outer` is `group` or one of the groups around it. */
export const enclosedIn = (group: PlateGroup | undefined, outer: PlateGroup): boolean => innermostGroup(group, at => at === outer) !== undefined;

/** Reads which plates the colours of one interpretation put ink on and replace; `read` follows a reference and gives a stream as it is. */
export class PlateReader {
  private readonly objects: RevisedObjects;
  private readonly read: ObjectReader;
  private readonly defaults: DefaultColorSpaces;
  private readonly spots = new Map<string, PlateSet>();
  private readonly names = new WeakMap<PdfObject, { readonly revision: number; readonly plates: ReadonlyArray<PlateSet> }>();
  private readonly colours = new WeakMap<
    ColorSpaceUse,
    { readonly revision: number; readonly resourceChain: PlateContext['resourceChain']; readonly plates: ColourPlates }
  >();

  constructor(objects: RevisedObjects, read: ObjectReader) {
    this.objects = objects;
    this.read = read;
    this.defaults = new DefaultColorSpaces(read);
  }

  /** The plates of a paint in a colour: one that does not overprint replaces what every plate shows (8.6.7). */
  painted(use: ColorSpaceUse, { overprint, mode, resourceChain }: PlateContext): PaintedPlates {
    const { objectRevision: revision } = this.objects;
    let known = this.colours.get(use);
    if (known?.revision !== revision || known.resourceChain !== resourceChain) {
      known = { revision, resourceChain, plates: this.colour(use, resourceChain) };
      this.colours.set(use, known);
    }
    const { inks, replaces, changes } = known.plates;
    return overprint ? { inks, replaces: replaces[mode], changes: changes[mode] } : { inks, replaces: ALL_PLATES, changes: ALL_PLATES };
  }

  /** What a colour space that blends a transparency group (ISO 32000-1:2008, 11.6.6, Table 147, CS) makes of the inks painted in the group: `device` keeps them, `additive` has one or three components, and `other` is any other space, a DeviceCMYK that a Default space of one of `resources` can replace among them. */
  blendingSpace(space: PdfObject | undefined, resources: ReadonlyArray<PdfDictionaryEntries | undefined>): 'device' | 'additive' | 'other' {
    const family = colorSpaceFamily(this.read, space);
    if (family === 'DeviceCMYK') {
      return resources.every(entries => this.defaults.device(space, entries) === space) ? 'device' : 'other';
    }
    const count = family === 'Indexed' || family === 'Lab' ? undefined : processComponents(this.read, space);
    return count === 1 || count === 3 ? 'additive' : 'other';
  }

  private colour({ space, components }: ColorSpaceUse, resourceChain: PlateContext['resourceChain']): ColourPlates {
    const family = colorSpaceFamily(this.read, space);
    const count = processComponents(this.read, space);
    if (count !== undefined) {
      return this.processColour(family, count, { space, components }, resourceChain);
    }
    // 8.6.6.3: an Indexed space paints in the colours of its base; which of its colorants an index names is not read, and renderers differ on what an overprinting one replaces, which MuPDF 1.25.1 extends to every process plate.
    const indexed = family === 'Indexed';
    const base = indexed && space?.kind === 'array' ? this.read(space.items[1]) : space;
    const named = this.namedPlates(base);
    if (named === undefined) {
      return UNKNOWN_COLOUR;
    }
    const changed = union(named);
    if (indexed) {
      return { inks: changed, replaces: [NO_PLATES, NO_PLATES], changes: [changed | PROCESS_PLATES, changed | PROCESS_PLATES] };
    }
    // Table 149: a Separation or DeviceN space replaces the plates of the colorants it names, whatever their tints and the overprint mode, and no other. Renderers differ on All.
    const replaced = union(named.filter(plates => plates !== ALL_PLATES)) & ~OTHER_PLATES;
    return { inks: union(named.filter((_, index) => (components[index] ?? 1) > 0)), replaces: [replaced, replaced], changes: [changed, changed] };
  }

  // Table 149: an overprinting paint in a device, CIE-based or ICCBased space replaces every process plate, but under overprint mode 1 a DeviceCMYK component of 0 leaves its plate (8.6.7). Renderers read an ICCBased space of four components in that way or not, and both replace the plates of the components above 0; Ghostscript 10.05.1 leaves other plates under an Indexed space based on one, whose colour is not read here. A component below 0, which 8.6.8, Table 74, does not allow, is read as 0.
  private processColour(
    family: string | undefined,
    count: number,
    { space, components }: Pick<ColorSpaceUse, 'space' | 'components'>,
    resourceChain: PlateContext['resourceChain'],
  ): ColourPlates {
    const above =
      count === 4 && components.length === 4 && family !== 'Indexed'
        ? union(components.map((component, index) => (component > 0 ? 1 << index : 0)))
        : NO_PLATES;
    const replaces = [PROCESS_PLATES, count === 4 ? above : PROCESS_PLATES] as const;
    // The white of each space but Lab, whose components are not intensities, is the paper.
    const white =
      family !== 'Indexed' && family !== 'Lab' && components.length === count && components.every(component => (count === 4 ? component <= 0 : component >= 1));
    if (white && count !== 4) {
      return { inks: NO_PLATES, replaces, changes: replaces };
    }
    // 10.3.3 and 10.3.4: DeviceGray is printed in black alone, and DeviceCMYK as it stands, unless a Default space replaces them (8.6.5.6). Any other colour is converted, to inks this does not know.
    const native =
      (family === 'DeviceCMYK' || family === 'DeviceGray') &&
      components.length === count &&
      resourceChain.every(resources => this.defaults.device(space, resources) === space);
    if (!native) {
      return { inks: white ? NO_PLATES : PROCESS_PLATES, replaces, changes: [PROCESS_PLATES, PROCESS_PLATES] };
    }
    return { inks: family === 'DeviceGray' ? BLACK_PLATE : above, replaces, changes: replaces };
  }

  // The plate of each colorant a Separation or DeviceN space names, in order; undefined for another space.
  private namedPlates(space: PdfObject | undefined): ReadonlyArray<PlateSet> | undefined {
    const family = colorSpaceFamily(this.read, space);
    if (space?.kind !== 'array' || (family !== 'Separation' && family !== 'DeviceN')) {
      return undefined;
    }
    const names = this.read(space.items[1]);
    if (family === 'Separation') {
      return [this.plateOf(names)];
    }
    if (names?.kind !== 'array') {
      return undefined;
    }
    const { objectRevision: revision } = this.objects;
    const known = this.names.get(names);
    if (known?.revision === revision) {
      return known.plates;
    }
    chargeItems(names.items.length);
    const plates = names.items.map(name => this.plateOf(this.read(name)));
    this.names.set(names, { revision, plates });
    return plates;
  }

  private plateOf(name: PdfObject | undefined): PlateSet {
    if (name?.kind !== 'name' || name.bytes.length > MAX_NAME_BYTES) {
      return OTHER_PLATES;
    }
    const text = latin1(name.bytes);
    const known = NAMED_PLATES.get(text) ?? this.spots.get(text);
    if (known !== undefined) {
      return known;
    }
    if (this.spots.size === MAX_SPOTS) {
      return OTHER_PLATES;
    }
    const plate = 1 << (FIRST_SPOT_BIT + this.spots.size);
    this.spots.set(text, plate);
    return plate;
  }
}
