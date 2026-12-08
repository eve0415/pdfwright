import type { ColorSpaceUse } from '../../content/interpreter.ts';
import type { FontSource } from '../../font/fontValues.ts';
import type { PdfObject } from '../../object/pdfObject.ts';

import { unreadable } from '../../content/unreadable.ts';
import { dictionaryOf, latin1, numberOf } from '../../font/fontValues.ts';
import { nameIs } from '../../object/nameBytes.ts';
import { pdfName } from '../../object/pdfObject.ts';

/** The most colorant names renderPage's `omitColorants` may hold. */
export const MAX_OMITTED_COLORANTS = 256;

/** The most bytes a colorant name `omitColorants` holds may have: ISO 32000-1:2008, C.2, Table C.1 limits a name to 127 bytes, so a longer one names no colorant. */
export const MAX_COLORANT_NAME_BYTES = 127;

// How deep the walk follows Indexed bases and Separation and DeviceN alternates, as the colour resolver nests spaces.
const MAX_SPACE_DEPTH = 32;

const PATTERN_TYPE = pdfName('PatternType').bytes;
const PAINT_TYPE = pdfName('PaintType').bytes;
const SHADING = pdfName('Shading').bytes;
const COLOR_SPACE = pdfName('ColorSpace').bytes;

/** What the named colorants do to a Separation or DeviceN space: leave it out whole, leave out some of its components, whose indices `named` gives, or leave it untouched. */
export type Omission = { readonly kind: 'whole' } | { readonly kind: 'partly'; readonly named: ReadonlyArray<number> } | { readonly kind: 'untouched' };

const WHOLE: Omission = { kind: 'whole' };
const UNTOUCHED: Omission = { kind: 'untouched' };

// What a Separation or DeviceN space's colorant names decide: what the named colorants do to it, and whether the resolver reads its alternate, which it does not for Separation None or All or a DeviceN space of None components alone; `refused` where the names are not names, as the resolver refuses them.
type Verdict = { readonly omission: Omission; readonly readsAlternate: boolean } | 'refused';

// Whether a colour space is left out whole, as `walk` found it, and how many levels below the space the walk followed to find it, so that a space reached again deeper is not taken as decided past the depth the walk may follow.
interface Walked {
  readonly leftOut: boolean;
  readonly levels: number;
}

const NOT_LEFT_OUT: Walked = { leftOut: false, levels: 0 };
const LEFT_OUT: Walked = { leftOut: true, levels: 0 };

/**
 * The colorants one renderPage call leaves out, by their names' bytes, and the one rule that decides from a Separation or DeviceN space's colorant names whether the space is left out whole, in part or not at all (`classify`), which both the colour resolver (`omission`) and the decision of each paint (`useLeftOut`) apply.
 * A name is compared with the named colorants by its bytes, exactly; a name longer than 127 bytes is rejected by its length before any byte of it is compared.
 */
export class OmittedColorants {
  private readonly names: ReadonlySet<string>;
  private readonly objects: FontSource['objects'];
  // Whether each colour space object a paint names, and each base and alternate below it, is left out whole, held weakly, as `walk` found it at the document's object revision then.
  private decided = new WeakMap<PdfObject, Walked>();
  // What each DeviceN space's array of component names decides, held weakly, at the same revision, so that names that several spaces share, or that a space built again reads again, are classified once.
  private verdicts = new WeakMap<PdfObject, Verdict>();
  private revision: number;

  /** `names` holds the colorant names' bytes, each at most 127 bytes; `document` gives the objects the spaces of paints are read from. */
  constructor(names: ReadonlyArray<Uint8Array>, document: FontSource) {
    this.names = new Set(names.map(name => latin1(name)));
    this.objects = document.objects;
    this.revision = document.objects.objectRevision;
  }

  /** Whether a colorant name, its bytes, is one of the named colorants. */
  named(name: Uint8Array): boolean {
    return name.length <= MAX_COLORANT_NAME_BYTES && this.names.has(latin1(name));
  }

  /**
   * What the named colorants do to a space of `family` whose colorant names, as the resolver read them, are `names`, a Separation space's name or a DeviceN space's array, all of them names; `colorants` gives their bytes, and is called only where a DeviceN space's array is not classified yet, since what an array decides is kept as the decision of each paint keeps it.
   */
  omission(family: 'Separation' | 'DeviceN', names: PdfObject, colorants: () => ReadonlyArray<Uint8Array>): Omission {
    if (family === 'Separation') {
      return this.classify(family, colorants());
    }
    this.refresh();
    const known = this.verdicts.get(names);
    if (known !== undefined && known !== 'refused') {
      return known.omission;
    }
    const bytes = colorants();
    const omission = this.classify(family, bytes);
    this.verdicts.set(names, { omission, readsAlternate: !bytes.every(colorant => nameIs(colorant, 'None')) });
    return omission;
  }

