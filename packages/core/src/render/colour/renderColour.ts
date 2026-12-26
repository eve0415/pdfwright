import type { ColorSource, ColorTransformOptions } from '../../color/createColorTransform.ts';
import type { Counted } from '../../content/tintTransform.ts';
import type { DocumentInternals } from '../../document/documentInternals.ts';
import type { HeldCount, HeldMultiplier } from '../../error/heldCount.ts';
import type { UnsupportedFeatureError } from '../../error/unsupportedFeatureError.ts';
import type { FontSource } from '../../font/fontValues.ts';
import type { FunctionResolver, PdfFunction } from '../../function/pdfFunction.ts';
import type { IccProfile } from '../../icc/iccProfile.ts';
import type { PdfDictionaryEntries } from '../../object/pdfDictionaryEntries.ts';
import type { PdfDirectObject, PdfObject, PdfReference } from '../../object/pdfObject.ts';
import type { DecodedStream } from '../page/paintColour.ts';
import type { RenderWarningReason } from '../page/renderWarnings.ts';
import type { OmittedColorants } from './omittedColorants.ts';

import { adapt } from '../../color/calibratedSource.ts';
import { createColorTransform } from '../../color/createColorTransform.ts';
import { D50, labToXyz } from '../../color/pcs.ts';
import { destinationEvaluator } from '../../color/profilePipeline.ts';
import { srgbColorSource } from '../../color/srgbSource.ts';
import { countedObject, FAILED_EVALUATION_BYTES } from '../../content/tintTransform.ts';
import { HeldMirror, TakenCount } from '../../error/heldCount.ts';
import { InvalidArgumentError } from '../../error/invalidArgumentError.ts';
import { InvalidProfileError } from '../../error/invalidProfileError.ts';
import { ParseError } from '../../error/parseError.ts';
import { ResourceLimitError } from '../../error/resourceLimitError.ts';
import { unreadable } from '../../error/unreadable.ts';
import { isSourceRefusal } from '../../error/workBudget.ts';
import { decodedDataOrError } from '../../filter/readStream.ts';
import { pdfFunctionReader } from '../../function/pdfFunction.ts';
import { parseIccProfile } from '../../icc/iccProfile.ts';
import { colorSpaceChannels } from '../../icc/iccStructure.ts';
import { nameIs } from '../../object/nameBytes.ts';
import { dictionaryOf, latin1, numberOf } from '../../object/objectValues.ts';
import { pdfName } from '../../object/pdfObject.ts';
import { currentMeter } from '../../operation/operation.ts';
import { functionEvaluationCost } from '../functionEvaluationCost.ts';
import { DEFAULT_KEPT_STATE_SCALE_BYTES, scaledBound, scaledCount } from '../keptStateScale.ts';
import { functionStreamBytes, meteredFunctionStream, rethrowUndecodable } from '../page/paintColour.ts';
import { errorReason, quotedName } from '../page/renderWarnings.ts';

import { defaultCmykProfile } from './defaultCmykProfile.ts';

/** Something the resolver could not use as written, and what it did instead; it never throws for a damaged colour space or profile, except one whose reading passes a resource limit. */
export interface RenderColourWarning {
  /**
   * `icc-profile-unusable`: an ICCBased profile that cannot be read or used, converted through its Alternate or the device space of its component count instead.
   * `calibrated-space-unusable`: a CalGray or CalRGB space whose dictionary cannot be used, converted as the device space of its component count.
   * `default-space-unusable`: a DefaultGray, DefaultRGB or DefaultCMYK space that cannot be read or has another number of components, ignored; one refused for what it counts raises this beside its `colour-space-unreadable` warning of reason `color-space-bytes`.
   * `output-intent-unusable`: an output intent profile that cannot be read or used, ignored, including a DestOutputProfile that is present but whose object cannot be read (ISO 32000-1:2008, 14.11.5), so that the page converts as with no output intent.
   * `indexed-lookup-short`: an Indexed lookup shorter than m × (hival + 1) bytes, whose missing bytes are taken as 0.
   * `tint-transform-failed`: a tint transform that failed for a colour, which then takes the alternate space's minimum of each component.
   * `colour-space-unreadable`: a colour space that cannot be read at all, which paints nothing.
   * `colorant-not-omitted`: a DeviceN space some of whose components the resolver's `omitColorants` names, drawn with its named components as written, since a tint of 0 for them cannot be relied on to leave them out.
   */
  readonly kind:
    | 'icc-profile-unusable'
    | 'calibrated-space-unusable'
    | 'default-space-unusable'
    | 'output-intent-unusable'
    | 'indexed-lookup-short'
    | 'tint-transform-failed'
    | 'colour-space-unreadable'
    | 'colorant-not-omitted';
  readonly detail: string;
  /** The `reason` of the error behind the warning, where it carries one, as an InvalidProfileError does; `color-space-bytes` for a `colour-space-unreadable` space refused because what it read or built counts more than the 16 MiB the kept spaces may count in all. A warning that a space lacks a part carries the reason of the read of that part that failed, such as `xref-entry-offset` for an object not at its cross-reference offset or `stream-data` and `stream-filter` for a stream that cannot be decoded: the space itself, an ICCBased profile stream or its N, an Indexed hival or lookup, a CalGray, CalRGB or Lab dictionary or its WhitePoint, a Separation or DeviceN tint transform, and the output intent's DestOutputProfile (ISO 32000-1:2008, 8.6.5.2, 8.6.5.3, 8.6.5.4, 8.6.5.5, 8.6.6.3 to 8.6.6.5 and 14.11.5); a part that falls back to a default when it cannot be read, such as Gamma, Matrix or Range, lends no reason, and neither does a part of a base or alternate space, which warns of its own. */
  readonly reason?: RenderWarningReason;
}

/**
 * Converts the 8-bit samples of `pixels` pixels, each as many bytes as the space has components, to sRGB: the red, green and blue of pixel p go to bytes 4p to 4p + 2 of `output`, and byte 4p + 3 is left as it is.
 * Its own loop allocates nothing per pixel; a colour it has not converted yet goes through the space's conversion, which may, and `beforeConversion`, when given, is called before each such conversion, so that a caller can charge it first: never for one component, whose 2^n colours are converted when the converter is built, on each miss of the cache for two to four components, and for every pixel past four.
 * It converts with the objects the space was resolved from at the document's revision then, so after an edit to the document a caller resolves the space again rather than keep it.
 */
export type SampleRowConverter = (samples: Uint8Array, output: Uint8Array | Uint8ClampedArray, pixels: number, beforeConversion?: () => void) => void;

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

// A colour space's conversion before memoising: components in their ranges to packed 8-bit sRGB.
interface Converter {
  readonly components: number;
  readonly ranges: ReadonlyArray<number>;
  readonly convert: (components: ArrayLike<number>) => number;
  // An image's Decode where it gives none, for `bitsPerComponent` bits, when it is not `ranges`.
  readonly defaultDecode?: (bitsPerComponent: number) => ReadonlyArray<number>;
}

type DeviceFamily = 'DeviceGray' | 'DeviceRGB' | 'DeviceCMYK';

// Every conversion is relative colorimetric with black point compensation into sRGB2014.
const TRANSFORM_OPTIONS: ColorTransformOptions = { intent: 'relativeColorimetric', blackPointCompensation: true };

// The colours one resolver keeps converted for paints, for all its spaces together, and the characters their keys hold in all, cleared when either would be passed, at the default keptStateScaleBytes; each scales with it.
const MEMO_COLOURS = 1024;
const MEMO_KEY_CHARACTERS = 32_768;
// The resolved spaces one resolver keeps, and the bytes their conversions hold in all, before it drops them all, at the default keptStateScaleBytes; each scales with it.
const KEPT_SPACES = 256;
const KEPT_SPACE_BYTES = 16 * 1024 * 1024;
// The most slots of the direct-mapped cache of a row converter for two to four components: 65,536 keys and 65,536 colours, 512 KiB.
const ROW_CACHE_SLOTS = 65_536;
// The fewest slots of such a cache.
const MIN_ROW_CACHE_SLOTS = 64;

/** The slots of the direct-mapped cache a row converter of two to four components keeps for a caller converting about `pixels` pixels: the power of two at least twice `pixels`, from 64 to 65,536, or 65,536 when `pixels` is undefined; each slot holds eight bytes. */
export const rowCacheSlots = (pixels: number | undefined): number => {
  if (pixels === undefined || !(pixels * 2 < ROW_CACHE_SLOTS)) {
    return ROW_CACHE_SLOTS;
  }
  let slots = MIN_ROW_CACHE_SLOTS;
  while (slots < pixels * 2) {
    slots *= 2;
  }
  return slots;
};
// The warnings one resolver records, each kind and detail once.
const MAX_WARNINGS = 1024;
// ISO 32000-1:2008, C.2, Table C.1: the longest name a conforming reader need accept, which every colour space family is within, so a longer name is no family and is not kept under its name.
const MAX_NAME_BYTES = 127;
// The characters a warning's detail keeps; a family name may run to the lexer's token limit.
const DETAIL_CHARACTERS = 256;
// How deep colour spaces may nest within one another, as conversion to CMYK allows.
const MAX_SPACE_DEPTH = 32;

const COLOR_SPACE = pdfName('ColorSpace').bytes;
const ROOT = pdfName('Root').bytes;
const OUTPUT_INTENTS = pdfName('OutputIntents').bytes;
const FILTER = pdfName('Filter').bytes;
const DEST_OUTPUT_PROFILE = pdfName('DestOutputProfile').bytes;
const SUBTYPE = pdfName('S').bytes;
const N = pdfName('N').bytes;
const RANGE = pdfName('Range').bytes;
const ALTERNATE = pdfName('Alternate').bytes;
const WHITE_POINT = pdfName('WhitePoint').bytes;
const GAMMA = pdfName('Gamma').bytes;
const MATRIX = pdfName('Matrix').bytes;
const SUBTYPE_ENTRY = pdfName('Subtype').bytes;
const PROCESS = pdfName('Process').bytes;
const COMPONENTS = pdfName('Components').bytes;
const DOMAIN = pdfName('Domain').bytes;
// ISO 32000-1:2008, 8.6.6.5, Table 72: a Process dictionary's Components name the components of its ColorSpace, which has at most four.
const MAX_PROCESS_COMPONENTS = 4;

// ISO 32000-1:2008, 8.6.5.6: the Default space of each device family.
const DEFAULT_KEYS: Readonly<Record<DeviceFamily, Uint8Array>> = {
  DeviceGray: pdfName('DefaultGray').bytes,
  DeviceRGB: pdfName('DefaultRGB').bytes,
  DeviceCMYK: pdfName('DefaultCMYK').bytes,
};

// 8.6.3, Table 61: the colour space families, each written as its name; and 8.9.7, Table 94: the abbreviations an inline image may use for a family name. Each spelling with the family it names.
const FAMILY_SPELLINGS: ReadonlyArray<readonly [string, string]> = [
  ...['DeviceGray', 'DeviceRGB', 'DeviceCMYK', 'CalGray', 'CalRGB', 'Lab', 'ICCBased', 'Indexed', 'Pattern', 'Separation', 'DeviceN'].map(
    name => [name, name] as const,
  ),
  ['G', 'DeviceGray'],
  ['RGB', 'DeviceRGB'],
  ['CMYK', 'DeviceCMYK'],
  ['I', 'Indexed'],
];

// The family a name written as `bytes` names, or undefined for a name that names none, compared by length and then byte by byte, so that a name of any length is judged in at most as many steps as the longest family name has bytes for each spelling.
const familyName = (bytes: Uint8Array): string | undefined => FAMILY_SPELLINGS.find(([spelling]) => nameIs(bytes, spelling))?.[1];

const DEVICE_COMPONENTS: Readonly<Record<DeviceFamily, number>> = { DeviceGray: 1, DeviceRGB: 3, DeviceCMYK: 4 };
const deviceOf = (components: number): DeviceFamily => (components === 1 ? 'DeviceGray' : components === 3 ? 'DeviceRGB' : 'DeviceCMYK');
const profileDevice = (profile: IccProfile): DeviceFamily | undefined =>
  profile.header.colorSpace === 'Gray'
    ? 'DeviceGray'
    : profile.header.colorSpace === 'RGB'
      ? 'DeviceRGB'
      : profile.header.colorSpace === 'CMYK'
        ? 'DeviceCMYK'
        : undefined;

const unitRanges = (components: number): Array<number> => Array.from({ length: components * 2 }, (_, index) => index % 2);
const LAB_DATA_RANGES = [0, 100, -128, 127, -128, 127] as const;

// A value as a fraction of 0 to 1, NaN as 0.
const unit = (value: number): number => (value > 0 ? (value < 1 ? value : 1) : 0);
const level = (value: number): number => Math.round(unit(value) * 255);
const packed = (red: number, green: number, blue: number): number => level(red) * 65_536 + level(green) * 256 + level(blue);
const clamped = (value: number, minimum: number, maximum: number): number => (value > minimum ? (value < maximum ? value : maximum) : minimum);

// Errors that mean a profile, a colour space dictionary or a function cannot be used as written, as opposed to a limit or a missing operation, which propagate. A profile whose reading passes a limit, such as a damaged tag count over 8,192, therefore ends the conversion rather than falling back to its Alternate: a limit is not damage, and every limit ends the operation that meets it.
const unusable = (error: unknown): boolean =>
  unreadable(error) || error instanceof InvalidProfileError || (error instanceof InvalidArgumentError && !isSourceRefusal(error));

const detailOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

// The errors that make an object unreadable (`unreadable`).
type Unreadable = ParseError | UnsupportedFeatureError;
// What a read whose failure a warning reports gives: the object, undefined for a null or absent one, or the error that made it unreadable, whose reason the warning carries.
type ReadOrError = PdfObject | Unreadable | undefined;
const objectOf = (read: ReadOrError): PdfObject | undefined => (unreadable(read) ? undefined : read);
// The first of `reads` that failed, the error a warning reporting what they lack carries.
const failureOf = (...reads: ReadonlyArray<unknown>): Unreadable | undefined => reads.find(unreadable);

