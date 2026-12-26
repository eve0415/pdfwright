import type { ColourConverter } from '../colour/renderColour.ts';
import type { ImageDescription, NumbersEntry, SampleStream, SoftMaskImage, StencilMaskImage } from './imageDescription.ts';

// ISO 32000-1:2008, 8.9.5, Table 89: the depths a sample may have.
const DEPTHS: ReadonlySet<number> = new Set([1, 2, 4, 8, 16]);

/** An entry of an image's dictionary that is ignored as written, each its own cause of an `image-damaged` warning: the image's Decode array, its colour key, its SMask or Mask entry, and its mask's Decode array and Matte. */
export type IgnoredEntry = 'decode' | 'colour-key' | 'smask' | 'mask' | 'mask-decode' | 'matte';

/** The words a warning names an image's mask by: an SMask (11.6.5.3) is its soft mask, a Mask stream (8.9.6.3) its mask. */
export const maskWords = (kind: 'soft-mask' | 'stencil-mask'): string => (kind === 'soft-mask' ? 'its soft mask' : 'its mask');

/** Why an image is drawn as the placeholder before its data is read. */
export interface Refusal {
  readonly warning: 'image-not-drawn' | 'image-damaged';
  readonly why: string;
}

// What an entry holds when its colour space takes `count` numbers: its numbers, read only when it has that many items; `other-count` when it has another count or is not an array, so that its items are never walked; `not-numbers` when an item is not a finite number; undefined when it is absent.
const numbersOf = (entry: NumbersEntry, count: number): ReadonlyArray<number> | 'other-count' | 'not-numbers' | undefined => {
  if (entry === undefined) {
    return undefined;
  }
  if (entry === 'malformed' || entry.count !== count) {
    return 'other-count';
  }
  return entry.read() ?? 'not-numbers';
};

/** Whether a stream's samples are a JPEG's, 8 bits each on the grid of its frame whatever its dictionary says (ISO 32000-1:2008, 7.4.8). */
export const isJpeg = (stream: SampleStream): boolean => stream.filters.at(-1)?.name === 'DCTDecode';

// Why a stencil behind DCTDecode is refused as one of another depth is: a stencil's samples are one bit each (8.9.6.2), and reading a JPEG's as bits or as a fraction of alpha would draw another shape.
const JPEG_STENCIL = 'DCTDecode samples are 8 bits each, not 1, as a stencil mask needs';

// The two numbers of a Decode array of one component, or [0 1].
const decodePair = (decode: ReadonlyArray<number> | undefined): readonly [number, number] => [decode?.[0] ?? 0, decode?.[1] ?? 1];

/** A mask drawn with an image: its stream and grid, how its samples give alpha, and a soft mask's Matte, one number for each of the image's components, undefined when it has none or it is ignored. */
export interface MaskPlan {
  readonly image: SoftMaskImage | StencilMaskImage;
  readonly decode: readonly [number, number];
  readonly stencil: boolean;
  readonly matte: ReadonlyArray<number> | undefined;
}

/** One image ready to decode: its description, how its samples become cells and colours, and its mask. */
export interface ImagePlan {
  readonly description: ImageDescription;
  /** The colour space for an image that is not a stencil mask. */
  readonly space: ColourConverter | undefined;
  readonly channels: number;
  readonly decode: ReadonlyArray<number> | undefined;
  readonly stencilDecode: readonly [number, number];
  readonly mask: MaskPlan | undefined;
  readonly colourKey: ReadonlyArray<number> | undefined;
}

/**
 * The plan of one image whose colour space is `space`, the paint's resolved one (8.9.5), never read from inline parameters, or undefined for a stencil mask; or why it is drawn as the placeholder: a depth Table 89 does not allow, the image's or its mask's, 16-bit indices, a stencil mask behind DCTDecode, the image or its mask, or a mask behind a filter that cannot be decoded, each entry ignored as written being warned of first.
 * A Decode array or colour key that is not two numbers for each component, a stencil mask, a mask image and an image that reads indices having one, an SMask or Mask of a type Table 89 does not allow, and a Matte that is not one number for each component (11.6.5.3, Table 146) are ignored, and `warn` told why and which entry it ignored. The items of such an array are read, each charged first, only when it has as many as its colour space takes, so that the work of reading them is bounded by the space's components, which the colour resolver bounds.
 */
