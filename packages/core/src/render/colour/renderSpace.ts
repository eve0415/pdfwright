import type { Converter, SampleRowConverter } from './rowConverter.ts';

import { scaledCount } from '../keptStateScale.ts';

import { rowConverter } from './rowConverter.ts';

/**
 * A colour space whose colours convert to sRGB.
 * It keeps converting with the objects it was resolved from at the document's revision then, its profiles, lookup and functions, so after an edit to the document a caller resolves the space again rather than keep it.
 */
export interface ColourConverter {
  readonly kind: 'colour';
  /** How many components a colour in the space has. */
  readonly components: number;
  /** The minimum and maximum valid value of each component, flattened. */
  readonly ranges: ReadonlyArray<number>;
  /** A colour's components, in their ranges, as 8-bit sRGB packed into one number: red × 65,536 + green × 256 + blue. */
  readonly toSrgb: (components: ReadonlyArray<number>) => number;
  /** A converter of image samples of `bitsPerComponent` bits (1, 2, 4 or 8), each already one byte and one above 2^n − 1 read as 2^n − 1, mapped onto components through `decode`, a minimum and maximum for each component (8.9.5.2), or through the default Decode of ISO 32000-1:2008, 8.9.5.2, Table 90 where it is undefined: 0 to 2^n − 1 for an Indexed space and the components' ranges otherwise; like the space, it converts with what the space was resolved from. For two to four components it keeps a direct-mapped cache of rowCacheSlots(pixels) colours, eight bytes each, `pixels` being about how many pixels the caller converts, 65,536 slots (512 KiB) when it is undefined. */
  readonly rows: (decode: ReadonlyArray<number> | undefined, bitsPerComponent: number, pixels?: number) => SampleRowConverter;
  /** Whether `rows` reads image samples as indices into an Indexed lookup, its default Decode being 0 to 2^n − 1 (ISO 32000-1:2008, 8.9.5.2, Table 90), rather than as component values in the components' ranges; it holds for an Indexed space however it is reached, named directly, as a Default space or as the Alternate of an ICCBased space whose profile is unusable. */
  readonly readsIndices: boolean;
}

/**
 * What a colour space paints: colours converted to sRGB; a Pattern space, whose paint the caller draws from the pattern, with the space an uncoloured tiling pattern is painted in (ISO 32000-1:2008, 8.6.6.2), `omitted` where the resolver's `omitColorants` leaves that space out; `none` for a Separation space whose colorant is None, which "shall never produce any visible output" (8.6.6.4), a DeviceN space of None colorants alone (8.6.6.5) and an Indexed space on either, with its components and whether its samples are indices, as a space that paints has them; `omitted` for a space whose colorants the resolver's `omitColorants` leaves out (`OmittedColorants`), with its components and whether its samples are indices; `unreadable` for a space that cannot be read, which the resolver warns of.
 */
export type RenderSpace =
  | ColourConverter
  | { readonly kind: 'pattern'; readonly underlying: ColourConverter | 'omitted' | undefined }
  | { readonly kind: 'none'; readonly components: number; readonly readsIndices: boolean }
  | { readonly kind: 'omitted'; readonly components: number; readonly readsIndices: boolean }
  | { readonly kind: 'unreadable' };

/** Whether a space is resolved with the colorants the resolver's `omitColorants` names left out, `left-out`, as a paint's space is, or drawn as without that option, `drawn`, as an image's soft mask's ColorSpace is, which is not a paint, and as a paint's space is while a soft mask's group is drawn, where ISO 32000-1:2008, 11.7.3 makes no spot colorant available and substitutes the alternate colour space. */
export type NamedColorants = 'left-out' | 'drawn';

/**
 * How a `RenderColours` converts DeviceGray, DeviceRGB and DeviceCMYK colours that no Default space replaces: `page` as the page draws them, through the output intent, the `defaultCmykProfile` option or the built-in profile; `device-luminosity` without calibration, as inside the group of a luminosity soft mask whose group colour space is a device space (ISO 32000-1:2008, 11.5.3: "with no compensation for gamma or other colour calibration"), grey g as (g, g, g), RGB as written and CMYK as ((1 − C)(1 − K), (1 − M)(1 − K), (1 − Y)(1 − K)), each component clamped to 0 to 1 first, so that the luminosity of the result is that of 11.5.3, NOTE 3's DeviceRGB and DeviceCMYK formulas.
 * A space is converted in the mode it was resolved in, whatever the mode is when its colours are converted.
 */
export type ColourMode = 'page' | 'device-luminosity';

// The colours one resolver keeps converted for paints, for all its spaces together, each keyed by its space and that space's own components, and the characters their keys hold in all, which no count of the kept spaces includes, cleared when either would be passed, at the default keptStateScaleBytes; each scales with it.
const MEMO_COLOURS = 1024;
const MEMO_KEY_CHARACTERS = 32_768;

// The colours one resolver keeps converted for paints, each by the space it was converted in and that space's own components exactly, those past them being ignored by the conversion: at most MEMO_COLOURS colours for all the resolver's spaces together, whose keys hold at most MEMO_KEY_CHARACTERS characters in all, however many components each space has, dropped all at once when either bound would be passed. A colour whose key alone passes the bound is converted each time.
export class ConvertedColours {
  private readonly bySpace = new Map<number, Map<number | string, number>>();
  private readonly maxColours: number;
  private readonly maxCharacters: number;
  private colours = 0;
  private characters = 0;
  private spaces = 0;

  constructor(keptStateScaleBytes: number) {
    this.maxColours = scaledCount(MEMO_COLOURS, keptStateScaleBytes);
    this.maxCharacters = scaledCount(MEMO_KEY_CHARACTERS, keptStateScaleBytes);
  }

  memoised(converter: Converter): (components: ReadonlyArray<number>) => number {
    const space = this.spaces++;
    const count = converter.components;
    return components => {
      const key = count === 1 ? (components[0] ?? 0) : components.slice(0, count).join(' ');
      const known = this.bySpace.get(space)?.get(key);
      if (known !== undefined) {
        return known;
      }
      const value = converter.convert(components);
      const length = typeof key === 'string' ? key.length : 0;
      if (length > this.maxCharacters) {
        return value;
      }
      if (this.colours >= this.maxColours || this.characters + length > this.maxCharacters) {
        this.bySpace.clear();
        this.colours = 0;
        this.characters = 0;
      }
      let colours = this.bySpace.get(space);
      if (colours === undefined) {
        colours = new Map();
        this.bySpace.set(space, colours);
      }
      colours.set(key, value);
      this.colours++;
      this.characters += length;
      return value;
    };
  }
}

export const colourSpace = (converter: Converter, converted: ConvertedColours): ColourConverter => ({
  kind: 'colour',
  components: converter.components,
  ranges: converter.ranges,
  toSrgb: converted.memoised(converter),
  rows: (decode, bitsPerComponent, pixels) => rowConverter(converter, decode, bitsPerComponent, pixels),
  readsIndices: converter.defaultDecode !== undefined,
});