// The colours one resolver keeps converted for paints, each by the space it was converted in and that space's own components exactly, those past them being ignored by the conversion: at most MEMO_COLOURS colours for all the resolver's spaces together, whose keys hold at most MEMO_KEY_CHARACTERS characters in all, however many components each space has, dropped all at once when either bound would be passed. A colour whose key alone passes the bound is converted each time.
class ConvertedColours {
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

const writePixel = (output: Uint8Array | Uint8ClampedArray, offset: number, value: number): void => {
  output[offset] = (value >> 16) & 0xff;
  output[offset + 1] = (value >> 8) & 0xff;
  output[offset + 2] = value & 0xff;
};

const rowConverter = (
  converter: Converter,
  given: ReadonlyArray<number> | undefined,
  bitsPerComponent: number,
  pixels: number | undefined,
): SampleRowConverter => {
  const { components } = converter;
  const valid = [1, 2, 4, 8].includes(bitsPerComponent);
  const decode = given ?? (valid ? converter.defaultDecode?.(bitsPerComponent) : undefined) ?? converter.ranges;
  if (!valid || decode.length !== components * 2 || decode.some(value => !Number.isFinite(value))) {
    throw new InvalidArgumentError('sample rows need 1, 2, 4 or 8 bits per component and a finite minimum and maximum for each component');
  }
  // ISO 32000-1:2008, 8.9.5.2: a sample s of n bits is Dmin + s × (Dmax − Dmin) / (2^n − 1).
  const maxCode = (1 << bitsPerComponent) - 1;
  const codes = maxCode + 1;
  const values = new Float64Array(components * codes);
  for (let component = 0; component < components; component++) {
    const minimum = decode[component * 2] ?? 0;
    const maximum = decode[component * 2 + 1] ?? 0;
    for (let code = 0; code < codes; code++) {
      values[component * codes + code] = minimum + (code * (maximum - minimum)) / maxCode;
    }
  }
  const check = (samples: Uint8Array, output: Uint8Array | Uint8ClampedArray, pixels: number): void => {
    if (!Number.isSafeInteger(pixels) || pixels < 0 || pixels * components > samples.length || pixels * 4 > output.length) {
      throw new InvalidArgumentError('sample row buffers do not hold the requested pixels');
    }
  };
  const scratch = new Float64Array(components);
  if (components === 1) {
    // One component: every code converted once, into a table of 2^n colours.
    const table = new Int32Array(codes);
    for (let code = 0; code < codes; code++) {
      scratch[0] = values[code] ?? 0;
      table[code] = converter.convert(scratch);
    }
    return (samples, output, pixels) => {
      check(samples, output, pixels);
      for (let pixel = 0; pixel < pixels; pixel++) {
        writePixel(output, pixel * 4, table[Math.min(samples[pixel] ?? 0, maxCode)] ?? 0);
      }
    };
  }
  const convertPixel = (samples: Uint8Array, start: number): number => {
    for (let component = 0; component < components; component++) {
      scratch[component] = values[component * codes + Math.min(samples[start + component] ?? 0, maxCode)] ?? 0;
    }
    return converter.convert(scratch);
  };
  if (components > 4) {
    return (samples, output, pixels, beforeConversion) => {
      check(samples, output, pixels);
      for (let pixel = 0; pixel < pixels; pixel++) {
        beforeConversion?.();
        writePixel(output, pixel * 4, convertPixel(samples, pixel * components));
      }
    };
  }
  // Two to four components: a direct-mapped cache of rowCacheSlots(pixels) colours by their samples, kept with the converter and dropped with it; a colour in it is the one converting again gives.
  const slots = rowCacheSlots(pixels);
  const shift = 32 - Math.clz32(slots - 1);
  const keys = new Uint32Array(slots);
  const colours = new Int32Array(slots).fill(-1);
  return (samples, output, pixels, beforeConversion) => {
    check(samples, output, pixels);
    for (let pixel = 0; pixel < pixels; pixel++) {
      const start = pixel * components;
      let key = 0;
      for (let component = 0; component < components; component++) {
        key = key * 256 + (samples[start + component] ?? 0);
      }
      const slot = Math.imul(key, 0x9e_37_79_b1) >>> (32 - shift);
      let value = colours[slot] ?? -1;
      if (value < 0 || keys[slot] !== key) {
        beforeConversion?.();
        value = convertPixel(samples, start);
        keys[slot] = key;
        colours[slot] = value;
      }
      writePixel(output, pixel * 4, value);
    }
  };
};

const colourSpace = (converter: Converter, converted: ConvertedColours): ColourConverter => ({
  kind: 'colour',
  components: converter.components,
  ranges: converter.ranges,
  toSrgb: converted.memoised(converter),
  rows: (decode, bitsPerComponent, pixels) => rowConverter(converter, decode, bitsPerComponent, pixels),
  readsIndices: converter.defaultDecode !== undefined,
});

// An ICC conversion by the reference of its profile stream and its Range, with the bytes its parsed profile holds and the decoded bytes of the stream it was parsed from, which a space that finds it kept counts as one that decodes it does.
interface SharedProfile {
  readonly key: string;
  readonly converter: Converter;
  readonly bytes: number;
  readonly decoded: number;
}

// ICC conversions a space adds to those the kept spaces share, and the bytes they hold.
interface ProfilesToKeep {
  readonly profiles: ReadonlyArray<SharedProfile>;
  readonly bytes: number;
}

// The resolved form of a space: `bytes` counts against KEPT_SPACE_BYTES what its conversion holds, as its parts name it and, for a kept space, at least what building it read, apart from the ICC conversions in `profiles`, which the resolver shares once the space is kept and counts once however many kept spaces hold them. `bytes` is what a resolver that kept nothing would count, which every decision is made from; `kept`, where it differs, is what the resolver's own kept spaces count for it, which leaves out of what a kept space read the decoded bytes of a profile they already held, and is what the kept spaces' count and when they are dropped follow.
interface Resolved {
  readonly space: RenderSpace;
  readonly converter: Converter | undefined;
  readonly bytes: number;
  readonly kept?: number;
  readonly profiles: ReadonlyArray<SharedProfile>;
}

// What the resolver's kept spaces count for `resolved` (Resolved `kept`).
const keptBytesOf = (resolved: Resolved): number => resolved.kept ?? resolved.bytes;

// What building one space has read: the objects counted, and the bytes they are counted as holding, with the decoded bytes of each stream read, `held` of them the decoded bytes of ICC profiles the kept spaces already hold; and `chain`, what the kept space being built and every part of it has read so far, with its `held` bytes, which each part adds to as it reads and which the kept space's own reading reaches once its parts are built.
interface Reading {
  // Each object counted, with its count, which a build that reads the object reuses rather than counting it again.
  readonly objects: Map<PdfObject, Counted>;
  // The object first read through each reference, keyed by the object revision and that reference, which every later read of the reference gives in place of the copy the document parsed again, so that the build holds one object for the reference, which counts once, as it does when the document still holds it.
  readonly first: Map<string, PdfObject>;
  bytes: number;
  held: number;
  readonly chain: { bytes: number; held: number };
}

// The kept spaces as a resolver that keeps nothing would hold them while it builds the space being built: the bytes they count, how many they are and the keys of the ICC profiles they share. Every decision building a space makes from the kept spaces is made from these, so that it is the decision a resolver that kept nothing before would make; what the resolver really keeps only saves it work.
interface AloneKept {
  readonly counted: number;
  readonly spaces: number;
  readonly profiles: ReadonlySet<string>;
}

const NOTHING_KEPT: AloneKept = { counted: 0, spaces: 0, profiles: new Set() };

// Thrown while a space is built, once what it has read or built counts more than KEPT_SPACE_BYTES, so that the innermost space being built is refused before it reads or builds more.
class PastSpaceBytesError extends Error {}

const REFUSED_REASON = 'color-space-bytes' satisfies RenderWarningReason;

// The key a kept space is kept under, once building it has found one.
interface KeyFound {
  key: PdfObject | string | undefined;
}

// A space kept, or remembered as refused, with what building it where it is met would do beside giving it: the levels its build nested below the space, so that it is checked against MAX_SPACE_DEPTH as that build would check it, and the kept spaces a resolver that kept nothing would hold once it had built it (AloneKept).
interface KeptSpace {
  readonly resolved: Resolved;
  readonly height: number;
  readonly alone: AloneKept;
}

// A space remembered as refused: what building it where it is met would do beside refusing it, as KeptSpace records it.
interface RefusedSpace extends Omit<KeptSpace, 'resolved'> {
  readonly namesOmitted: boolean;
  at: string | undefined;
}

// The spaces kept under one resources dictionary, or under none, by family name or space object; the spaces refused, with the levels their builds nested, since a refused space counts nothing, so that it holds nothing it was refused for: by their object, held weakly, and by the indirect object they were read from, if any, as `keyOf` spells it, so that a space the document parses again is still found refused; and the space objects and references among both that name, or have a part that names, a colorant `omitColorants` names, the objects held weakly too.
interface KeptSpaces {
  readonly spaces: Map<PdfObject | string, KeptSpace>;
  readonly refused: WeakMap<PdfObject, RefusedSpace>;
  readonly refusedAt: Map<string, RefusedSpace>;
  readonly named: WeakSet<PdfObject>;
  readonly namedAt: Set<string>;
}

const keptSpaces = (): KeptSpaces => ({ spaces: new Map(), refused: new WeakMap(), refusedAt: new Map(), named: new WeakSet(), namedAt: new Set() });
const keptByMode = (): Record<ColourMode, WeakMap<PdfDictionaryEntries, KeptSpaces>> => ({ page: new WeakMap(), 'device-luminosity': new WeakMap() });
const keptWithoutResourcesByMode = (): Record<ColourMode, KeptSpaces> => ({ page: keptSpaces(), 'device-luminosity': keptSpaces() });
// The spaces kept under `resources` in `byResources`, added when there are none yet.
const keptUnder = (byResources: WeakMap<PdfDictionaryEntries, KeptSpaces>, resources: PdfDictionaryEntries): KeptSpaces => {
  let kept = byResources.get(resources);
  if (kept === undefined) {
    kept = keptSpaces();
    byResources.set(resources, kept);
  }
  return kept;
};

const UNREADABLE: Resolved = { space: { kind: 'unreadable' }, converter: undefined, bytes: 0, profiles: [] };
// Finds a kept space or refusal, linking its parsed object and reference when both are known.
// Each refusal takes one kept place and holds at most one reference key, since only the original indirect object can be parsed again, and the weak object keys last only while their parsed objects are held elsewhere.
const foundIn = (kept: KeptSpaces | undefined, key: PdfObject | string, at: string | undefined): KeptSpace | undefined => {
  if (kept === undefined || typeof key === 'string') {
    return kept?.spaces.get(key);
  }
  const refused = (at === undefined ? undefined : kept.refusedAt.get(at)) ?? kept.refused.get(key);
  if (refused === undefined) {
    return kept.spaces.get(key);
  }
  kept.refused.set(key, refused);
  if (refused.namesOmitted) {
    kept.named.add(key);
  }
  if (at !== undefined && refused.at === undefined) {
    refused.at = at;
    kept.refusedAt.set(at, refused);
    if (refused.namesOmitted) {
      kept.namedAt.add(at);
    }
  }
  return { resolved: UNREADABLE, height: refused.height, alone: refused.alone };
};
// A space that paints nothing, of `components` components, whose samples are indices into a lookup when `readsIndices`.
const none = (components: number, readsIndices: boolean): Resolved => ({
  space: { kind: 'none', components, readsIndices },
  converter: undefined,
  bytes: 0,
  profiles: [],
});
// A space whose colorants are left out, of `components` components, whose samples are indices into a lookup when `readsIndices`.
const omitted = (components: number, readsIndices: boolean): Resolved => ({
  space: { kind: 'omitted', components, readsIndices },
  converter: undefined,
  bytes: 0,
  profiles: [],
});
const holdingNothing = (converter: Converter, converted: ConvertedColours): Resolved => ({
  space: colourSpace(converter, converted),
  converter,
  bytes: 0,
  profiles: [],
});

// The bytes a view keeps alive: the whole buffer it lies in.
const retained = (view: Uint8Array): number => view.buffer.byteLength;
// A parsed ICC profile holds its bytes and a copy of each 16-bit table beside them, a table that several tags share decoded once, about as many bytes again, while 8-bit tables are views of its bytes, so a profile counts as PROFILE_FACTOR times its buffer.
const PROFILE_FACTOR = 2;
const profileBytes = (profile: IccProfile): number => PROFILE_FACTOR * retained(profile.bytes);

// Where a space resolved now is kept, as the resolver gives it: the mode, its NamedColorants, and whether it or a part of it names a colorant `omitColorants` names.
interface Placement {
  readonly mode: ColourMode;
  readonly colorants: NamedColorants;
  readonly namesOmitted: boolean;
}

// A space found kept, or remembered as refused, if any, and whether finding it found that it names a colorant `omitColorants` names.
interface KnownSpace {
  readonly found: KeptSpace | undefined;
  readonly namesOmitted: boolean;
}

// The colour resolver's two books of the spaces it keeps, at KEPT_SPACE_BYTES and KEPT_SPACES scaled by `keptStateScaleBytes`: the spaces it really keeps, with the ICC conversions they share, what they count and how often they were dropped, and beside them the book of a resolver that kept nothing (AloneKept), from which every decision building a space is made, so that what the resolver keeps changes only the work it does and what that work charges.
class KeptSpaceLedger {
  readonly maxBytes: number;
  private readonly maxSpaces: number;
  // The kept spaces of each mode by the resources they were resolved with, held weakly so that the resolver keeps no resources dictionary alive, and those resolved with none; the modes share one count and one bound.
  private kept = keptByMode();
  private keptWithoutResources = keptWithoutResourcesByMode();
  // The kept spaces resolved with NamedColorants `drawn` that name a colorant `omitColorants` names, or have a part that does, by mode and resources as the others are, and counted with them.
  private keptDrawn = keptByMode();
  private keptDrawnWithoutResources = keptWithoutResourcesByMode();
  private keptSpaces = 0;
  private countedBytes = 0;
  // How many times the kept spaces have been dropped, so that a space being kept can tell whether they were dropped since its build began.
  private dropCount = 0;
  // The ICC conversions the kept spaces hold, by the reference of their profile stream and their Range, so that spaces naming one stream, or one space parsed again, parse it once; dropped with the kept spaces, whose bytes count their profiles.
  private iccKept = new Map<string, SharedProfile>();
  // The kept spaces a resolver that kept nothing would hold while it builds the kept space being built, if any.
  private alone: AloneKept = NOTHING_KEPT;
  // What the real book has taken through `held`, moved to what it counts; the book of a resolver that kept nothing takes nothing, so that no decision building a space depends on it.
  private readonly held: HeldMirror;

  constructor(keptStateScaleBytes: number, held: HeldCount | undefined) {
    this.maxBytes = scaledBound(KEPT_SPACE_BYTES, keptStateScaleBytes);
    this.maxSpaces = scaledCount(KEPT_SPACES, keptStateScaleBytes);
    this.held = new HeldMirror(held);
  }

  // Gives back what the kept spaces took through `held`.
  releaseHeld(): void {
    this.held.to(0);
  }

  // The bytes the kept spaces count, at most `maxBytes`.
  get counted(): number {
    return this.countedBytes;
  }

  // How many times the kept spaces have been dropped.
  get drops(): number {
    return this.dropCount;
  }

  // The ICC conversion the kept spaces hold under `key`, if any.
  profile(key: string): SharedProfile | undefined {
    return this.iccKept.get(key);
  }

  // Begins the book of a resolver that kept nothing for a kept space being built: that resolver would begin each kept space with nothing kept, since a kept space reads at most one other kept space, an Indexed base, a Pattern space's underlying space or an alternate, and reads it before anything that could keep a space, so that what it keeps around a space being built is what building that one space keeps.
  startAlone(): void {
    this.alone = NOTHING_KEPT;
  }

  // Leaves the book of a resolver that kept nothing as building a space found kept would leave it.
  resumeAlone(alone: AloneKept): void {
    this.alone = alone;
  }

  // Drops every kept space and the profiles they hold.
  drop(): void {
    this.kept = keptByMode();
    this.keptWithoutResources = keptWithoutResourcesByMode();
    this.keptDrawn = keptByMode();
    this.keptDrawnWithoutResources = keptWithoutResourcesByMode();
    this.iccKept = new Map();
    this.keptSpaces = 0;
    this.countedBytes = 0;
    this.held.to(0);
    this.dropCount++;
  }

