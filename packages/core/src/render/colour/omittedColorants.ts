import type { ColorSpaceUse } from '../../content/interpreter.ts';
import type { FontSource } from '../../font/fontValues.ts';
import type { PdfDictionaryEntries, PdfObject } from '../../object/pdfObject.ts';

import { MAX_SPACE_DEPTH } from '../../colorConvert/sourceSpace.ts';
import { nameIs } from '../../object/nameBytes.ts';
import { dictionaryOf, latin1, numberOf } from '../../object/objectValues.ts';
import { pdfName } from '../../object/pdfObject.ts';

/** The most colorant names renderPage's `omitColorants` may hold. */
export const MAX_OMITTED_COLORANTS = 256;

/** ISO 32000-1:2008, C.2, Table C.1 limits a name to 127 bytes: the renderer reads a longer one as no colorant and no colour space family, and `omitColorants` holds none. */
export const MAX_NAME_BYTES = 127;

const PATTERN_TYPE = pdfName('PatternType').bytes;
const PAINT_TYPE = pdfName('PaintType').bytes;
const SHADING = pdfName('Shading').bytes;
const COLOR_SPACE = pdfName('ColorSpace').bytes;

/** What the named colorants do to a Separation or DeviceN space: leave it out whole, leave out some of its components, whose indices `named` gives, or leave it untouched. */
export type Omission = { readonly kind: 'whole' } | { readonly kind: 'partly'; readonly named: ReadonlyArray<number> } | { readonly kind: 'untouched' };

const WHOLE: Omission = { kind: 'whole' };
const UNTOUCHED: Omission = { kind: 'untouched' };

// A value as it is written, or undefined for a reference, which only parsing could give, and for null.
const inHand = (value: PdfObject | undefined): PdfObject | undefined => (value?.kind === 'reference' || value?.kind === 'null' ? undefined : value);

// The entries of a pattern or shading, a dictionary or a stream.
const entriesOf = (value: PdfObject | undefined): PdfDictionaryEntries | undefined => (value?.kind === 'stream' ? value.dictionary : dictionaryOf(value));

/**
 * The colorants one renderPage call leaves out, by their names' bytes, and the one rule that decides from a Separation or DeviceN space's colorant names whether the space is left out whole, in part or not at all (`classify`).
 * The colour resolver applies it to the names it reads as it resolves a space (`omission`); `paintLeftOut` applies it to what a paint event already holds, before the paint is drawn, without reading any object.
 * A name is compared with the named colorants by its bytes, exactly; a name longer than 127 bytes is rejected by its length before any byte of it is compared.
 */
export class OmittedColorants {
  private readonly names: ReadonlySet<string>;
  private readonly objects: FontSource['objects'];
  // What each array of DeviceN component names decides, held weakly, as the resolver read the names at the document's object revision then, so that names several spaces share, or that a space built again reads again, are classified once.
  private verdicts = new WeakMap<PdfObject, Omission>();
  private revision: number;
  // Whether each colour space object a paint names, as it is written, is left out whole, held weakly; a parsed object is never changed in place, so an answer stays true for its object.
  private readonly settled = new WeakMap<PdfObject, boolean>();
  // The same for each underlying space of a Pattern space an uncoloured tiling pattern paints in, read from the pattern, one level below the space the paint names.
  private readonly settledBelow = new WeakMap<PdfObject, boolean>();

  /** `names` holds the colorant names' bytes, each at most 127 bytes; `document` gives the objects whose revision the resolver's names are read at. */
  constructor(names: ReadonlyArray<Uint8Array>, document: FontSource) {
    this.names = new Set(names.map(name => latin1(name)));
    this.objects = document.objects;
    this.revision = document.objects.objectRevision;
  }

  /** Whether a colorant name, its bytes, is one of the named colorants. */
  named(name: Uint8Array): boolean {
    return name.length <= MAX_NAME_BYTES && this.names.has(latin1(name));
  }