export const planOf = (
  description: ImageDescription,
  space: ColourConverter | undefined,
  warn: (why: string, entry: IgnoredEntry) => void,
): ImagePlan | Refusal => {
  const { bitsPerComponent } = description;
  const stencil = space === undefined;
  const channels = space?.components ?? 1;
  // Every entry ignored as written is warned of before any refusal, so that the placeholder comes with the warnings of the entries it would have ignored.
  let decode: ReadonlyArray<number> | undefined;
  const decodeNumbers = numbersOf(description.decode, channels * 2);
  if (typeof decodeNumbers === 'string') {
    warn('its Decode array is not two numbers for each colour component, so the default Decode is used', 'decode');
  } else {
    decode = decodeNumbers;
  }
  for (const entry of description.ignoredMasks) {
    warn(
      entry === 'SMask' ? 'its SMask is not a stream, so it is ignored' : 'its Mask is neither a stream nor an array of numbers, so it is ignored',
      entry === 'SMask' ? 'smask' : 'mask',
    );
  }
  let colourKey: ReadonlyArray<number> | undefined;
  let maskDecode: ReadonlyArray<number> | undefined;
  let matte: ReadonlyArray<number> | undefined;
  const given = description.mask;
  if (given?.kind === 'colour-key') {
    const ranges = numbersOf(given.ranges, channels * 2);
    if (ranges === 'not-numbers') {
      warn('its Mask is neither a stream nor an array of numbers, so it is ignored', 'mask');
    } else if (ranges === 'other-count') {
      warn('its colour key Mask is not two numbers for each colour component, so it is ignored', 'colour-key');
    } else {
      colourKey = ranges;
    }
  } else if (given !== undefined && given.kind !== 'undecodable-mask') {
    const maskNumbers = numbersOf(given.decode, 2);
    if (typeof maskNumbers === 'string') {
      warn(`${maskWords(given.kind)}'s Decode array is not two numbers, so the default Decode is used`, 'mask-decode');
    } else {
      maskDecode = maskNumbers;
    }
    const matteNumbers = given.kind === 'soft-mask' ? numbersOf(given.matte, channels) : undefined;
    if (typeof matteNumbers === 'string') {
      warn("its soft mask's Matte is not one number for each colour component, so it is ignored", 'matte');
    } else {
      matte = matteNumbers;
    }
  }
  if (!DEPTHS.has(bitsPerComponent) || (stencil && bitsPerComponent !== 1)) {
    return {
      warning: 'image-not-drawn',
      why: `its BitsPerComponent ${String(bitsPerComponent)} is not ${stencil ? '1, as a stencil mask needs' : '1, 2, 4, 8 or 16'}`,
    };
  }
  if (stencil && isJpeg(description.stream)) {
    return { warning: 'image-not-drawn', why: `its ${JPEG_STENCIL}` };
  }
  if (space?.readsIndices === true && bitsPerComponent === 16) {
    return { warning: 'image-not-drawn', why: 'its 16-bit samples are indices into a lookup, which takes at most 8 bits (8.6.6.3)' };
  }
  if (given?.kind === 'undecodable-mask') {
    return { warning: 'image-not-drawn', why: `${maskWords(given.of)}'s ${given.filter} filter is not decoded` };
  }
  let mask: MaskPlan | undefined;
  if (given !== undefined && given.kind !== 'colour-key') {
    if (!DEPTHS.has(given.bitsPerComponent) || (given.kind === 'stencil-mask' && given.bitsPerComponent !== 1)) {
      return {
        warning: 'image-not-drawn',
        why: `${maskWords(given.kind)}'s BitsPerComponent ${String(given.bitsPerComponent)} is not ${given.kind === 'stencil-mask' ? '1, as a stencil mask needs' : '1, 2, 4, 8 or 16'}`,
      };
    }
    if (given.kind === 'stencil-mask' && isJpeg(given.stream)) {
      return { warning: 'image-not-drawn', why: `${maskWords(given.kind)}'s ${JPEG_STENCIL}` };
    }
    mask = { image: given, decode: decodePair(maskDecode), stencil: given.kind === 'stencil-mask', matte };
  }
  return { description, space, channels, decode, stencilDecode: decodePair(stencil ? decode : undefined), mask, colourKey };
};

/** The Matte of a soft mask in the image's 8-bit codes: a component m maps onto the code 255 × (m − Dmin) / (Dmax − Dmin) through the image's Decode (8.9.5.2), undefined when it is not one number for each component or a Decode range is empty. */
export const matteCodes = (matte: ReadonlyArray<number> | undefined, decode: ReadonlyArray<number>, channels: number): ReadonlyArray<number> | undefined => {
  if (matte?.length !== channels) {
    return undefined;
  }
  const codes: Array<number> = [];
  for (let channel = 0; channel < channels; channel++) {
    const low = decode[channel * 2] ?? 0;
    const high = decode[channel * 2 + 1] ?? 1;
    if (high === low) {
      return undefined;
    }
    codes.push((255 * ((matte[channel] ?? 0) - low)) / (high - low));
  }
  return codes;
};