  // Refuses the space being built once `running`, a part of what it will count, passes KEPT_SPACE_BYTES, and drops the kept spaces once they and `running` together would, so that the kept spaces and the space being built never count more than KEPT_SPACE_BYTES together; that drop compares `running` less `held`, what of it the kept spaces count otherwise (Resolved `kept`), the decoded bytes of a profile they already hold among them, so that a space reading what is kept does not drop it. The kept spaces of a resolver that kept nothing are dropped as theirs would be, for all of `running`.
  check(running: number, held = 0): void {
    if (running > this.maxBytes) {
      throw new PastSpaceBytesError();
    }
    if (this.countedBytes > 0 && this.countedBytes + running - held > this.maxBytes) {
      this.drop();
    }
    if (this.alone.counted > 0 && this.alone.counted + running > this.maxBytes) {
      this.alone = NOTHING_KEPT;
    }
  }

  // The bytes the ICC profiles of `resolved` that the kept spaces of a resolver that kept nothing would not hold yet count, each profile once.
  aloneAdded(resolved: Resolved): number {
    const added = new Map(resolved.profiles.filter(profile => !this.alone.profiles.has(profile.key)).map(profile => [profile.key, profile.bytes]));
    return [...added.values()].reduce((sum, bytes) => sum + bytes, 0);
  }

  // Keeps `resolved` under `key`, dropping every kept space first when either bound would be passed, and gives what it is kept as; undefined, keeping nothing, when it alone, with the profiles it would keep, counts more than KEPT_SPACE_BYTES, which the caller refuses. `height` is the levels its build nested below it, and `dropped` whether the kept spaces were dropped since its build began. The book of a resolver that kept nothing keeps it in the same way.
  keep(
    key: PdfObject | string,
    resources: PdfDictionaryEntries | undefined,
    resolved: Resolved,
    height: number,
    dropped: boolean,
    placement: Placement,
  ): Resolved | undefined {
    // What the space would count kept alone, every profile it names among it.
    const alone = resolved.bytes + [...new Map(resolved.profiles.map(profile => [profile.key, profile.bytes])).values()].reduce((sum, bytes) => sum + bytes, 0);
    if (alone > this.maxBytes) {
      return undefined;
    }
    if (this.alone.spaces >= this.maxSpaces || this.alone.counted + resolved.bytes + this.aloneAdded(resolved) > this.maxBytes) {
      this.alone = NOTHING_KEPT;
    }
    // The profiles' keys are shared with the kept spaces before it where the space adds none, as a space that names no profile does.
    const { profiles } = this.alone;
    this.alone = {
      counted: this.alone.counted + resolved.bytes + this.aloneAdded(resolved),
      spaces: this.alone.spaces + 1,
      profiles: resolved.profiles.every(profile => profiles.has(profile.key))
        ? profiles
        : new Set([...profiles, ...resolved.profiles.map(profile => profile.key)]),
    };
    // Its `kept` figure leaves out what the kept spaces held while it was built; once they have been dropped since its build began, they no longer hold what it left out, so it counts what it counts alone, beside the profiles they do not hold.
    let fresh = this.freshProfiles(resolved);
    let counts = dropped ? resolved.bytes : keptBytesOf(resolved);
    if (this.keptSpaces >= this.maxSpaces || this.countedBytes + counts + fresh.bytes > this.maxBytes) {
      this.drop();
      // With nothing kept, every profile it names is fresh and it counts what it counts alone, which is within KEPT_SPACE_BYTES.
      fresh = this.freshProfiles(resolved);
      counts = resolved.bytes;
    }
    // It is kept with what the kept spaces count for it as its `kept` figure, so that a space built over it later, which finds it kept, counts that figure, which is what it counts alone where the kept spaces were dropped since its build began.
    this.held.to(this.countedBytes + counts + fresh.bytes);
    const held = counts === keptBytesOf(resolved) ? resolved : { ...resolved, kept: counts };
    this.keptFor(key, undefined, resources, placement).spaces.set(key, { resolved: held, height, alone: this.alone });
    for (const profile of fresh.profiles) {
      this.iccKept.set(profile.key, profile);
    }
    this.keptSpaces++;
    this.countedBytes += counts + fresh.bytes;
    return held;
  }

  // Remembers the space under `key` as refused, dropping every kept space first when KEPT_SPACES would be passed, so that it is not read again while it stays kept: a name in the kept spaces, holding nothing, and a space object among the refused, held weakly, so that the resolver does not keep alive what the space was refused for, and also under `at`, the reference it was read through, if any, so that it is found refused both when met again without that reference and after the document parses it again; `height` is the levels its build nested below it. Each counts as a kept space toward KEPT_SPACES, so that at most that many are remembered, and at least the one just refused. A resolver that kept nothing would remember it in the same way.
  keepRefused(key: PdfObject | string, at: string | undefined, resources: PdfDictionaryEntries | undefined, height: number, placement: Placement): void {
    const before = this.alone.spaces >= this.maxSpaces ? NOTHING_KEPT : this.alone;
    this.alone = { ...before, spaces: before.spaces + 1 };
    if (this.keptSpaces >= this.maxSpaces) {
      this.drop();
    }
    const kept = this.keptFor(key, at, resources, placement);
    if (typeof key === 'string') {
      kept.spaces.set(key, { resolved: UNREADABLE, height, alone: this.alone });
    } else {
      const refused: RefusedSpace = { height, alone: this.alone, at, namesOmitted: placement.namesOmitted };
      kept.refused.set(key, refused);
      if (at !== undefined) {
        kept.refusedAt.set(at, refused);
      }
    }
    this.keptSpaces++;
  }

  // The space kept, or remembered as refused, under `key`, or under `at`, the reference it was read from, and `resources` in the placement's mode, with whether it names a colorant `omitColorants` names: for a space resolved with NamedColorants `drawn`, one kept apart for that, else one kept for both unless it names such a colorant.
  known(key: PdfObject | string, at: string | undefined, resources: PdfDictionaryEntries | undefined, placement: Placement): KnownSpace {
    const { mode } = placement;
    const shared = resources === undefined ? this.keptWithoutResources[mode] : this.kept[mode].get(resources);
    const named = typeof key !== 'string' && (shared?.named.has(key) === true || (at !== undefined && shared?.namedAt.has(at) === true));
    if (placement.colorants === 'drawn') {
      const drawn = resources === undefined ? this.keptDrawnWithoutResources[mode] : this.keptDrawn[mode].get(resources);
      const found = foundIn(drawn, key, at);
      if (found !== undefined) {
        return { found, namesOmitted: true };
      }
      if (named) {
        return { found: undefined, namesOmitted: false };
      }
    }
    const found = foundIn(shared, key, at);
    return { found, namesOmitted: found !== undefined && named };
  }

  // The kept spaces under `resources` in the placement's mode that a space being kept under `key`, or remembered as refused under `at`, joins: those kept apart for NamedColorants `drawn` when it names a colorant `omitColorants` names, else those kept for both, where it is marked, under `at` if given, when it names one.
  private keptFor(key: PdfObject | string, at: string | undefined, resources: PdfDictionaryEntries | undefined, placement: Placement): KeptSpaces {
    const { mode, namesOmitted } = placement;
    const apart = placement.colorants === 'drawn' && namesOmitted;
    const kept =
      resources === undefined
        ? (apart ? this.keptDrawnWithoutResources : this.keptWithoutResources)[mode]
        : keptUnder((apart ? this.keptDrawn : this.kept)[mode], resources);
    if (namesOmitted && typeof key !== 'string') {
      kept.named.add(key);
      if (at !== undefined) {
        kept.namedAt.add(at);
      }
    }
    return kept;
  }

  // The ICC conversions of a space that no kept space holds yet, each once, and the bytes they hold.
  freshProfiles(resolved: Resolved): ProfilesToKeep {
    const fresh = new Map<string, SharedProfile>();
    for (const profile of resolved.profiles) {
      if (!this.iccKept.has(profile.key)) {
        fresh.set(profile.key, profile);
      }
    }
    const profiles = [...fresh.values()];
    return { profiles, bytes: profiles.reduce((sum, profile) => sum + profile.bytes, 0) };
  }
}

/** Whether a space is resolved with the colorants the resolver's `omitColorants` names left out, `left-out`, as a paint's space is, or drawn as without that option, `drawn`, as an image's soft mask's ColorSpace is, which is not a paint, and as a paint's space is while a soft mask's group is drawn, where ISO 32000-1:2008, 11.7.3 makes no spot colorant available and substitutes the alternate colour space. */
export type NamedColorants = 'left-out' | 'drawn';

/** How the warnings a resolved space raises name it: `name` gives the words for the space, and `stream`, if given, those for the content stream whose resources it is resolved against; each is called only when a warning needs it. */
export interface SpaceNaming {
  readonly name: () => string;
  readonly stream?: (() => string) | undefined;
}

/**
 * How a `RenderColours` converts DeviceGray, DeviceRGB and DeviceCMYK colours that no Default space replaces: `page` as the page draws them, through the output intent, the `defaultCmykProfile` option or the built-in profile; `device-luminosity` without calibration, as inside the group of a luminosity soft mask whose group colour space is a device space (ISO 32000-1:2008, 11.5.3: "with no compensation for gamma or other colour calibration"), grey g as (g, g, g), RGB as written and CMYK as ((1 − C)(1 − K), (1 − M)(1 − K), (1 − Y)(1 − K)), each component clamped to 0 to 1 first, so that the luminosity of the result is that of 11.5.3, NOTE 3's DeviceRGB and DeviceCMYK formulas.
 * A space is converted in the mode it was resolved in, whatever the mode is when its colours are converted.
 */
export type ColourMode = 'page' | 'device-luminosity';

/** The group of a luminosity soft mask as `RenderColours.luminosityGroup` reads it. */
export interface LuminosityGroup {
  /** The mode the group's content is drawn in. */
  readonly mode: ColourMode;
  /** `usable`: CS converts in `mode`; `absent`: there is no CS, which Table 144 requires for Luminosity, and the group is read in device mode as DeviceGray; `unusable`: CS is not a colour space the group can use, of the wrong kind, of a family Table 147 excludes (Pattern, Indexed, Separation, DeviceN, Lab) or one that resolves to no colours, and the group is read in device mode as DeviceGray. */
  readonly colourSpace: 'usable' | 'absent' | 'unusable';
  /** The backdrop colour, BC, as 8-bit sRGB packed as `ColourConverter.toSrgb` packs it, converted in `mode`. */
  readonly backdrop: number;
  /** `read`: BC was read; `absent`: there is no BC, and the backdrop is the default; `ignored`: BC is not an array of at least as many numbers as the space has components, and the backdrop is the default. */
  readonly backdropReading: 'read' | 'absent' | 'ignored';
}

/** How a `RenderColours` treats the document's output intent and which CMYK profile it falls back to. */
export interface RenderColoursOptions {
  /** `honour` (the default) reads the document's output intent; `ignore` reads none, for DeviceGray, DeviceRGB and DeviceCMYK alike. */
  readonly outputIntent?: 'honour' | 'ignore';
  /** A parsed CMYK profile that converts DeviceCMYK where neither a DefaultCMYK space nor an honoured output intent applies, in place of the built-in default CMYK profile; what building its transform throws propagates from the first DeviceCMYK conversion, which renderPage never reaches, since it builds that transform when it checks its options. */
  readonly defaultCmykProfile?: IccProfile | undefined;
  /**
   * The colorants left out, by which a space resolved with NamedColorants `left-out` where Default spaces apply, as a paint names it, the base of an Indexed space and the underlying space of a Pattern space among them, resolves to `omitted` when `OmittedColorants.omission` leaves it out whole, from its colorant names alone, before its alternate or tint transform is read, an Indexed space on an omitted base included; the alternate of a Separation or DeviceN space is resolved with NamedColorants `drawn`, and a Default space and an ICCBased space's Alternate are never left out.
   * A DeviceN space left out in part converts its colours with each named component's tint taken as 0, the minimum amount of that colorant (ISO 32000-1:2008, 8.6.6.5), before its tint transform, so that the transform gives the file's own colour of the other colorants; it is drawn as written instead, with one `colorant-not-omitted` warning naming the space, where its attributes dictionary is present and not a dictionary or its Subtype cannot be read, its Subtype is NChannel and its Process dictionary is present and not a dictionary, has Components that are not an array of at most 4 names, or lists a named component while its ColorSpace cannot be read or is not a CMYK space (DeviceCMYK, as a name or an array of that name alone, or an ICCBased space whose N is 4), since 8.6.6.5 gives process components of any other space in "their natural form", or where its tint transform's Domain for a named component does not contain 0, its minimum above 0 or its maximum below 0, to which the 0 would be clipped (7.10.1). Those entries are read only for a space left out in part.
   * A space resolved with NamedColorants `drawn`, as an image's soft mask's ColorSpace is and, while `paintColorants` is `drawn`, a paint's space is, is resolved as without the option; where it, or a part of it, names a colorant the option names, it is kept apart from the spaces resolved with `left-out`, and otherwise shares them.
   */
  readonly omitColorants?: OmittedColorants | undefined;
  /** renderPage's `keptStateScaleBytes`, DEFAULT_KEPT_STATE_SCALE_BYTES by default, which scales KEPT_SPACE_BYTES, KEPT_SPACES, MEMO_COLOURS and MEMO_KEY_CHARACTERS (`scaledBound`, each count kept at least 1). */
  readonly keptStateScaleBytes?: number;
  /** Takes what the kept spaces count, once the spaces dropped to make room for one are given back and before it is kept, and gives back what is dropped, and everything at `releaseHeld`; while a kept space is built, each buffer a stream it decodes writes, before the buffer is allocated, so that a stream past the room left is refused before its bytes are, keeping the decoded data taken until the space is kept or refused (CWE-770). Absent, nothing is counted. */
  readonly held?: HeldCount | undefined;
}

/** What a held-bytes ledger with a bound of its own counts the kept spaces at: 1.21 times what they count, above the 19.3 MiB they were measured to hold at 16 MiB counted (RenderColours). */
export const KEPT_SPACES_HELD: HeldMultiplier = { numerator: 121, denominator: 100 };

/**
 * Resolves the colour spaces of a document's paints, as the content interpreter's paint events carry them, to conversions into 8-bit sRGB, and collects what it could not use as `warnings`; with the `omitColorants` option, a space whose colorants it names resolves to `omitted`, or converts with the named components at 0, unless it is resolved with NamedColorants `drawn`, as `RenderColoursOptions.omitColorants` describes.
 * Precedence (ISO 32000-1:2008, 8.6.5.6 and 14.11.5): an ICCBased, CalGray, CalRGB or Lab space converts through its own definition; DeviceCMYK through the DefaultCMYK space of the resources, else the document's output intent when its DestOutputProfile is a usable CMYK profile and the `outputIntent` option is not `ignore`, else the `defaultCmykProfile` option, else the built-in default CMYK profile (`defaultCmykProfile`); DeviceRGB through DefaultRGB, else an RGB output intent (unless ignored), else as sRGB; DeviceGray through DefaultGray, else a Gray output intent (unless ignored), else as sRGB's grey axis. That is the `page` mode; in the `device-luminosity` mode (`ColourMode`, set through `mode`) a device space no Default space replaces converts without calibration instead, and every other space as in `page`.
 * ICC conversions are relative colorimetric with black point compensation into the ICC's sRGB2014 profile. Compensation changes nothing where the source's black and sRGB's are both zero, as for the built-in profile, whose 400 % ink maps to L* 0, and for Lab.
 * The bounds named below, and the figures measured against them, are those at renderPage's default `keptStateScaleBytes`, which scales each of them (`scaledBound`), counts kept at least 1.
 * The resolver keeps up to 256 resolved spaces (KEPT_SPACES), keyed by the mode, the space object or family name and the resources, and by NamedColorants for a space that names a colorant `omitColorants` names or has a part that does, the spaces of both modes counted together, whose conversions are counted as holding up to 16 MiB (KEPT_SPACE_BYTES) in all, and drops them all when either bound would be passed. A space that alone counts more than KEPT_SPACE_BYTES, with the profiles it names, is refused as unreadable, with a `colour-space-unreadable` warning whose reason is `color-space-bytes`, and remembered as refused, so that it is not read again while it stays kept, among the kept spaces toward KEPT_SPACES: a space, unless it is a name, under its object, held weakly, so that the resolver keeps nothing alive for a space it counts nothing for, and a space read through an indirect object, whether the space or the paint that names it gives the reference, also under that reference, so that it is not read again after the document parses that object again, a refusal found under that reference is also recorded under the new parsed object, so that it can be found by object alone, as an image's or a shading's ColorSpace is, and one found under its object is recorded under the reference when it is first given; a kept space, kept under its object, is kept again under a new object each time the document parses it again, taking another of the KEPT_SPACES, so that a page whose spaces are parsed again at each paint drops its kept spaces and refusals once they are all taken; this holds for a space whose own object alone counts more, since a space is counted only once the key it is kept under is found. Its build stops as soon as what it has read, what its tint transform has read or what its Indexed lookup and palette would hold counts more than KEPT_SPACE_BYTES, or a profile it parsed does at twice its buffer, and the innermost space being built is the one refused, so that a Default space or an ICCBased space's Alternate past the bound is ignored as one that cannot be read is, a Default space raising `default-space-unusable` beside the `colour-space-unreadable` warning; and the kept spaces are dropped as soon as they and what the space being built has counted would pass KEPT_SPACE_BYTES together. Whether a space or a part of it is refused, ignored or drawn, and whether resolving it throws, does not depend on what is kept: each is decided as a resolver that kept nothing would decide it, so that what the resolver keeps changes only the work it does and what that work charges. A profile found kept is counted as decoding it would count it, while the kept spaces themselves are counted, and dropped, from what they hold, so that a space that finds a profile kept counts toward them what it read beside that profile and drops none of them for it; a family name given through a reference, which counts the name object it reads, is kept apart from the name given directly; a space found kept is checked against MAX_SPACE_DEPTH at the level it is met, as far below it as building it nested; and what a space counts beside the profiles it names is found as a resolver that kept nothing would find it. Its warnings are the exception: a space met again while kept raises nothing, so that one kept space's warnings carry the name it was first met by, and one dropped and read again under another name warns again under that name, as does one the document parses again as a new object, unless it was refused and is met again through the reference it was remembered under. A space is counted in one place, when it is kept: as what its parts name, and at least as what building it read. Its parts name each ICC profile at twice its buffer, shared by profile stream among kept spaces and counted once; each function object a tint transform builds at 3,072 bytes, 23 more for each byte of a calculator program, and each object the transform reads, the values in it counted as the content interpreter's tint transforms count them once for each function object that reads it, since each copies the arrays it names, with the decoded bytes of its streams, an unfiltered stream at its own length; the Indexed lookups, copied to the bytes their entries use, and palettes; and what its base or alternate holds, which is counted again for that space when it is kept too. What building it read is each object read, the space itself unless it is a name, counted in the same way, once for each nested part that reads it, and the decoded bytes of each stream, so that a buffer no part names is counted all the same, apart from the entries of a DeviceN space left out in part that `omitColorants` reads, which nothing kept holds; the output intent, which lives as long as the resolver, and the ColorSpace dictionary of the resources are not counted against a space, and the resources a space is kept under are held weakly. The resolver keeps up to 1,024 colours converted for paints, for all its spaces together, each keyed by its space and that space's own components, with keys of up to 32,768 characters in all, which no count includes. Measured on Node 26 as what the resolver alone keeps alive, with the resources it keeps spaces under held and no parsed object cached by the document, the kept spaces hold at most 1.12 × KEPT_SPACE_BYTES + KEPT_SPACES × 3,350 bytes, about 18.7 MiB: 1.12 is the most heap any shape held per byte counted, DeviceN spaces whose attributes hold arrays nested 100 deep, and 3,350 bytes the most a kept space holds beyond its count, 2,960 among 34 FOGRA28L profiles and 221 CalRGB spaces, which held 15.8 MiB, and up to 390 more for the levels and the kept spaces of a resolver that kept nothing that each kept space records, measured on 255 ICCBased spaces sharing 4 profiles. The converted colours hold at most 563,184 bytes, measured as 1,024 colours of two components in as many spaces, with keys of 32,768 characters in all, and the warnings 1,024 × 640 bytes, about 0.63 MiB, measured with every detail at 256 characters, so one live resolver holds at most about 19.9 MiB. Besides that bound are the output intent's conversion and the device conversions, the caller's CMYK profile among them, and what the space being built holds beyond what it has counted: the stream it is decoding, of at most the document's maxDecodedBytes, before its data is counted, and the function objects of the tint transform it is building, which are counted only once the function reader has built them all. An array that several kept spaces read is counted for each of them, so such spaces may drop one another from the cache. An edit of the document's objects drops the kept spaces and the output intent read, and a conversion built for a space that is then not used, such as a Default space of another number of components, is not kept, though the space that read it counts what it read. It reads objects under the running operation, which decoding streams charges, and each evaluation of a tint transform charges the running operation what the content interpreter's tint transforms charge for it, so colours in a Separation or DeviceN space are converted inside an operation. Each tint transform built for a space also charges, whenever it is built, one byte for each value of each object the transform reads, whether or not the document has that object parsed, so that a paint that evaluates none, or a space built again at every paint, still pays for the build.
 */
export class RenderColours {
  private readonly document: FontSource & Pick<DocumentInternals, 'structure'>;
  private readonly options: RenderColoursOptions;
  /** What the resolver could not use, in the order it met it, each detail cut to its first 256 characters, each kind and detail once and at most 1,024 in all, so that a space met again, or read again after the kept spaces are dropped, adds nothing, and two spaces refused alike add one warning unless `resolve` was given a name for each. */
  readonly warnings: Array<RenderColourWarning> = [];
  private readonly warned = new Set<string>();
  private readonly converted: ConvertedColours;
  private readonly ledger: KeptSpaceLedger;
  /** The mode the spaces `resolve` resolves convert in, `page` unless the caller sets another. */
  mode: ColourMode = 'page';
  /** How `resolve` treats the colorants `omitColorants` names where its caller gives no NamedColorants, as for a paint: `left-out` unless the caller sets `drawn`, as the frames do while a soft mask's group is drawn. */
  paintColorants: NamedColorants = 'left-out';

