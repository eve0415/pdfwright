import type { PdfReference } from '../object/pdfObject.ts';
import type { PdfObject } from '../object/publicObject.ts';

import { ValidationError } from '../error/validationError.ts';
import { deflateZlib } from '../flate/deflate.ts';
import { parseIccProfile } from '../icc/iccProfile.ts';
import { parseBorrowedIccStructure } from '../icc/iccStructure.ts';
import { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import { pdfInteger, pdfName } from '../object/pdfObject.ts';

/** The ICC profile of an ICCBased colour space (ISO 32000-1:2008, 8.6.5.5): an input, display, output or colour space profile with Gray, RGB or CMYK data. */
export interface IccBasedOptions {
  /** The profile bytes, copied when the space is created. */
  profile: Uint8Array;
}

/** An ICCBased colour space created by, and usable only in, the document that returned it; `color` gives a colour in it from `components` values in 0–1. */
export interface IccBased {
  readonly kind: 'ICCBased';
  /** The number of colour components, N, which the profile's data colour space gives. */
  readonly components: 1 | 3 | 4;
  /** Creates a colour from exactly `components` values, each finite in 0–1 (ISO 32000-1:2008, 8.6.5.5, Table 69); any other count or value throws ValidationError with reason `color-components`. */
  readonly color: (...components: Array<number>) => IccColor;
}

/** A colour in an ICCBased space, as `IccBased.color` returns it; `fillColor` and `strokeColor` refuse one whose component count differs from its space's with ValidationError reason `color-components`. */
export interface IccColor {
  readonly kind: 'ICCBased';
  readonly space: IccBased;
  readonly components: ReadonlyArray<number>;
}

export interface IccSpaceRecord {
  readonly reference: PdfReference;
}

export interface IccSpaceStream {
  readonly components: 1 | 3 | 4;
  readonly data: Uint8Array;
  readonly object: PdfObject;
}

// ISO 32000-1:2008, 8.6.5.5, Table 66: the Alternate default for each N is DeviceGray, DeviceRGB or DeviceCMYK.
const ALTERNATES = { 1: 'DeviceGray', 3: 'DeviceRGB', 4: 'DeviceCMYK' } as const satisfies Record<IccBased['components'], string>;

/** Checks a profile for drawing in an ICCBased space and builds the space's stream with the profile Flate-compressed. */
export const iccSpaceStream = (options: IccBasedOptions): IccSpaceStream => {
  const profile = parseIccProfile(options.profile);
  const { profileClass, colorSpace } = profile.header;
  // ISO 32000-1:2008, 8.6.5.5, Table 68 lists the input, display, output and colour space classes; Lab data is not taken, since its components do not lie in 0–1 and no device space can be its Alternate.
  if (!['input', 'display', 'output', 'colorSpace'].includes(profileClass)) {
    throw new ValidationError('an ICCBased space needs an input, display, output or colour space profile', 'color-space');
  }
  const components = colorSpace === 'Gray' ? 1 : colorSpace === 'RGB' ? 3 : colorSpace === 'CMYK' ? 4 : undefined;
  if (components === undefined) {
    throw new ValidationError('an ICCBased space needs a profile with Gray, RGB or CMYK data', 'color-space');
  }
  // ISO 32000-1:2008, 8.6.5.5: "only the “to CIE” profile information (AToB in ICC terminology) shall be used"; ICC.1:2022, 8.3 to 8.5 and 8.7 require AToB0 of every profile here except a three-component matrix-based one, which has colorant and TRC tags, and a monochrome one, which has a grayTRC tag.
  // A Gray profile may carry RGB TRC tags as well, and the parsed profile then reports those, so the grayTRC tag is looked up in the tag table.
  const { trc } = profile;
  const matrix =
    components === 1
      ? parseBorrowedIccStructure(profile.bytes).tags.some(tag => tag.signature === 'kTRC')
      : components === 3
        ? trc !== undefined && 'red' in trc && profile.colorants !== undefined
        : false;
  if (profile.deviceToPcs[0] === undefined && !matrix) {
    throw new ValidationError('an ICCBased space needs a profile with the device-to-PCS transform its data colour space requires', 'color-space');
  }
  const data = deflateZlib(profile.bytes);
  // ISO 32000-1:2008, 8.6.5.5, Table 66: N and Alternate, and 7.4.4 for the filter.
  const dictionary = new PdfDictionaryEntries([
    [pdfName('N').bytes, pdfInteger(components)],
    [pdfName('Alternate').bytes, pdfName(ALTERNATES[components])],
    [pdfName('Filter').bytes, pdfName('FlateDecode')],
  ]);
  return { components, data, object: { kind: 'stream', dictionary, data } };
};

/** Creates the frozen handle of a space with `components` components. */
export const createIccBased = (components: 1 | 3 | 4): IccBased => {
  const space: IccBased = Object.freeze({
    kind: 'ICCBased',
    components,
    color: (...values: Array<number>): IccColor => {
      // ISO 32000-1:2008, 8.6.5.5, Table 69: Gray, RGB and CMYK components range from 0.0 to 1.0.
      if (values.length !== components || !values.every(value => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1)) {
        throw new ValidationError(`an ICCBased colour needs ${String(components)} components in [0, 1]`, 'color-components');
      }
      return Object.freeze({ kind: 'ICCBased', space, components: Object.freeze([...values]) });
    },
  });
  return space;
};
