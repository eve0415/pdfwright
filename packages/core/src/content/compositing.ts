import type { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import type { PdfDirectObject, PdfObject } from '../object/pdfObject.ts';

import { nameEquals, numberOf } from '../object/objectValues.ts';
import { pdfName } from '../object/pdfObject.ts';
import { chargeItems } from '../operation/itemWork.ts';

const BLEND_MODE = pdfName('BM').bytes;
const FILL_ALPHA = pdfName('ca').bytes;
const STROKE_ALPHA = pdfName('CA').bytes;
const SOFT_MASK = pdfName('SMask').bytes;
const SOFT_MASK_IN_DATA = pdfName('SMaskInData').bytes;

/** Resolves a reference to the object it names, and gives any other value back. */
type Deref = (value: PdfDirectObject | undefined) => PdfObject | undefined;

/** Which parameters of a graphics state composite what is painted with it. */
export interface Compositing {
  readonly blendMode: boolean;
  readonly alpha: boolean;
  readonly softMask: boolean;
}

// ISO 32000-1:2008, 11.3.5, Tables 136 and 137: the standard blend modes.
const BLEND_MODES = [
  'Normal',
  'Compatible',
  'Multiply',
  'Screen',
  'Overlay',
  'Darken',
  'Lighten',
  'ColorDodge',
  'ColorBurn',
  'HardLight',
  'SoftLight',
  'Difference',
  'Exclusion',
  'Hue',
  'Saturation',
  'Color',
  'Luminosity',
];

/** The standard blend mode a name gives, undefined for anything else. A name of any length, which many graphics state dictionaries may refer to, is compared without being decoded. */
export const blendModeOf = (value: PdfObject | undefined): string | undefined => BLEND_MODES.find(mode => nameEquals(value, mode));

// ISO 32000-1:2008, 11.3.5.2, Table 136 makes Compatible the same as Normal, which a mode that no reader recognises is drawn as.
const isBlend = (mode: string | undefined): boolean => mode !== undefined && mode !== 'Normal' && mode !== 'Compatible';

/** Whether the mode that each BM array read selects blends, by its items. */
type BlendArrays = Map<ReadonlyArray<PdfDirectObject>, boolean>;

// ISO 32000-1:2008, Table 58, BM: a name or an array of names, of which 11.6.3 has a reader use "the first blend mode in the array that it recognizes", or Normal.
const blends = (state: PdfDictionaryEntries, deref: Deref, known?: BlendArrays): boolean => {
  const mode = deref(state.get(BLEND_MODE));
  if (mode?.kind !== 'array') {
    return isBlend(blendModeOf(mode));
  }
  let answer = known?.get(mode.items);
  if (answer === undefined) {
    // Content can select one state any number of times, and any number of states can name one array.
    chargeItems(mode.items.length);
    let selected: string | undefined;
    for (const item of mode.items) {
      selected = blendModeOf(deref(item));
      if (selected !== undefined) {
        break;
      }
    }
    answer = isBlend(selected);
    known?.set(mode.items, answer);
  }
  return answer;
};

const translucent = (state: PdfDictionaryEntries, deref: Deref): boolean =>
  [FILL_ALPHA, STROKE_ALPHA].some(name => (numberOf(deref(state.get(name))) ?? 1) < 1);

const masked = (state: PdfDictionaryEntries, deref: Deref): boolean => {
  const mask = deref(state.get(SOFT_MASK));
  return mask !== undefined && mask.kind !== 'null' && !nameEquals(mask, 'None');
};

/** What a graphics state parameter dictionary sets that composites (ISO 32000-1:2008, Table 58): a standard blend mode other than Normal and Compatible, alone or as the first standard one of an array, a constant alpha below 1, or a soft mask other than None. Charges the running operation for each item of a BM array. */
export const stateCompositing = (state: PdfDictionaryEntries, deref: Deref): Compositing => ({
  blendMode: blends(state, deref),
  alpha: translucent(state, deref),
  softMask: masked(state, deref),
});

/** Whether a graphics state parameter dictionary sets anything that `stateCompositing` reports, reading no further than the first it finds. `known` keeps the answer for each BM array, so that a caller that reads many states through one `deref` reads, and is charged for, each array once. */
export const isTransparentState = (state: PdfDictionaryEntries, deref: Deref, known?: BlendArrays): boolean =>
  translucent(state, deref) || masked(state, deref) || blends(state, deref, known);

/**
 * Whether an image XObject has a soft mask (ISO 32000-1:2008, 11.6.5.3): an SMask entry, or an SMaskInData of 1 or 2, for the opacity that its JPEG 2000 data holds (8.9.5.1, Table 89).
 * A Mask entry, a stencil or colour key mask (8.9.6), is not one: each sample it leaves is painted opaquely.
 */
export const isSoftMaskedImage = (image: PdfDictionaryEntries, deref: Deref): boolean =>
  image.has(SOFT_MASK) || (numberOf(deref(image.get(SOFT_MASK_IN_DATA))) ?? 0) > 0;