  /** Whether a paint's space resolved now may resolve to `omitted`: the resolver has `omitColorants` and `paintColorants` is `left-out`. */
  get omitting(): boolean {
    return this.options.omitColorants !== undefined && this.paintColorants === 'left-out';
  }
  private srgbProfile: IccProfile | undefined;
  private intent: { readonly family: DeviceFamily; readonly converter: Converter } | undefined | 'unread';
  private cmyk: Converter | undefined;
  private readonly uncalibratedDevices = new Map<DeviceFamily, Converter>();
  // What the kept space being built has read so far, while one is.
  private reading: Reading | undefined;
  // What the decodes of the kept space being built have taken through the `held` option, while one is built with it: each buffer before it is allocated, and the decoded data until the space is kept, where what the kept spaces count, the data among it, is taken in its place.
  private decodeHeld: TakenCount | undefined;
  // The deepest level checked against MAX_SPACE_DEPTH since the kept space being built, if any, began.
  private deepest = 0;
  // What gives the name the warnings raised while a space is resolved give it, while one is resolved with a name.
  private naming: (() => string) | undefined;
  // What names the content stream whose resources the space being resolved is resolved against, while one is resolved with a name for it.
  private stream: (() => string) | undefined;
  // Whether the space being resolved is resolved with the colorants `omitColorants` names left out or drawn.
  private colorants: NamedColorants = 'left-out';
  // Whether the space being kept, or a part of it, names a colorant `omitColorants` names, while one is resolved.
  private namesOmitted = false;
  // The document's object revision when the kept spaces and the output intent were read.
  private revision: number;

  /** `document` gives the objects, the limits on decoding and the trailer, whose Root names the catalog the output intent is read from. */
  constructor(document: FontSource & Pick<DocumentInternals, 'structure'>, options: RenderColoursOptions = {}) {
    this.document = document;
    this.options = options;
    this.intent = 'unread';
    this.revision = document.objects.objectRevision;
    const keptStateScaleBytes = options.keptStateScaleBytes ?? DEFAULT_KEPT_STATE_SCALE_BYTES;
    this.converted = new ConvertedColours(keptStateScaleBytes);
    this.ledger = new KeptSpaceLedger(keptStateScaleBytes, options.held);
  }

  /** Gives back what the kept spaces took through the `held` option, when the call ends. */
  releaseHeld(): void {
    this.ledger.releaseHeld();
  }

  /** The bytes the kept spaces' conversions are counted as holding, at most KEPT_SPACE_BYTES scaled by the keptStateScaleBytes option, 16 MiB by default. */
  get keptBytes(): number {
    return this.ledger.counted;
  }

  /**
   * The conversion of colours in `space`, a colour space as a paint event's `ColorSpaceUse.space` gives it, with `resources` the paint's resource dictionary, whose ColorSpace entries supply the Default spaces.
   * `colorants` says whether the colorants the `omitColorants` option names are left out, as for a paint outside a soft mask's group, or drawn, as for an image's soft mask (NamedColorants); by default it is `paintColorants`.
   * `naming`, when given, gives the words a warning names the space by, such as `/CS1 (12 0 R)`: every warning resolving it raises, and every warning its tint transforms raise as its colours are converted, has a detail that starts `colour space ` and the name, so that two spaces refused alike give two warnings; a Default space that replaces a device space is named instead by its key, `/DefaultCMYK`, with its reference where it has one, or else with the content stream whose resources list it, as `stream` names it, `/DefaultCMYK, which has no object number, in form /Fm1 (103 0 R)`, so that Default spaces of two streams give two warnings; and the output intent by no name. Each function is called only when a warning is raised, and `name` when a Separation or DeviceN space is built, whose tint transform keeps the name as a string. A space resolved again, or met again while kept, raises nothing.
   * `reference`, when given, is the indirect object `space` was read from at the document's current object revision, as a paint event's `ColorSpaceUse.reference` gives it, under which a space refused for what it counts is remembered, so that it is not built again once the document parses that object again.
   */
  resolve(
    space: PdfObject | undefined,
    resources: PdfDictionaryEntries | undefined,
    naming?: SpaceNaming,
    colorants: NamedColorants = this.paintColorants,
    reference?: PdfReference,
  ): RenderSpace {
    return this.resolution(space, resources, naming, colorants, reference).space;
  }

  /**
   * Reads the group of a luminosity soft mask (ISO 32000-1:2008, 11.6.5.2, Table 144), whose content is then drawn with `mode` set to the mode it gives: `space` is CS of the group's Group dictionary (Table 147), `resources` the resources its content is drawn against, whose Default spaces apply (8.6.5.6), and `backdrop` the soft mask's BC; `naming` names CS in the warnings resolving it raises, as for `resolve`.
   * The mode is `device-luminosity` when CS is DeviceGray, DeviceRGB or DeviceCMYK with no Default space replacing it by another conversion, and when CS is absent or unusable (`LuminosityGroup.colourSpace`); it is `page` when CS is ICCBased, CalGray or CalRGB, or a device space a Default space replaces, whose colours convert as the page's do (11.5.3 takes their luminosity from CIE 1931 Y, which the caller approximates by the sRGB the conversion gives).
   * BC is read only to as many items as the space has components, one for a CS absent or unusable, read as DeviceGray, and converted in the group's mode, its components clamped as a fill colour's are; where it is absent or ignored, the backdrop is the space's initial colour (8.6.8, Table 74), black in a device space: 0, 0 0 0, or 0 0 0 1 for DeviceCMYK.
   * Every family name is compared by its length and bytes. What dereferencing CS or the family name of an array throws propagates, a ParseError among it, and so does what resolving it throws, a ResourceLimitError for a space nested too deep or the operation's budget; anything else CS cannot be read for makes it unusable.
   */
  luminosityGroup(
    space: PdfObject | undefined,
    resources: PdfDictionaryEntries | undefined,
    backdrop: PdfObject | undefined,
    naming?: SpaceNaming,
  ): LuminosityGroup {
    const value = this.strict(space);
    const familyObject = value?.kind === 'array' ? this.strict(value.items[0]) : value;
    const family = familyObject?.kind === 'name' ? familyName(familyObject.bytes) : undefined;
    let converter: Converter | undefined;
    let mode: ColourMode = 'device-luminosity';
    if (family === 'DeviceGray' || family === 'DeviceRGB' || family === 'DeviceCMYK') {
      converter = this.resolvedIn('device-luminosity', space, resources, naming).converter;
      // A Default space replaces the device space only when it converts otherwise: one that cannot be used, or is itself that device space, leaves its uncalibrated conversion.
      if (converter !== undefined && converter !== this.uncalibrated(family)) {
        mode = 'page';
        converter = this.resolvedIn('page', space, resources, naming).converter;
      }
    } else if (family === 'ICCBased' || family === 'CalGray' || family === 'CalRGB') {
      mode = 'page';
      converter = this.resolvedIn('page', space, resources, naming).converter;
    }
    if (converter === undefined) {
      mode = 'device-luminosity';
    }
    const used = converter ?? this.uncalibrated('DeviceGray');
    // Table 74: the initial colour of DeviceCMYK is 0 0 0 1, and of every other space that can be a group's all components 0, which the conversion clamps into the space's ranges.
    const initial = Array.from({ length: used.components }, (_, index) => (converter !== undefined && family === 'DeviceCMYK' && index === 3 ? 1 : 0));
    const read = this.backdropComponents(backdrop, used.components);
    return {
      mode,
      colourSpace: value === undefined ? 'absent' : converter === undefined ? 'unusable' : 'usable',
      backdrop: used.convert(typeof read === 'string' ? initial : read),
      backdropReading: typeof read === 'string' ? read : 'read',
    };
  }