  /**
   * What the named colorants do to a space of `family` whose colorant names are `colorants`, each as its bytes.
   * A Separation space is left out whole when its colorant is named, All included, and never when it is None, which already paints nothing (ISO 32000-1:2008, 8.6.6.4).
   * A DeviceN space's components other than None are counted, and one named All, which 8.6.6.5 forbids in a DeviceN space, is never named: the space is untouched when none of them is named, left out whole when every one is, and otherwise left out in part.
   */
  private classify(family: 'Separation' | 'DeviceN', colorants: ReadonlyArray<Uint8Array>): Omission {
    if (family === 'Separation') {
      const [colorant] = colorants;
      return colorant !== undefined && !nameIs(colorant, 'None') && this.named(colorant) ? WHOLE : UNTOUCHED;
    }
    let counted = 0;
    const named: Array<number> = [];
    for (const [index, colorant] of colorants.entries()) {
      if (nameIs(colorant, 'None')) {
        continue;
      }
      counted++;
      if (!nameIs(colorant, 'All') && this.named(colorant)) {
        named.push(index);
      }
    }
    if (named.length === 0) {
      return UNTOUCHED;
    }
    return named.length === counted ? WHOLE : { kind: 'partly', named };
  }

  /**
   * Whether the part of a paint that paints in `use` is left out whole, decided from the space's objects alone, before anything of the paint is drawn, resolved or warned of.
   * For a Pattern space it is the space the pattern paints in that decides: `painted`, the use the paint lists for it, an uncoloured tiling pattern's underlying colour or a shading pattern's shading's ColorSpace, and nothing when the paint lists none, as for a coloured tiling pattern; `unlisted` reads it from the pattern, for a colour the paint does not list, as a d1 glyph's fill colour.
   */
  useLeftOut(use: ColorSpaceUse, painted: ColorSpaceUse | undefined | 'unlisted'): boolean {
    const { space } = use;
    const family = space?.kind === 'array' ? space.items[0] : space;
    if (family?.kind !== 'name' || !nameIs(family.bytes, 'Pattern')) {
      return this.spaceLeftOut(space);
    }
    if (painted !== 'unlisted') {
      return painted !== undefined && this.spaceLeftOut(painted.space);
    }
    try {
      return this.patternLeftOut(use);
    } catch (error: unknown) {
      if (!unreadable(error)) {
        throw error;
      }
      return false;
    }
  }

  // The space a pattern chosen in a Pattern space paints in decides: an uncoloured tiling pattern's underlying space, the Pattern space's second item (ISO 32000-1:2008, 8.7.3.3), and a shading pattern's shading's ColorSpace (8.7.4.1); a coloured tiling pattern is drawn in a flat grey, in no colorant.
  private patternLeftOut(use: ColorSpaceUse): boolean {
    const dictionary = dictionaryOf(use.pattern?.value);
    const type = numberOf(this.objects.deref(dictionary?.get(PATTERN_TYPE)));
    if (type === 1) {
      return (
        numberOf(this.objects.deref(dictionary?.get(PAINT_TYPE))) === 2 &&
        use.space?.kind === 'array' &&
        this.spaceLeftOut(this.objects.deref(use.space.items[1]))
      );
    }
    if (type === 2) {
      const shading = dictionaryOf(this.objects.deref(dictionary?.get(SHADING)));
      return this.spaceLeftOut(this.objects.deref(shading?.get(COLOR_SPACE)));
    }
    return false;
  }