  /**
   * What the named colorants do to a space of `family` whose colorant names, as the resolver read them, are `names`, a Separation space's name or a DeviceN space's array, all of them names; `colorants` gives their bytes, and is called only where a DeviceN space's array is not classified yet at the document's object revision.
   */
  omission(family: 'Separation' | 'DeviceN', names: PdfObject, colorants: () => ReadonlyArray<Uint8Array>): Omission {
    if (family === 'Separation') {
      return this.classify(family, colorants());
    }
    if (this.objects.objectRevision !== this.revision) {
      this.revision = this.objects.objectRevision;
      this.verdicts = new WeakMap();
    }
    const known = this.verdicts.get(names);
    if (known !== undefined) {
      return known;
    }
    const omission = this.classify(family, colorants());
    this.verdicts.set(names, omission);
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
   * Whether the part of a paint that paints in `use` is left out whole, decided from what the paint event holds alone, before anything of the paint is drawn, resolved or warned of: it reads no object, so it charges nothing and cannot fail, and anything it would have to read, an indirect object, answers false, leaving the paint to be decided where its colour space is resolved.
   * The space decides by `classify` from its family and colorant names, or an Indexed space's base's; an alternate space, a tint transform, a lookup and a DeviceN attributes dictionary are never looked at.
   * For a Pattern space it is the space the pattern paints in that decides: `painted`, the use the paint lists for it, an uncoloured tiling pattern's underlying colour or a shading pattern's shading's ColorSpace, and nothing when the paint lists none, as for a coloured tiling pattern; `unlisted` reads it from the pattern, its PatternType and PaintType, or its Shading's ColorSpace, for a colour the paint does not list, as a d1 glyph's fill colour.
   */
  paintLeftOut(use: ColorSpaceUse, painted: ColorSpaceUse | undefined | 'unlisted'): boolean {
    const { space } = use;
    const family = space?.kind === 'array' ? inHand(space.items[0]) : space;
    if (family?.kind !== 'name' || !nameIs(family.bytes, 'Pattern')) {
      return this.spaceLeftOut(space);
    }
    if (painted !== 'unlisted') {
      return this.spaceLeftOut(painted?.space, numberOf(inHand(entriesOf(inHand(use.pattern?.value))?.get(PATTERN_TYPE))) === 2 ? 0 : 1);
    }
    const pattern = entriesOf(inHand(use.pattern?.value));
    const type = numberOf(inHand(pattern?.get(PATTERN_TYPE)));
    // ISO 32000-1:2008, 8.7.3.3: an uncoloured tiling pattern paints in the Pattern space's underlying space; 8.7.4.1: a shading pattern in its shading's ColorSpace; a coloured tiling pattern paints in no colorant of its own, its cell's paints each decided on their own.
    if (type === 1) {
      return numberOf(inHand(pattern?.get(PAINT_TYPE))) === 2 && space?.kind === 'array' && this.spaceLeftOut(inHand(space.items[1]), 1);
    }
    if (type === 2) {
      const shading = entriesOf(inHand(pattern?.get(SHADING)));
      return this.spaceLeftOut(inHand(shading?.get(COLOR_SPACE)));
    }
    return false;
  }

  // Whether a space a paint names, or, at `depth` 1, the underlying space of the Pattern space it names, is left out whole, kept for its object.
  private spaceLeftOut(space: PdfObject | undefined, depth: 0 | 1 = 0): boolean {
    if (space?.kind !== 'array') {
      return false;
    }
    const settled = depth === 0 ? this.settled : this.settledBelow;
    let leftOut = settled.get(space);
    if (leftOut === undefined) {
      leftOut = this.leftOutAt(space, depth);
      settled.set(space, leftOut);
    }
    return leftOut;
  }

  // Whether `space`, `depth` levels below the space a paint names, as the resolver counts them, is left out whole: a Separation or DeviceN space whose names, as they are written, `classify` leaves out whole, and an Indexed space whose base is (ISO 32000-1:2008, 8.6.6.3, and 8.9.7, Table 94, for the abbreviation I).
  private leftOutAt(space: PdfObject | undefined, depth: number): boolean {
    // The decision follows Indexed bases no deeper than the colour resolver nests spaces, so that a space it refuses for its depth is never decided here.
    if (space?.kind !== 'array' || depth > MAX_SPACE_DEPTH) {
      return false;
    }
    const family = inHand(space.items[0]);
    if (family?.kind !== 'name') {
      return false;
    }
    if (nameIs(family.bytes, 'Indexed') || nameIs(family.bytes, 'I')) {
      return this.leftOutAt(inHand(space.items[1]), depth + 1);
    }
    const names = inHand(space.items[1]);
    if (nameIs(family.bytes, 'Separation')) {
      return names?.kind === 'name' && this.classify('Separation', [names.bytes]).kind === 'whole';
    }
    if (!nameIs(family.bytes, 'DeviceN') || names?.kind !== 'array' || names.items.length === 0) {
      return false;
    }
    const colorants: Array<Uint8Array> = [];
    for (const item of names.items) {
      if (item.kind !== 'name') {
        return false;
      }
      colorants.push(item.bytes);
    }
    return this.classify('DeviceN', colorants).kind === 'whole';
  }
}