  // BC's first `components` items as numbers, reading no item past them; `absent` for no BC or a null one, and `ignored` for one that cannot be read, is not an array, is shorter or holds anything but a number among those items.
  private backdropComponents(backdrop: PdfObject | undefined, components: number): Array<number> | 'absent' | 'ignored' {
    let value: PdfObject | undefined;
    try {
      value = this.strict(backdrop);
    } catch (error: unknown) {
      if (!unreadable(error)) {
        throw error;
      }
      return 'ignored';
    }
    if (value === undefined) {
      return 'absent';
    }
    if (value.kind !== 'array' || value.items.length < components) {
      return 'ignored';
    }
    const read: Array<number> = [];
    for (let index = 0; index < components; index++) {
      const item = numberOf(this.uncounted(value.items[index]));
      if (item === undefined) {
        return 'ignored';
      }
      read.push(item);
    }
    return read;
  }

  // The object `value` names, undefined for a null one, with what dereferencing it throws propagating.
  private strict(value: PdfObject | undefined): PdfObject | undefined {
    const object = value?.kind === 'reference' ? this.document.objects.deref(value) : value;
    return object?.kind === 'null' ? undefined : object;
  }

  // `space` resolved in `mode`, whatever the mode is now.
  private resolvedIn(mode: ColourMode, space: PdfObject | undefined, resources: PdfDictionaryEntries | undefined, naming: SpaceNaming | undefined): Resolved {
    const outer = this.mode;
    this.mode = mode;
    try {
      return this.resolution(space, resources, naming, 'left-out', undefined);
    } finally {
      this.mode = outer;
    }
  }

  private resolution(
    space: PdfObject | undefined,
    resources: PdfDictionaryEntries | undefined,
    naming: SpaceNaming | undefined,
    colorants: NamedColorants,
    reference: PdfReference | undefined,
  ): Resolved {
    // An edit of the document's objects can change what a kept space, a profile reference or the output intent reads, so it drops them all.
    if (this.document.objects.objectRevision !== this.revision) {
      this.revision = this.document.objects.objectRevision;
      this.ledger.drop();
      this.intent = 'unread';
    }
    const outer = this.stream;
    this.stream = naming?.stream;
    this.colorants = colorants;
    try {
      return this.named(naming?.name, () =>
        this.resolved(space, resources, { depth: 0, defaults: true, reference: reference === undefined ? undefined : keyOf(reference) }),
      );
    } finally {
      this.stream = outer;
    }
  }

  // Runs `work` with `naming` as the name the warnings it raises give their space.
  private named<T>(naming: (() => string) | undefined, work: () => T): T {
    const outer = this.naming;
    this.naming = naming;
    try {
      return work();
    } finally {
      this.naming = outer;
    }
  }

  // Adds `bytes` to what the space being built has read, if one is, `held` of them bytes the kept spaces already hold, and checks what its kept space has read so far.
  private count(bytes: number, held = 0): void {
    const reading = this.reading;
    if (reading !== undefined) {
      reading.bytes += bytes;
      reading.held += held;
      reading.chain.bytes += bytes;
      reading.chain.held += held;
      this.ledger.check(reading.chain.bytes, reading.chain.held);
    }
  }

  private refuse(): void {
    this.warn('colour-space-unreadable', `the colour space counts more than ${String(this.ledger.maxBytes)} bytes`, undefined, REFUSED_REASON);
  }

  private warn(
    kind: RenderColourWarning['kind'],
    message: string,
    error?: unknown,
    reason: RenderWarningReason | undefined = errorReason(error),
    naming: (() => string) | undefined = this.naming,
  ): void {
    if (this.warnings.length >= MAX_WARNINGS) {
      return;
    }
    // The space's name comes first, so that cutting a long message leaves the name that tells two spaces apart.
    const whole = naming === undefined ? message : `colour space ${naming()}: ${message}`;
    // Rebuilt from its characters, since a slice of a string can keep the whole string alive.
    const detail = Array.from(whole.slice(0, 2 * DETAIL_CHARACTERS))
      .slice(0, DETAIL_CHARACTERS)
      .join('');
    const key = `${kind} ${detail}`;
    if (this.warned.has(key)) {
      return;
    }
    this.warned.add(key);
    this.warnings.push(reason === undefined ? { kind, detail } : { kind, detail, reason });
  }

  // The object `value` names, counted in the reading of the kept space being built when it is read through a reference, and then the object that reading first read through the reference; undefined for a null or unreadable object.
  private read(value: PdfObject | undefined): PdfObject | undefined {
    return objectOf(this.readOrError(value));
  }

  // The object `value` names as `read` gives it, or the ParseError or UnsupportedFeatureError that made it unreadable, for a read whose failure a warning reports with that error's reason.
  private readOrError(value: PdfObject | undefined): ReadOrError {
    const object = this.uncountedOrError(value);
    return object !== undefined && !unreadable(object) && value?.kind === 'reference' ? this.note(object, value) : object;
  }

  // The object `value` names as `read` gives it, throwing the error that made it unreadable.
  private readOrThrow(value: PdfObject | undefined): PdfObject | undefined {
    const object = this.readOrError(value);
    if (unreadable(object)) {
      throw object;
    }
    return object;
  }

  // The object `value` names, undefined for a null or unreadable object, without counting it.
  private uncounted(value: PdfObject | undefined): PdfObject | undefined {
    return objectOf(this.uncountedOrError(value));
  }

  // The object `value` names as `uncounted` gives it, or the error that made it unreadable.
  private uncountedOrError(value: PdfObject | undefined): ReadOrError {
    if (value?.kind !== 'reference') {
      return value;
    }
    try {
      const object = this.document.objects.deref(value);
      return object === undefined || object.kind === 'null' ? undefined : object;
    } catch (error: unknown) {
      if (!unreadable(error)) {
        throw error;
      }
      return error;
    }
  }

  // Counts an object the kept space being built read, once, as the content interpreter's tint transforms count an object they read (`countedObject`), one read through `reference` once for that reference however often the document parses it again, and gives the object to use: for a reference read before in the reading, the object first read through it (Reading `first`), else `object`.
  private note(object: PdfObject, reference: PdfReference | undefined): PdfObject {
    const reading = this.reading;
    if (reading === undefined) {
      return object;
    }
    if (reference !== undefined) {
      const key = `${String(this.document.objects.objectRevision)} ${String(reference.objectNumber)} ${String(reference.generation)}`;
      const first = reading.first.get(key);
      if (first !== undefined) {
        return first;
      }
      reading.first.set(key, object);
    } else if (reading.objects.has(object)) {
      return object;
    }
    const counted = countedObject(object);
    reading.objects.set(object, counted);
    this.count(counted.bytes);
    return object;
  }

  // What `object` is counted as holding (`countedObject`), as the reading of the kept space being built counted it if it did.
  private countOf(object: PdfObject): Counted {
    return this.reading?.objects.get(object) ?? countedObject(object);
  }

  // Runs `work` with `reading` in place of the reading of the kept space being built, if any.
  private within<T>(reading: Reading | undefined, work: () => T): T {
    const outer = this.reading;
    this.reading = reading;
    try {
      return work();
    } finally {
      this.reading = outer;
    }
  }

  private numbers(value: PdfObject | undefined, length: number): Array<number> | undefined {
    const numbers = this.numbersOrError(value, length);
    return Array.isArray(numbers) ? numbers : undefined;
  }

  // The numbers as `numbers` reads them, or the error that made the array or the first of its items that failed unreadable, every item read all the same.
  private numbersOrError(value: PdfObject | undefined, length: number): Array<number> | Unreadable | undefined {
    const read = this.readOrError(value);
    const array = objectOf(read);
    if (array?.kind !== 'array' || array.items.length !== length) {
      return failureOf(read);
    }
    const items = array.items.map(item => this.readOrError(item));
    const values = items.map(item => numberOf(objectOf(item)));
    return values.every(item => item !== undefined && Number.isFinite(item)) ? values.map(item => item ?? 0) : failureOf(...items);
  }

  private srgb(): IccProfile {
    this.srgbProfile ??= srgbColorSource().profile;
    return this.srgbProfile;
  }

  // A transform into sRGB, tried on one colour so that a profile that fails only when it converts fails here.
  // ISO 32000-1:2008, 8.6.5.5, Table 66: Range gives "the minimum and maximum valid values" of the components and "shall match the information in the ICC profile", so a component is clipped to its range and taken in the profile's own encoding: the component itself for device data, and for Lab data L* from 0 to 100 and a* and b* from −128 to 127 onto 0 to 1, the PCSLAB encoding of ICC.1:2022, 6.3.4.2. A Range that does not match its profile is not used to rescale the components: 0.3 under Range 0 to 2 stays 0.3.
  private transform(source: ColorSource, components: number, ranges: ReadonlyArray<number>): Converter {
    const transform = createColorTransform(source, this.srgb(), TRANSFORM_OPTIONS);
    if (transform.inputChannels !== components) {
      throw new InvalidProfileError(`the profile converts ${String(transform.inputChannels)} components, not ${String(components)}`, 'channel-mismatch', {
        offset: 0,
      });
    }
    const lab = source.kind === 'icc' && source.profile.header.colorSpace === 'Lab';
    const input = new Float64Array(components);
    const output = new Float64Array(3);
    transform.convert(input, output);
    return {
      components,
      ranges,
      convert: values => {
        for (let component = 0; component < components; component++) {
          const value = clamped(values[component] ?? 0, ranges[component * 2] ?? 0, ranges[component * 2 + 1] ?? 1);
          input[component] = unit(lab ? (component === 0 ? value / 100 : (value + 128) / 255) : value);
        }
        transform.convert(input, output);
        return packed(output[0] ?? 0, output[1] ?? 0, output[2] ?? 0);
      },
    };
  }

  // A stream's decoded data, counted; one that cannot be decoded throws the error decoding threw, of its class and with its reason, its message after `the stream cannot be decoded: ` (ISO 32000-1:2008, 7.3.8.2, Table 5, and 7.4). While a kept space is built under the `held` option, the decode takes each buffer through it before it is allocated, as decodedData takes them, and leaves the decoded data taken until the space is kept; a decode that fails gives back what it took.
  private decoded(stream: PdfObject & { readonly kind: 'stream' }): Uint8Array {
    const taken = this.decodeHeld === undefined ? undefined : new TakenCount(this.decodeHeld);
    const giveBack = (): void => {
      if (taken !== undefined && taken.bytes > 0) {
        taken.release(taken.bytes);
      }
    };
    let data: Uint8Array | Unreadable;
    try {
      data = decodedDataOrError(this.document, stream, taken);
    } catch (error: unknown) {
      giveBack();
      throw error;
    }
    if (unreadable(data)) {
      giveBack();
      return rethrowUndecodable('the stream cannot be decoded', data);
    }
    this.count(data.byteLength);
    return data;
  }

  // ISO 32000-1:2008, 14.11.5: the output intent's DestOutputProfile characterises the intended output device; the first intent whose S is GTS_PDFX, else the first with a DestOutputProfile, read once.
  private outputIntent(): { readonly family: DeviceFamily; readonly converter: Converter } | undefined {
    if (this.options.outputIntent === 'ignore') {
      return undefined;
    }
    if (this.intent !== 'unread') {
      return this.intent;
    }
    // The output intent lives as long as the resolver, so no kept space counts what reading it reads; it belongs to the document, so its warning names no space.
    this.intent = this.named(undefined, () => this.within(undefined, () => this.readOutputIntent()));
    return this.intent;
  }

  private readOutputIntent(): { readonly family: DeviceFamily; readonly converter: Converter } | undefined {
    // The catalog through the trailer's Root, as the document's objects give it now: an edit can store a new catalog under that reference.
    const catalog = dictionaryOf(this.read(this.document.structure.trailer.get(ROOT)));
    const intents = this.read(catalog?.get(OUTPUT_INTENTS));
    if (intents?.kind !== 'array') {
      return undefined;
    }
    const entries = intents.items.map(item => dictionaryOf(this.read(item))).filter(entry => entry?.get(DEST_OUTPUT_PROFILE) !== undefined);
    const chosen =
      entries.find(entry => {
        const subtype = this.read(entry?.get(SUBTYPE));
        return subtype?.kind === 'name' && latin1(subtype.bytes) === 'GTS_PDFX';
      }) ?? entries[0];
    const read = this.readOrError(chosen?.get(DEST_OUTPUT_PROFILE));
    // 14.11.5: a DestOutputProfile that is present but cannot be read is ignored as one that cannot be used is, and the page converts as with no output intent.
    if (unreadable(read)) {
      this.warn('output-intent-unusable', detailOf(read), read);
      return undefined;
    }
    const stream = read;
    if (stream === undefined) {
      return undefined;
    }
    try {
      if (stream.kind !== 'stream') {
        throw new ParseError('DestOutputProfile is not a stream', 0);
      }
      const profile = parseIccProfile(this.decoded(stream));
      const family = profileDevice(profile);
      if (family === undefined) {
        throw new InvalidProfileError('the output intent profile is not a Gray, RGB or CMYK profile', 'channel-mismatch', { offset: 16 });
      }
      const components = DEVICE_COMPONENTS[family];
      return { family, converter: this.transform({ kind: 'icc', profile }, components, unitRanges(components)) };
    } catch (error: unknown) {
      if (!unusable(error)) {
        throw error;
      }
      this.warn('output-intent-unusable', detailOf(error), error);
    }
    return undefined;
  }

  // A device space without a Default space: in `device-luminosity` mode its uncalibrated conversion, reading no output intent and building no profile transform; else the output intent's profile when it is one of this family and honoured, else sRGB, sRGB's grey axis, or the caller's CMYK profile, else the built-in one; what building a transform from the caller's profile throws propagates, since the caller vouches for it.
  private device(family: DeviceFamily): Converter {
    if (this.mode === 'device-luminosity') {
      return this.uncalibrated(family);
    }
    const intent = this.outputIntent();
    if (intent?.family === family) {
      return intent.converter;
    }
    if (family !== 'DeviceCMYK') {
      return this.uncalibrated(family);
    }
    this.cmyk ??= this.transform({ kind: 'icc', profile: this.options.defaultCmykProfile ?? defaultCmykProfile() }, 4, unitRanges(4));
    return this.cmyk;
  }

  // A device space converted without calibration, built once: grey and RGB as sRGB takes them, and CMYK by ISO 32000-1:2008, 11.5.3, NOTE 3, each component clamped to 0 to 1 before it is multiplied.
  private uncalibrated(family: DeviceFamily): Converter {
    let converter = this.uncalibratedDevices.get(family);
    if (converter === undefined) {
      if (family === 'DeviceGray') {
        converter = { components: 1, ranges: unitRanges(1), convert: values => packed(values[0] ?? 0, values[0] ?? 0, values[0] ?? 0) };
      } else if (family === 'DeviceRGB') {
        converter = { components: 3, ranges: unitRanges(3), convert: values => packed(values[0] ?? 0, values[1] ?? 0, values[2] ?? 0) };
      } else {
        converter = {
          components: 4,
          ranges: unitRanges(4),
          convert: values => {
            const white = 1 - unit(values[3] ?? 0);
            return packed((1 - unit(values[0] ?? 0)) * white, (1 - unit(values[1] ?? 0)) * white, (1 - unit(values[2] ?? 0)) * white);
          },
        };
      }
      this.uncalibratedDevices.set(family, converter);
    }
    return converter;
  }