  /**
   * Whether a colour space, as a paint names it, is left out whole: a Separation or DeviceN space that `classify` leaves out whole, an Indexed space whose base is left out, and a Separation or DeviceN space that is not left out but whose alternate is, which 8.6.6.4 and 8.6.6.5 forbid. Names are read in the order the colour resolver reads them, so that a space the resolver gives up on, or paints nothing in without its alternate, such as Separation None or All, is never left out for its alternate.
   * Only the objects the resolver would read are read; one that cannot be read, or a nesting past 32 levels, leaves the space as not left out, so that drawing it meets and reports what it meets. The answer is kept for each space object at each level of the walk, and what each DeviceN space's component names decide for each array of them, held weakly, until the document's objects are edited, so that a space named again costs one lookup and a base, an alternate or names that many spaces share are read once.
   */
  spaceLeftOut(space: PdfObject | undefined): boolean {
    if (space?.kind !== 'array') {
      return false;
    }
    this.refresh();
    try {
      return this.walk(space, 0)?.leftOut ?? false;
    } catch (error: unknown) {
      if (!unreadable(error)) {
        throw error;
      }
      this.decided.set(space, NOT_LEFT_OUT);
      return false;
    }
  }

  // Drops what was kept once the document's objects are edited.
  private refresh(): void {
    if (this.objects.objectRevision !== this.revision) {
      this.revision = this.objects.objectRevision;
      this.decided = new WeakMap();
      this.verdicts = new WeakMap();
    }
  }

  // Whether `space`, reached `depth` levels below the space a paint names, is left out whole, or undefined where the walk would follow more than 32 levels to decide it; a kept answer is used where the levels it followed fit below `depth`, so that it is the answer the walk would find.
  private walk(space: PdfObject | undefined, depth: number): Walked | undefined {
    if (space?.kind !== 'array') {
      return NOT_LEFT_OUT;
    }
    if (depth > MAX_SPACE_DEPTH) {
      return undefined;
    }
    const known = this.decided.get(space);
    if (known !== undefined && depth + known.levels <= MAX_SPACE_DEPTH) {
      return known;
    }
    const walked = this.step(space, depth);
    if (walked !== undefined) {
      this.decided.set(space, walked);
    }
    return walked;
  }

  private step(space: Extract<PdfObject, { kind: 'array' }>, depth: number): Walked | undefined {
    const family = this.read(space.items[0]);
    if (family?.kind !== 'name') {
      return NOT_LEFT_OUT;
    }
    // ISO 32000-1:2008, 8.6.6.3: [/Indexed base hival lookup].
    if (nameIs(family.bytes, 'Indexed')) {
      return below(this.walk(this.read(space.items[1]), depth + 1));
    }
    const separation = nameIs(family.bytes, 'Separation');
    if (!separation && !nameIs(family.bytes, 'DeviceN')) {
      return NOT_LEFT_OUT;
    }
    const verdict = this.verdict(separation, this.read(space.items[1]));
    if (verdict === 'refused') {
      return NOT_LEFT_OUT;
    }
    if (verdict.omission.kind === 'whole') {
      return LEFT_OUT;
    }
    // The resolver paints Separation None and All, and a DeviceN space of None components alone, without reading the alternate.
    if (!verdict.readsAlternate) {
      return NOT_LEFT_OUT;
    }
    return below(this.walk(this.read(space.items[2]), depth + 1));
  }

  // What a Separation space's colorant or a DeviceN space's components decide, a DeviceN space's kept for its array of names.
  private verdict(separation: boolean, names: PdfObject | undefined): Verdict {
    if (separation) {
      if (names?.kind !== 'name') {
        return 'refused';
      }
      return { omission: this.classify('Separation', [names.bytes]), readsAlternate: !nameIs(names.bytes, 'None') && !nameIs(names.bytes, 'All') };
    }
    if (names?.kind !== 'array' || names.items.length === 0) {
      return 'refused';
    }
    const known = this.verdicts.get(names);
    if (known !== undefined) {
      return known;
    }
    const colorants: Array<Uint8Array> = [];
    let verdict: Verdict | undefined;
    for (const item of names.items) {
      const name = this.read(item);
      if (name?.kind !== 'name') {
        verdict = 'refused';
        break;
      }
      colorants.push(name.bytes);
    }
    verdict ??= { omission: this.classify('DeviceN', colorants), readsAlternate: !colorants.every(colorant => nameIs(colorant, 'None')) };
    this.verdicts.set(names, verdict);
    return verdict;
  }

  private read(value: PdfObject | undefined): PdfObject | undefined {
    const object = value?.kind === 'reference' ? this.objects.deref(value) : value;
    return object?.kind === 'null' ? undefined : object;
  }
}

// A space's answer as the space above it, an Indexed space over it or a space whose alternate it is, takes it, one level further from what decided it.
const below = (walked: Walked | undefined): Walked | undefined => (walked === undefined ? undefined : { leftOut: walked.leftOut, levels: walked.levels + 1 });