  private deviceSpace(family: DeviceFamily, resources: PdfDictionaryEntries | undefined, scope: Scope): Resolved {
    if (scope.defaults) {
      // ISO 32000-1:2008, 8.6.5.6: the Default space in the ColorSpace subdictionary of the current resources "shall be used as the colour space for the operation currently being performed"; it is resolved with no Default space of its own.
      // The ColorSpace dictionary belongs to the resources, which the space does not hold, so only the Default space read from it counts.
      const value = this.within(undefined, () => dictionaryOf(this.read(resources?.get(COLOR_SPACE)))?.get(DEFAULT_KEYS[family]));
      // A named space's Default space is named by its key in the ColorSpace dictionary and its reference, or one that is not an indirect object by its key and the content stream whose resources list it, since streams may each list a different Default space.
      const key = `/${latin1(DEFAULT_KEYS[family])}`;
      const { stream } = this;
      const referenced = value?.kind === 'reference' ? `${key} (${String(value.objectNumber)} ${String(value.generation)} R)` : undefined;
      const naming =
        this.naming === undefined
          ? undefined
          : referenced !== undefined
            ? () => referenced
            : stream === undefined
              ? () => key
              : () => `${key}, which has no object number, in ${stream()}`;
      const used = this.named(naming, () => {
        // The Default space's own object is read and counted in its part, so that a Default space refused for it is ignored as one past the bound in what it reads.
        const resolved = this.part(() => {
          const replacement = this.uncounted(value);
          if (replacement === undefined) {
            return undefined;
          }
          this.note(replacement, value?.kind === 'reference' ? value : undefined);
          this.checkDepth(scope.depth + 1);
          return this.build(replacement, resources, { depth: scope.depth + 1, defaults: false });
        });
        if (resolved !== undefined) {
          if (resolved.converter?.components === DEVICE_COMPONENTS[family]) {
            return resolved;
          }
          this.warn('default-space-unusable', `the Default space for ${family} is not a colour space of ${String(DEVICE_COMPONENTS[family])} components`);
        }
        return undefined;
      });
      if (used !== undefined) {
        return used;
      }
    }
    return holdingNothing(this.device(family), this.converted);
  }

  private resolved(space: PdfObject | undefined, resources: PdfDictionaryEntries | undefined, scope: Scope): Resolved {
    this.checkDepth(scope.depth);
    // Spaces where Default spaces apply are kept, a name given directly by its family, unless longer than any name need be, and any other space, a name given through a reference among them, by its object; the others are parts of a kept space, whose reading counts what they read.
    if (!scope.defaults) {
      let failure: Unreadable | undefined = undefined;
      const built = this.part(() => {
        const read = this.readOrError(space);
        failure = failureOf(read);
        const value = objectOf(read);
        return value === undefined ? undefined : this.build(value, resources, scope);
      });
      if (built === undefined) {
        this.warn('colour-space-unreadable', 'the colour space is missing', failure);
        return UNREADABLE;
      }
      return built;
    }
    // Whether this space names a colorant `omitColorants` names is found apart from the space around it, which then names one too.
    const outerNames = this.namesOmitted;
    this.namesOmitted = false;
    try {
      return this.keptResolved(space, resources, scope);
    } finally {
      this.namesOmitted ||= outerNames;
    }
  }

  // A space where Default spaces apply, kept, or found kept, under its key.
  private keptResolved(space: PdfObject | undefined, resources: PdfDictionaryEntries | undefined, scope: Scope): Resolved {
    // Every object a kept space reads, the space itself among them unless it is a name, and every stream it decodes is counted in its reading.
    const reading: Reading = { objects: new Map(), first: new Map(), bytes: 0, held: 0, chain: { bytes: 0, held: 0 } };
    const keyed: KeyFound = { key: undefined };
    let failure: Unreadable | undefined = undefined;
    // A space read through a reference, here or by the caller, is remembered as refused under that reference, which stays the same however often the document parses the space again.
    const at = space?.kind === 'reference' ? keyOf(space) : scope.reference;
    const { drops } = this.ledger;
    const outerDeepest = this.deepest;
    this.deepest = scope.depth;
    this.ledger.startAlone();
    // The decodes of this space take through a count of their own, so that a space built inside it, once kept, gives back only what its own decodes took.
    const outerDecodeHeld = this.decodeHeld;
    const decodeHeld = this.options.held === undefined ? undefined : new TakenCount(this.options.held);
    this.decodeHeld = decodeHeld;
    const giveBack = (): void => {
      if (decodeHeld !== undefined && decodeHeld.bytes > 0) {
        decodeHeld.release(decodeHeld.bytes);
      }
    };
    try {
      let found: { readonly known: KeptSpace } | { readonly built: Resolved } | undefined;
      try {
        found = this.within(reading, () => {
          // The space is counted once its key is found, so that a space refused for what reading it alone counts is kept under that key and not read again.
          const read = this.uncountedOrError(space);
          failure = failureOf(read);
          const value = objectOf(read);
          if (value === undefined) {
            return undefined;
          }
          // A family name given through a reference counts the name object it reads, which the name given directly does not, so it is kept under that object, apart from the name, as a space array is kept under its object.
          const name = value.kind === 'name' && value.bytes.byteLength <= MAX_NAME_BYTES ? latin1(value.bytes) : undefined;
          keyed.key = value.kind !== 'name' ? value : name === undefined ? undefined : space?.kind === 'reference' ? value : name;
          const known = keyed.key === undefined ? undefined : this.known(keyed.key, at, resources);
          if (known !== undefined) {
            return { known };
          }
          if (space?.kind === 'reference' || value.kind !== 'name') {
            this.note(value, space?.kind === 'reference' ? space : undefined);
          }
          return { built: this.build(value, resources, scope) };
        });
      } catch (error: unknown) {
        if (!(error instanceof PastSpaceBytesError)) {
          throw error;
        }
        this.refuse();
        return this.keepRefused(keyed.key, at, resources, this.deepest - scope.depth);
      }
      if (found === undefined) {
        this.warn('colour-space-unreadable', 'the colour space is missing', failure);
        return UNREADABLE;
      }
      if ('known' in found) {
        // A space found kept nests as many levels below the level it is met at, and leaves what a resolver that kept nothing would keep, as building it there would.
        this.checkDepth(scope.depth + found.known.height);
        this.ledger.resumeAlone(found.known.alone);
        return found.known.resolved;
      }
      const { built } = found;
      // The one accounting point: a kept space counts what its parts name, and at least what it read, so that a buffer no part names is counted all the same; what it read is counted without the profiles it would add to those a resolver that kept nothing would hold, each at what it counts.
      const added = this.ledger.aloneAdded(built);
      // The kept spaces count it in the same way from what they hold: what it read beside the profiles they already held, without the profiles it adds to them.
      const kept = Math.max(keptBytesOf(built), reading.bytes - reading.held - this.ledger.freshProfiles(built).bytes);
      // What its decodes took is given back right before the kept spaces take what they count, its decoded data among it, so that the data is never counted twice.
      giveBack();
      return this.keep(
        keyed.key,
        at,
        resources,
        { ...built, bytes: Math.max(built.bytes, reading.bytes - added), kept },
        this.deepest - scope.depth,
        this.ledger.drops !== drops,
      );
    } finally {
      this.deepest = Math.max(outerDeepest, this.deepest);
      this.decodeHeld = outerDecodeHeld;
      // A space refused or whose build throws keeps nothing its decodes took.
      giveBack();
    }
  }

  // Throws for a space nested at `depth`, past MAX_SPACE_DEPTH.
  private checkDepth(depth: number): void {
    this.deepest = Math.max(this.deepest, depth);
    if (depth > MAX_SPACE_DEPTH) {
      throw new ResourceLimitError('color-space-depth', `colour spaces nest deeper than ${String(MAX_SPACE_DEPTH)} levels`);
    }
  }

  // Reads and builds, through `work`, a part of the kept space being built, in a reading of its own, which counts each object the part reads once for itself, though another part read it too: parts nested in one another each build arrays of their own from what they read, such as the tints of each DeviceN space in a chain naming one array of colorants. What the part read is added to the reading around it once it is built; a part refused because what has been read or built passes KEPT_SPACE_BYTES holds nothing, so what it read leaves the count of the space it belongs to, and it is unreadable. Undefined when `work` finds nothing to read.
  private part(work: () => Resolved | undefined): Resolved | undefined {
    const outer = this.reading;
    const part: Reading = { objects: new Map(), first: new Map(), bytes: 0, held: 0, chain: outer?.chain ?? { bytes: 0, held: 0 } };
    let built: Resolved | undefined;
    try {
      built = this.within(part, work);
    } catch (error: unknown) {
      if (!(error instanceof PastSpaceBytesError)) {
        throw error;
      }
      part.chain.bytes -= part.bytes;
      part.chain.held -= part.held;
      this.refuse();
      return UNREADABLE;
    }
    if (outer !== undefined) {
      outer.bytes += part.bytes;
      outer.held += part.held;
    }
    return built;
  }

  // Keeps `resolved` under `key`, unless there is none, in the kept spaces (KeptSpaceLedger `keep`), and refuses it instead when it alone, with the profiles it would keep, counts more than KEPT_SPACE_BYTES; `height` is the levels its build nested below it, and `dropped` whether the kept spaces were dropped since its build began.
  private keep(
    key: PdfObject | string | undefined,
    at: string | undefined,
    resources: PdfDictionaryEntries | undefined,
    resolved: Resolved,
    height: number,
    dropped: boolean,
  ): Resolved {
    if (key === undefined) {
      return resolved;
    }
    const held = this.ledger.keep(key, resources, resolved, height, dropped, this.placement());
    if (held === undefined) {
      this.refuse();
      return this.keepRefused(key, at, resources, height);
    }
    return held;
  }

  // Remembers the space under `key`, unless there is none, as refused (KeptSpaceLedger `keepRefused`).
  private keepRefused(key: PdfObject | string | undefined, at: string | undefined, resources: PdfDictionaryEntries | undefined, height: number): Resolved {
    if (key !== undefined) {
      this.ledger.keepRefused(key, at, resources, height, this.placement());
    }
    return UNREADABLE;
  }

  // The space kept, or remembered as refused, under `key` or `at` (KeptSpaceLedger `known`), noting whether it names a colorant `omitColorants` names.
  private known(key: PdfObject | string, at: string | undefined, resources: PdfDictionaryEntries | undefined): KeptSpace | undefined {
    const known = this.ledger.known(key, at, resources, this.placement());
    if (known.namesOmitted) {
      this.namesOmitted = true;
    }
    return known.found;
  }

  // Where a space resolved now is kept: the mode, its NamedColorants, and whether it or a part of it names a colorant `omitColorants` names.
  private placement(): Placement {
    return { mode: this.mode, colorants: this.colorants, namesOmitted: this.namesOmitted };
  }

  private build(value: PdfObject | undefined, resources: PdfDictionaryEntries | undefined, scope: Scope): Resolved {
    const familyObject = value?.kind === 'array' ? this.read(value.items[0]) : value;
    if (familyObject?.kind !== 'name') {
      this.warn('colour-space-unreadable', 'the colour space is neither a family name nor an array beginning with one');
      return UNREADABLE;
    }
    const family = familyName(familyObject.bytes);
    const items = value?.kind === 'array' ? value.items : [];
    if (family === 'DeviceGray' || family === 'DeviceRGB' || family === 'DeviceCMYK') {
      return this.deviceSpace(family, resources, scope);
    }
    if (family === 'Pattern') {
      // 8.6.6.2: [/Pattern underlying] gives the space of an uncoloured tiling pattern's colour; its Default space applies (8.6.5.6).
      const underlying = items[1] === undefined ? undefined : this.resolved(items[1], resources, { depth: scope.depth + 1, defaults: scope.defaults });
      if (underlying !== undefined && underlying.converter === undefined && underlying.space.kind !== 'omitted') {
        this.warn('colour-space-unreadable', 'the underlying space of a Pattern space is not a colour space');
      }
      return {
        space: {
          kind: 'pattern',
          underlying: underlying?.space.kind === 'colour' ? underlying.space : underlying?.space.kind === 'omitted' ? 'omitted' : undefined,
        },
        converter: undefined,
        bytes: underlying?.bytes ?? 0,
        kept: underlying === undefined ? 0 : keptBytesOf(underlying),
        profiles: underlying?.profiles ?? [],
      };
    }
    if (family === 'ICCBased') {
      return this.icc(items[1], resources, scope);
    }
    if (family === 'CalGray' || family === 'CalRGB') {
      return this.calibrated(family, items[1]);
    }
    if (family === 'Lab') {
      return this.lab(items[1]);
    }
    if (family === 'Indexed') {
      return this.indexed(items, resources, scope);
    }
    if (family === 'Separation' || family === 'DeviceN') {
      return this.special(family, items, resources, scope);
    }
    this.warn('colour-space-unreadable', `${quotedName(familyObject.bytes)} is not a colour space family`);
    return UNREADABLE;
  }

  private icc(value: PdfDirectObject | undefined, resources: PdfDictionaryEntries | undefined, scope: Scope): Resolved {
    // ISO 32000-1:2008, 8.6.5.5, Table 66: N is 1, 3 or 4, Range defaults to 0 to 1 for each component, and Alternate, or else the device space of N components, is used for a profile the reader cannot use.
    const streamRead = this.readOrError(value);
    const stream = objectOf(streamRead);
    const dictionary = stream?.kind === 'stream' ? stream.dictionary : undefined;
    const componentsRead = this.readOrError(dictionary?.get(N));
    const components = numberOf(objectOf(componentsRead));
    if (stream?.kind !== 'stream' || dictionary === undefined || (components !== 1 && components !== 3 && components !== 4)) {
      this.warn('colour-space-unreadable', 'an ICCBased space has no profile stream with N of 1, 3 or 4', failureOf(streamRead, componentsRead));
      return UNREADABLE;
    }
    const given = this.numbers(dictionary.get(RANGE), components * 2);
    const referenceKey = value?.kind === 'reference' ? `${String(value.objectNumber)} ${String(value.generation)} ${given?.join(' ') ?? 'default'}` : undefined;
    const known = referenceKey === undefined ? undefined : this.ledger.profile(referenceKey);
    if (known !== undefined) {
      // A profile found kept counts the decoded bytes decoding it would count, so that a space sharing it with a kept space counts what it counts alone; they are bytes the kept spaces hold, so they drop none of them. Its parsed size needs no check: a space that kept it counted it within KEPT_SPACE_BYTES, and no other kept space is counted in the build of a space that reads a profile.
      this.count(known.decoded, known.decoded);
      return { space: colourSpace(known.converter, this.converted), converter: known.converter, bytes: 0, profiles: [known] };
    }
    try {
      const data = this.decoded(stream);
      const profile = parseIccProfile(data);
      const bytes = profileBytes(profile);
      this.ledger.check(bytes);
      if (colorSpaceChannels(profile.header.colorSpace) !== components) {
        throw new InvalidProfileError(
          `the profile has ${String(colorSpaceChannels(profile.header.colorSpace))} components and N is ${String(components)}`,
          'channel-mismatch',
          { offset: 16 },
        );
      }
      // Table 66 requires Range to match the profile, so a profile whose data is Lab takes the range of Lab values, L* from 0 to 100 and a* and b* from -128 to 127, when Range is absent.
      const ranges = given ?? (profile.header.colorSpace === 'Lab' ? LAB_DATA_RANGES : unitRanges(components));
      const converter = this.transform({ kind: 'icc', profile }, components, ranges);
      return referenceKey === undefined
        ? { space: colourSpace(converter, this.converted), converter, bytes, profiles: [] }
        : { space: colourSpace(converter, this.converted), converter, bytes: 0, profiles: [{ key: referenceKey, converter, bytes, decoded: data.byteLength }] };
    } catch (error: unknown) {
      if (!unusable(error)) {
        throw error;
      }
      this.warn('icc-profile-unusable', detailOf(error), error);
    }
    // The Alternate's own object is read and counted in its part, so that an Alternate refused for it is ignored as one past the bound in what it reads.
    const alternate = this.part(() => {
      const object = this.read(dictionary.get(ALTERNATE));
      if (object === undefined) {
        return undefined;
      }
      this.checkDepth(scope.depth + 1);
      return this.build(object, resources, { depth: scope.depth + 1, defaults: false });
    });
    if (alternate?.converter?.components === components) {
      return alternate;
    }
    return holdingNothing(this.device(deviceOf(components)), this.converted);
  }

  private calibrated(family: 'CalGray' | 'CalRGB', value: PdfDirectObject | undefined): Resolved {
    // ISO 32000-1:2008, 8.6.5.2 and 8.6.5.3: WhitePoint is required; Gamma defaults to 1 and Matrix to the identity.
    const dictionaryRead = this.readOrError(value);
    const dictionary = dictionaryOf(objectOf(dictionaryRead));
    const white = this.numbersOrError(dictionary?.get(WHITE_POINT), 3);
    const components = family === 'CalGray' ? 1 : 3;
    if (!Array.isArray(white)) {
      // The reason of the dictionary or WhitePoint read that failed, if one did.
      this.warn('calibrated-space-unusable', `${family} has no WhitePoint of three numbers`, failureOf(dictionaryRead, white));
      return holdingNothing(this.device(deviceOf(components)), this.converted);
    }
    try {
      const whitePoint = { x: white[0] ?? 0, y: white[1] ?? 0, z: white[2] ?? 0 };
      let source: ColorSource;
      if (family === 'CalGray') {
        source = { kind: 'calGray', whitePoint, gamma: numberOf(this.read(dictionary?.get(GAMMA))) ?? 1 };
      } else {
        const gamma = this.numbers(dictionary?.get(GAMMA), 3) ?? [1, 1, 1];
        const matrix = this.numbers(dictionary?.get(MATRIX), 9) ?? [1, 0, 0, 0, 1, 0, 0, 0, 1];
        source = {
          kind: 'calRGB',
          whitePoint,
          gamma: [gamma[0] ?? 1, gamma[1] ?? 1, gamma[2] ?? 1],
          matrix: [
            matrix[0] ?? 1,
            matrix[1] ?? 0,
            matrix[2] ?? 0,
            matrix[3] ?? 0,
            matrix[4] ?? 1,
            matrix[5] ?? 0,
            matrix[6] ?? 0,
            matrix[7] ?? 0,
            matrix[8] ?? 1,
          ],
        };
      }
      return holdingNothing(this.transform(source, components, unitRanges(components)), this.converted);
    } catch (error: unknown) {
      if (!unusable(error)) {
        throw error;
      }
      this.warn('calibrated-space-unusable', detailOf(error), error);
    }
    return holdingNothing(this.device(deviceOf(components)), this.converted);
  }

  private lab(value: PdfDirectObject | undefined): Resolved {
    // ISO 32000-1:2008, 8.6.5.4, Table 65: L* is 0 to 100, Range bounds a* and b*, -100 to 100 by default, and the components decode to XYZ under the space's WhitePoint, which is then adapted to the PCS white as CalGray and CalRGB are (ICC.1:2022, Annex E.3).
    const dictionaryRead = this.readOrError(value);
    const dictionary = dictionaryOf(objectOf(dictionaryRead));
    const white = this.numbersOrError(dictionary?.get(WHITE_POINT), 3);
    const [whiteX = 0, whiteY = 0, whiteZ = 0] = Array.isArray(white) ? white : [];
    if (!(whiteX > 0 && whiteY === 1 && whiteZ > 0)) {
      this.warn('colour-space-unreadable', 'a Lab space has no WhitePoint with positive X and Z and Y of 1', failureOf(dictionaryRead, white));
      return UNREADABLE;
    }
    const whitePoint = { x: whiteX, y: whiteY, z: whiteZ };
    const range = this.numbers(dictionary?.get(RANGE), 4) ?? [-100, 100, -100, 100];
    const ranges = [0, 100, ...range];
    const toSrgb = destinationEvaluator(this.srgb(), 'relativeColorimetric', 'icc');
    const converter: Converter = {
      components: 3,
      ranges,
      convert: values => {
        // 8.6.5.4: X = XW × g(L*/116 + 16/116 + a*/500) and likewise for Y and Z, which is labToXyz's D50 result rescaled to the WhitePoint.
        const xyz = labToXyz([
          clamped(values[0] ?? 0, 0, 100),
          clamped(values[1] ?? 0, ranges[2] ?? 0, ranges[3] ?? 0),
          clamped(values[2] ?? 0, ranges[4] ?? 0, ranges[5] ?? 0),
        ]);
        const underWhite = [((xyz[0] ?? 0) * whiteX) / D50.x, ((xyz[1] ?? 0) * whiteY) / D50.y, ((xyz[2] ?? 0) * whiteZ) / D50.z];
        const rgb = toSrgb({ space: 'XYZ', values: adapt(underWhite, whitePoint) });
        return packed(rgb[0] ?? 0, rgb[1] ?? 0, rgb[2] ?? 0);
      },
    };
    return holdingNothing(converter, this.converted);
  }

  private indexed(items: ReadonlyArray<PdfDirectObject>, resources: PdfDictionaryEntries | undefined, scope: Scope): Resolved {
    // ISO 32000-1:2008, 8.6.6.3: [/Indexed base hival lookup]; the base's Default space applies (8.6.5.6).
    const base = this.resolved(items[1], resources, { depth: scope.depth + 1, defaults: scope.defaults });
    if (base.space.kind === 'none') {
      return none(1, true);
    }
    if (base.space.kind === 'omitted') {
      return omitted(1, true);
    }
    const hivalRead = this.readOrError(items[2]);
    const hival = objectOf(hivalRead);
    const lookupRead = this.readOrError(items[3]);
    const lookup = objectOf(lookupRead);
    let table: Uint8Array | undefined;
    let undecoded: Unreadable | undefined = undefined;
    try {
      table = lookup?.kind === 'string' ? lookup.bytes : lookup?.kind === 'stream' ? this.decoded(lookup) : undefined;
    } catch (error: unknown) {
      if (!unreadable(error)) {
        throw error;
      }
      undecoded = error;
    }
    const baseConverter = base.converter;
    // 8.6.6.3: hival is an integer from 0 to 255 and the lookup holds m × (hival + 1) bytes. The warning carries the reason of the hival or lookup read, or the lookup decode, that failed, and never one of the base, which warns of its own.
    if (baseConverter === undefined || hival?.kind !== 'integer' || hival.value < 0 || hival.value > 255 || table === undefined) {
      this.warn('colour-space-unreadable', 'an Indexed space has no usable base, hival or lookup', failureOf(hivalRead, lookupRead, undecoded));
      return UNREADABLE;
    }
    const entries = hival.value + 1;
    const width = baseConverter.components;
    // Only the bytes the entries use, copied, so that the space does not hold the rest of the stream or file they lie in; a short lookup is padded with zeros, as Ghostscript 10.05.1 and MuPDF 1.25.1 read it, keeping the entries it has.
    // The lookup and the palette of 32-bit colours it is converted into, counted before they are made.
    const bytes = base.bytes + width * entries + entries * 4;
    const kept = keptBytesOf(base) + width * entries + entries * 4;
    this.ledger.check(bytes, bytes - kept);
    const lookupBytes = new Uint8Array(width * entries);
    lookupBytes.set(table.subarray(0, lookupBytes.length));
    if (table.length < lookupBytes.length) {
      this.warn('indexed-lookup-short', `the Indexed lookup holds ${String(table.length)} of the ${String(lookupBytes.length)} bytes its entries use`);
    }
    let palette: Int32Array | undefined;
    const converter: Converter = {
      components: 1,
      ranges: [0, hival.value],
      // 8.9.5.2, Table 90: an Indexed image's samples are indices, from 0 to 2^n − 1 by default.
      defaultDecode: bitsPerComponent => [0, (1 << bitsPerComponent) - 1],
      convert: values => {
        if (palette === undefined) {
          // Each entry converted once: its bytes "scaled to the range of the corresponding colour component in the base colour space" (8.6.6.3).
          palette = new Int32Array(entries);
          const components = new Float64Array(width);
          for (let entry = 0; entry < entries; entry++) {
            for (let component = 0; component < width; component++) {
              const minimum = baseConverter.ranges[component * 2] ?? 0;
              const maximum = baseConverter.ranges[component * 2 + 1] ?? 1;
              components[component] = minimum + ((lookupBytes[entry * width + component] ?? 0) / 255) * (maximum - minimum);
            }
            palette[entry] = baseConverter.convert(components);
          }
        }
        // 8.6.6.3: an index "shall be rounded to the nearest integer" and one outside 0 to hival "adjusted to the nearest value within that range".
        const index = Math.floor(clamped(values[0] ?? 0, 0, hival.value) + 0.5);
        return palette[Math.min(index, hival.value)] ?? 0;
      },
    };
    return { space: colourSpace(converter, this.converted), converter, bytes, kept, profiles: base.profiles };
  }

  private special(
    family: 'Separation' | 'DeviceN',
    items: ReadonlyArray<PdfDirectObject>,
    resources: PdfDictionaryEntries | undefined,
    scope: Scope,
  ): Resolved {
    const names = this.read(items[1]);
    const nameObjects =
      family === 'Separation' ? (names?.kind === 'name' ? [names] : undefined) : names?.kind === 'array' ? names.items.map(item => this.read(item)) : undefined;
    const colorants = nameObjects?.map(item => (item?.kind === 'name' ? latin1(item.bytes) : undefined));
    if (colorants === undefined || colorants.length === 0 || colorants.some(name => name === undefined)) {
      this.warn('colour-space-unreadable', `a ${family} space has no colorant names`);
      return UNREADABLE;
    }
    // The colorants left out apply where Default spaces do, so never inside a Default space or an ICCBased space's Alternate.
    const omitting = scope.defaults ? this.options.omitColorants : undefined;
    const decided =
      names === undefined
        ? undefined
        : omitting?.omission(family, names, () => (nameObjects ?? []).flatMap(item => (item?.kind === 'name' ? [item.bytes] : [])));
    if (decided !== undefined && decided.kind !== 'untouched') {
      this.namesOmitted = true;
    }
    const omission = this.colorants === 'left-out' ? decided : undefined;
    if (family === 'Separation') {
      // ISO 32000-1:2008, 8.6.6.4: None "shall never produce any visible output", and All applies the tint "to all available colorants at once", the alternate space and tint transform ignored for both; on sRGB, every colorant at the tint is the grey 1 − tint, as Ghostscript 10.05.1 draws it.
      if (colorants[0] === 'None') {
        return none(1, false);
      }
      if (omission?.kind === 'whole') {
        return omitted(1, false);
      }
      if (colorants[0] === 'All') {
        const converter: Converter = {
          components: 1,
          ranges: unitRanges(1),
          convert: values => packed(1 - (values[0] ?? 0), 1 - (values[0] ?? 0), 1 - (values[0] ?? 0)),
        };
        return holdingNothing(converter, this.converted);
      }
    }
    // 8.6.6.5: a None component "shall never be painted", so a DeviceN space of None components alone paints nothing, as a Separation None does.
    if (colorants.every(name => name === 'None')) {
      return none(colorants.length, false);
    }
    if (omission?.kind === 'whole') {
      return omitted(colorants.length, false);
    }
    // 8.6.6.4 and 8.6.6.5: a device without the colorants paints the alternate space's colour the tint transform gives, which compositing in sRGB always does; the alternate's Default space then applies, the alternate being "actually selected" (8.6.5.6).
    // The alternate is a conversion, not a paint, so it is resolved with the named colorants drawn (NamedColorants `drawn`), and an alternate that is itself a space of colorants, which 8.6.6.4 and 8.6.6.5 forbid, is never left out.
    const outerColorants = this.colorants;
    this.colorants = 'drawn';
    let alternate: Resolved;
    try {
      alternate = this.resolved(items[2], resources, { depth: scope.depth + 1, defaults: scope.defaults });
    } finally {
      this.colorants = outerColorants;
    }
    const alternateConverter = alternate.converter;
    const functionBytes = { bytes: 0 };
    // What the space holds so far, checked as the function's objects are read, and again once its function objects are counted, which happens only once they are built.
    const held = (): void => {
      this.ledger.check(alternate.bytes + functionBytes.bytes, alternate.bytes - keptBytesOf(alternate));
    };
    let tint: PdfFunction | undefined;
    let cost = 0;
    let failure: unknown = undefined;
    try {
      const transform = items[3];
      if (transform !== undefined) {
        ({ fn: tint, cost } = builtFunction(transform, {
          // An object of the tint transform that cannot be read fails its build with the error that says why, where one that is null is an absent entry (`functionReads`).
          read: value => this.readOrThrow(value),
          counted: object => this.countOf(object),
          decoded: stream => ({ data: this.decoded(stream), written: 0 }),
          charges: 'values',
          held: functionBytes,
          check: held,
        }));
      }
    } catch (error: unknown) {
      if (!unusable(error)) {
        throw error;
      }
      failure = error;
    }
    // ISO 32000-1:2008, 8.6.6.4 and 8.6.6.5: the warning carries the reason of the error the tint transform's build failed with; an alternate space that cannot be read warns of its own.
    if (alternateConverter === undefined || tint === undefined) {
      this.warn('colour-space-unreadable', `a ${family} space has no usable alternate space or tint transform`, failure);
      return UNREADABLE;
    }
    const tintTransform = tint;
    const zeroed = omission?.kind === 'partly' ? this.zeroedComponents(items, omission.named, nameObjects ?? []) : undefined;
    // A tint transform fails as colours are converted, after the space was resolved, so its warning keeps the name the space was resolved under, as a string, so that the kept space holds nothing the name was read from.
    const label = this.naming?.();
    const naming = label === undefined ? undefined : () => label;
    const inputs = colorants.length;
    const outputs = new Float64Array(alternateConverter.components);
    const tints: Array<number> = Array.from({ length: inputs }, () => 0);
    let failed = false;
    const converter: Converter = {
      components: inputs,
      ranges: unitRanges(inputs),
      convert: values => {
        for (let component = 0; component < inputs; component++) {
          tints[component] = values[component] ?? 0;
        }
        if (zeroed !== undefined) {
          for (const component of zeroed) {
            tints[component] = 0;
          }
        }
        // Each evaluation charges the operation what the content interpreter's tint transforms charge for it.
        const meter = currentMeter();
        meter.charge(cost);
        let result: ReadonlyArray<number> | undefined;
        try {
          result = tintTransform(tints);
        } catch (error: unknown) {
          if (!unusable(error)) {
            throw error;
          }
          meter.charge(FAILED_EVALUATION_BYTES);
          if (!failed) {
            failed = true;
            this.warn('tint-transform-failed', detailOf(error), error, errorReason(error), naming);
          }
        }
        // The outputs clipped to the alternate space's ranges, a missing one at its minimum.
        for (let component = 0; component < outputs.length; component++) {
          const minimum = alternateConverter.ranges[component * 2] ?? 0;
          const maximum = alternateConverter.ranges[component * 2 + 1] ?? 1;
          outputs[component] = clamped(result?.[component] ?? minimum, minimum, maximum);
        }
        return alternateConverter.convert(outputs);
      },
    };
    return {
      space: colourSpace(converter, this.converted),
      converter,
      bytes: alternate.bytes + functionBytes.bytes,
      kept: keptBytesOf(alternate) + functionBytes.bytes,
      profiles: alternate.profiles,
    };
  }

  // The components at `named` of a DeviceN space left out in part, whose tints are taken as 0, or undefined, with a `colorant-not-omitted` warning naming the space, where a tint of 0 cannot be relied on to leave a named colorant out, as `RenderColoursOptions.omitColorants` lists; `colorants` are the space's component names.
  private zeroedComponents(
    items: ReadonlyArray<PdfDirectObject>,
    named: ReadonlyArray<number>,
    colorants: ReadonlyArray<PdfObject | undefined>,
  ): Array<number> | undefined {
    const why = this.zeroKept(items, named, colorants);
    if (why === undefined) {
      return [...named];
    }
    this.warn('colorant-not-omitted', `the DeviceN space is drawn with its named colorants, since ${why}`);
    return undefined;
  }

  // Why a tint of 0 cannot leave the named components of a DeviceN space out, or undefined when it can; it reads only the entries it decides from, none of them walked or counted, and no item of Components before its length is checked, so that its work does not grow with what those objects hold.
  private zeroKept(items: ReadonlyArray<PdfDirectObject>, named: ReadonlyArray<number>, colorants: ReadonlyArray<PdfObject | undefined>): string | undefined {
    const namedBytes = named.flatMap(index => {
      const colorant = colorants[index];
      return colorant?.kind === 'name' ? [colorant.bytes] : [];
    });
    // ISO 32000-1:2008, 8.6.6.5, Table 71: the attributes dictionary, whose Subtype NChannel gives process components in its Process dictionary, which hold their values "in their natural form" for an additive space; "Any component not specified in the process dictionary shall be considered to be a spot colorant".
    const attributes = this.attempt(items[4]);
    if (attributes === 'unreadable' || (attributes !== undefined && attributes.kind !== 'dictionary')) {
      return 'its attributes dictionary cannot be read';
    }
    const subtype = this.attempt(attributes?.entries.get(SUBTYPE_ENTRY));
    if (subtype === 'unreadable') {
      return "its attributes dictionary's Subtype cannot be read";
    }
    if (attributes !== undefined && subtype?.kind === 'name' && nameIs(subtype.bytes, 'NChannel')) {
      const process = this.attempt(attributes.entries.get(PROCESS));
      if (process === 'unreadable' || (process !== undefined && process.kind !== 'dictionary')) {
        return 'its Process dictionary cannot be read';
      }
      if (process !== undefined) {
        const components = this.attempt(process.entries.get(COMPONENTS));
        if (components === 'unreadable' || components?.kind !== 'array' || components.items.length > MAX_PROCESS_COMPONENTS) {
          return 'its Process dictionary has no Components of at most 4 names';
        }
        const listed = new Set<string>();
        for (const item of components.items) {
          const component = this.uncounted(item);
          if (component?.kind !== 'name') {
            return 'its Process dictionary has no Components of at most 4 names';
          }
          if (component.bytes.length <= MAX_NAME_BYTES) {
            listed.add(latin1(component.bytes));
          }
        }
        const processColorant = namedBytes.find(bytes => listed.has(latin1(bytes)));
        if (processColorant !== undefined) {
          const space = this.attempt(process.entries.get(COLOR_SPACE));
          if (space === 'unreadable' || space === undefined) {
            return "its Process dictionary's ColorSpace cannot be read";
          }
          if (!this.isCmykSpace(space)) {
            return `its Process dictionary lists ${quotedName(processColorant)} as a component of a process colour space that is not CMYK`;
          }
        }
      }
    }
    // ISO 32000-1:2008, 7.10.1: an input outside the Domain is clipped to it, so a component whose Domain does not contain 0, its minimum above 0 or its maximum below 0, never takes 0; only the bounds of each named component are read, and a Domain that cannot be read is left to the function's build.
    const transform = this.attempt(items[3]);
    const domain = transform === 'unreadable' ? undefined : this.attempt(dictionaryOf(transform)?.get(DOMAIN));
    if (domain !== 'unreadable' && domain?.kind === 'array' && domain.items.length >= colorants.length * 2) {
      for (const index of named) {
        const minimum = numberOf(this.uncounted(domain.items[index * 2]));
        const maximum = numberOf(this.uncounted(domain.items[index * 2 + 1]));
        const colorant = colorants[index];
        if (((minimum !== undefined && minimum > 0) || (maximum !== undefined && maximum < 0)) && colorant?.kind === 'name') {
          return `its tint transform's Domain for ${quotedName(colorant.bytes)} does not contain 0`;
        }
      }
    }
    return undefined;
  }

  // Whether a Process dictionary's ColorSpace is a CMYK space: DeviceCMYK as a name or an array of that name alone, or an ICCBased space whose stream's N is 4.
  private isCmykSpace(space: PdfObject): boolean {
    if (space.kind === 'name') {
      return nameIs(space.bytes, 'DeviceCMYK');
    }
    if (space.kind !== 'array') {
      return false;
    }
    const family = this.uncounted(space.items[0]);
    if (family?.kind !== 'name') {
      return false;
    }
    if (space.items.length === 1) {
      return nameIs(family.bytes, 'DeviceCMYK');
    }
    const stream = nameIs(family.bytes, 'ICCBased') ? this.uncounted(space.items[1]) : undefined;
    return stream?.kind === 'stream' && numberOf(this.uncounted(stream.dictionary.get(N))) === 4;
  }

  // The object `value` names, not counted, since nothing kept holds what these reads find: undefined for an absent or null one, and `unreadable` for one that cannot be read.
  private attempt(value: PdfObject | undefined): PdfObject | undefined | 'unreadable' {
    if (value?.kind !== 'reference') {
      return value?.kind === 'null' ? undefined : value;
    }
    let object: PdfObject | undefined;
    try {
      object = this.document.objects.deref(value);
    } catch (error: unknown) {
      if (!unreadable(error)) {
        throw error;
      }
      return 'unreadable';
    }
    if (object === undefined || object.kind === 'null') {
      return undefined;
    }
    return object;
  }
}

/** A function object built by core's function reader, with the processed bytes one evaluation of it charges. */
export interface ChargedFunction {
  readonly fn: PdfFunction;
  /** What one evaluation charges, as the content interpreter charges one (`functionEvaluationCost`); an evaluation that fails charges FAILED_EVALUATION_BYTES more. */
  readonly cost: number;
}

// How building a function reads its objects: `read` gives the object a value names, undefined for none; `counted` what an object read is counted as holding (`countedObject`); `decoded` a stream's data, with the bytes its filters wrote where it meters them and 0 where it does not; `charges` what the build charges the running operation for what it reads (`BuildCharges`); `held` gains what the built function is counted as holding, and `check` is called each time it grows.
interface FunctionSource {
  readonly read: (value: PdfObject) => PdfObject | undefined;
  readonly counted: (object: PdfObject) => Counted;
  readonly decoded: (stream: PdfObject & { readonly kind: 'stream' }) => DecodedStream;
  readonly charges: BuildCharges;
  readonly held: { bytes: number };
  readonly check: () => void;
}

// What building a function charges the running operation for what it reads, besides what decoding a stream charges: `values` one byte for each value of a direct `value` before the build and of each object read through a reference the first time it is read, before the function reader builds from it; `counted` what each read adds to what the build counts, before the build goes on: a direct `value` at what it counts before the build, each object read through a reference at what it counts each time it is read, and each stream's data at what it counts beyond the bytes its filters wrote, which the decode charged as they were written.
type BuildCharges = 'values' | 'counted';

// Builds the function `value` through `source`, charging a direct one before the build as `source.charges` says, and adding to `source.held` the function objects and calculator programs built and the values of a direct one, as the content interpreter's tint transforms count each function object and value they read, the objects read through references and the decoded streams already among it. What reading or building throws propagates.
const builtFunction = (value: PdfObject, source: FunctionSource): ChargedFunction => {
  const streams = new WeakMap<PdfObject, Uint8Array>();
  const { resolve, quiet } = functionReads(source, streams);
  const direct = value.kind === 'reference' ? undefined : countedObject(value);
  if (direct !== undefined) {
    currentMeter().charge(source.charges === 'values' ? direct.values : direct.bytes);
  }
  const fn = pdfFunctionReader(resolve, source.charges === 'counted' ? 'charged' : 'uncharged')(value);
  const cost = functionEvaluationCost(value, quiet, streams, source.held);
  source.held.bytes += direct?.bytes ?? 0;
  source.check();
  return { fn, cost };
};

// Thrown once building a function with `chargedFunction` counts more than `buildBytes`.
const pastBuildBytes = (buildBytes: number): ResourceLimitError =>
  new ResourceLimitError('shading-function-bytes', `the function counts more than ${String(buildBytes)} bytes while it is built`);

/**
 * The function object `value` (ISO 32000-1:2008, 7.10) built by core's function reader from `document`'s objects, charging the running operation what the build counts toward its bound as it counts it, each read before the build goes on: `value`, when it is not an indirect object, at what it is counted as holding (`countedObject`) before the build, each object read through a reference at what it is counted as holding each time a function object reads it, before the reader builds from it, and the data of each stream at what it counts, the bytes its filters write charged as they are written; besides that, decoding a stream charges what it charges.
 * The build counts the reads above, an unfiltered stream at its own length and a filtered one at every byte its filters wrote, or its whole decoded buffer where that is more (`functionStreamBytes`), and each function object at 3,072 bytes and each byte of a calculator program at 23 once the function reader has built them, which is not charged, as the colour resolver counts a tint transform. It refuses the function with ResourceLimitError `shading-function-bytes` once that count passes `buildBytes`, the bound a shading's functions are built under, 4 MiB at the default keptStateScaleBytes: as each object is read, before a filter writes output that would pass what the build has left (`meteredFunctionStream`, the document's maxDecodedBytes still applying), once the function objects are counted, and, for a `value` that is not an indirect object and alone counts more, before the build. A refused build has so paid for every read it counted, and is charged nothing more when it is refused.
 * `cost` is what one evaluation charges. What reading or building throws propagates: a ParseError or UnsupportedFeatureError for an object that cannot be read or used, a ResourceLimitError for a function limit, the bound above or the operation's budget.
 */
export const chargedFunction = (document: FontSource, value: PdfObject, buildBytes: number): ChargedFunction => {
  if (value.kind !== 'reference') {
    const direct = countedObject(value);
    if (direct.bytes > buildBytes) {
      currentMeter().charge(direct.bytes);
      throw pastBuildBytes(buildBytes);
    }
  }
  const held = { bytes: 0 };
  return builtFunction(value, {
    read: object => {
      const read = object.kind === 'reference' ? document.objects.deref(object) : object;
      return read?.kind === 'null' ? undefined : read;
    },
    counted: countedObject,
    decoded: stream => meteredFunctionStream(document, stream, buildBytes - held.bytes, buildBytes),
    charges: 'counted',
    held,
    check: () => {
      if (held.bytes > buildBytes) {
        throw pastBuildBytes(buildBytes);
      }
    },
  });
};

// Reads a function's objects, each once and each stream decoded, so that the function reader builds it and its evaluation cost is found, adding to `source.held` what each object read through a reference is counted as holding (`countedObject`, the values the built function copies from it) and its decoded bytes, and recording each stream's data in `streams`. `resolve`, which the function reader uses, counts an object again each time it reads it again, since the reader reads each entry of a function object once and builds an indirect function object once, and a function object built from an array that several of them name copies it for itself; `quiet`, which finding the evaluation cost uses, gives what was read without counting it again.
const functionReads = (source: FunctionSource, streams: WeakMap<PdfObject, Uint8Array>): FunctionReads => {
  const { held, check } = source;
  const read = new Map<string, { readonly object: PdfObject; readonly bytes: number }>();
  const first = (value: PdfObject, key: string | undefined): PdfObject => {
    // ISO 32000-1:2008, 7.3.10: "an indirect reference to an undefined object shall not be considered an error by a conforming reader; it shall be treated as a reference to the null object", which the function reader takes for an absent entry (7.3.7).
    const object: PdfObject = source.read(value) ?? { kind: 'null' };
    const counted = key === undefined ? undefined : source.counted(object);
    const bytes = counted?.bytes ?? 0;
    // An object read through a reference is charged as `source.charges` says before the function reader, which builds each such object once, builds from it; a direct object is its holder's.
    if (counted !== undefined) {
      currentMeter().charge(source.charges === 'values' ? counted.values : counted.bytes);
    }
    held.bytes += bytes;
    check();
    let result = object;
    if (object.kind === 'stream') {
      const decoded = source.decoded(object);
      const { data } = decoded;
      // An unfiltered stream's data is a view of the document's own bytes, which the document holds whatever the space does, so it counts as its own length; a filtered one counts at least its whole buffer, which is all a decode that does not meter its filters' output gives.
      const filter = object.dictionary.get(FILTER);
      const bytes = functionStreamBytes((filter === undefined ? undefined : source.read(filter)) !== undefined, decoded);
      if (source.charges === 'counted') {
        currentMeter().charge(bytes - decoded.written);
      }
      held.bytes += bytes;
      check();
      result = { kind: 'stream', dictionary: object.dictionary, data };
      streams.set(result, data);
    }
    if (key !== undefined) {
      read.set(key, { object: result, bytes });
    }
    return result;
  };
  return {
    resolve: value => {
      const key = keyOf(value);
      const known = key === undefined ? undefined : read.get(key);
      if (known === undefined) {
        return first(value, key);
      }
      if (source.charges === 'counted') {
        currentMeter().charge(known.bytes);
      }
      held.bytes += known.bytes;
      check();
      return known.object;
    },
    quiet: value => {
      const key = keyOf(value);
      return (key === undefined ? undefined : read.get(key)?.object) ?? first(value, key);
    },
  };
};

/** What `functionReads` returns: `resolve` counts an object each time it is read, `quiet` only the first time. */
interface FunctionReads {
  readonly resolve: FunctionResolver;
  readonly quiet: FunctionResolver;
}

const keyOf = (value: PdfObject): string | undefined => (value.kind === 'reference' ? `${String(value.objectNumber)} ${String(value.generation)}` : undefined);

interface Scope {
  readonly depth: number;
  /** Whether Default spaces replace device spaces here: not inside a Default space itself, nor in an ICCBased space's alternate. */
  readonly defaults: boolean;
  /** The indirect object the space at this level was read from, as `keyOf` spells it, when the caller read it and gave its reference; a space given here as a reference is known by that reference instead. */
  readonly reference?: string | undefined;
}
