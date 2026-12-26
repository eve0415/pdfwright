import type { IccProfile } from '../icc/iccProfile.ts';
import type { RenderingIntent, Xyz } from '../icc/iccStructure.ts';
import type { CalGraySource, CalRgbSource } from './calibratedSource.ts';
import type { Lut8LabEncoding } from './pcs.ts';
import type { CompiledSource, PcsValue } from './profilePipeline.ts';
import type { RowConverters } from './rowConversion.ts';

import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { InvalidProfileError } from '../error/invalidProfileError.ts';
import { colorSpaceChannels } from '../icc/iccStructure.ts';
import { clipUnit } from '../number/clipUnit.ts';

import { blackPointScaling } from './blackPoint.ts';
import { calibratedProfile } from './calibratedSource.ts';
import { D50, labToXyz, labToXyzInto } from './pcs.ts';
import { compileDestination, compileSource } from './profilePipeline.ts';
import { createRowConverters } from './rowConversion.ts';

/** A colour-transform source defined by a parsed ICC profile; `srgbColorSource()` returns one for sRGB. */
export interface IccColorSource<Buffer extends ArrayBufferLike = ArrayBufferLike> {
  readonly kind: 'icc';
  readonly profile: IccProfile<Buffer>;
}

/** A parsed ICC profile or calibrated RGB or gray source for a colour transform; ICC.1:2022, 6.2 connects its PCS values to the destination profile. */
export type ColorSource = IccColorSource | CalRgbSource | CalGraySource;

/** Requires a rendering intent and black-point-compensation choice; lut8 Lab scaling defaults to `icc` and can use `adobe`, while ICC.1:2022, 6.3.4.2, Table 13 defines the standard scaling. */
export interface ColorTransformOptions {
  /** Rendering intent used by the transform. */
  readonly intent: RenderingIntent;
  /** Whether to compensate for source and destination black points. */
  readonly blackPointCompensation: boolean;
  /** How a lut8 tag's Lab a and b components are scaled: `icc` (the default) by 255, as ICC.1:2022, 6.3.4.2, Table 13 gives, so neutral is 128/255; `adobe` by 256, so neutral is 128/256. */
  readonly lut8LabEncoding?: Lut8LabEncoding;
}

/** Converts normalized source components into destination components or 8-bit and 16-bit rows; wrong channel counts or nonfinite values raise InvalidArgumentError without a reason under ICC.1:2022, 6.2. */
export interface ColorTransform extends RowConverters {
  readonly inputChannels: number;
  readonly outputChannels: number;
  convert: (input: Float64Array, output: Float64Array) => void;
}

const mediaWhite = (profile: IccProfile): Xyz =>
  profile.header.profileClass === 'display' && profile.header.version.major === 2 ? D50 : (profile.mediaWhitePoint ?? D50);

const absolute = (input: PcsValue, sourceWhite: Xyz, destinationWhite: Xyz): PcsValue => {
  // ICC.1:2022, 6.3.2.2 applies diagonal media-white scaling for ICC-absolute colorimetry.
  const xyz = input.space === 'XYZ' ? input.values : labToXyz(input.values);
  return {
    space: 'XYZ',
    values: [
      ((xyz[0] ?? 0) * sourceWhite.x) / destinationWhite.x,
      ((xyz[1] ?? 0) * sourceWhite.y) / destinationWhite.y,
      ((xyz[2] ?? 0) * sourceWhite.z) / destinationWhite.z,
    ],
  };
};

// The largest distance on each XYZ axis at which a CalRGB colour counts as the white of its space: what rounding the three Matrix entries of an axis and its WhitePoint to three decimals can add up to, less than half an 8-bit step below white at gamma 2.2.
const WHITE_TOLERANCE = 0.002;

const isPcsWhite = (xyz: Float64Array): boolean =>
  Math.abs((xyz[0] ?? 0) - D50.x) <= WHITE_TOLERANCE &&
  Math.abs((xyz[1] ?? 0) - D50.y) <= WHITE_TOLERANCE &&
  Math.abs((xyz[2] ?? 0) - D50.z) <= WHITE_TOLERANCE;

/** Creates a colour transform from a supported source space to an ICC destination profile; the absolute intent to a destination whose media white point has a coordinate that is not positive throws InvalidProfileError with reason `bad-tag-data`. */
export const createColorTransform = (source: ColorSource, destination: IccProfile, options: ColorTransformOptions): ColorTransform => {
  const lut8LabEncoding = options.lut8LabEncoding ?? 'icc';
  const sourceProfile = source.kind === 'icc' ? source.profile : calibratedProfile(source);
  const inputChannels = colorSpaceChannels(sourceProfile.header.colorSpace);
  const outputChannels = colorSpaceChannels(destination.header.colorSpace);
  const fromDevice = compileSource(sourceProfile, options.intent, lut8LabEncoding, 'values');
  const toDevice = compileDestination(destination, options.intent, lut8LabEncoding);
  const sourceWhite = mediaWhite(sourceProfile);
  const destinationWhite = mediaWhite(destination);
  const absoluteIntent = options.intent === 'absoluteColorimetric';
  if (absoluteIntent && (destinationWhite.x <= 0 || destinationWhite.y <= 0 || destinationWhite.z <= 0)) {
    // ICC.1:2022, 6.3.2.2 divides by the destination's media white.
    throw new InvalidProfileError('ICC absolute colorimetry needs a destination media white point with positive coordinates', 'bad-tag-data', {
      offset: 0,
      tag: 'wtpt',
    });
  }
  const scaling = blackPointScaling(sourceProfile, destination, {
    intent: options.intent,
    requested: options.blackPointCompensation,
    lut8LabEncoding,
  });
  const [ratioX, ratioY, ratioZ] = scaling?.ratio ?? [1, 1, 1];
  const [offsetX, offsetY, offsetZ] = scaling?.offset ?? [0, 0, 0];
  // The PCS value and the device colour of the colour being converted: 3 and at most 15 entries, constant-size scratch that is not counted against any limit.
  const pcsValues = new Float64Array(3);
  const device = new Float64Array(outputChannels);
  // ICC.1:2022, 6.2.2 maps media white to PCS white; keep the no-ink endpoint exact across non-absolute intents.
  const whiteToNoInk = sourceProfile.header.colorSpace === 'RGB' && destination.header.colorSpace === 'CMYK' && !absoluteIntent;
  // An ICC profile's device maximum is taken as its white, as LittleCMS 2.16 cmsopt.c, FixWhiteMisalignment, takes it. The (1, 1, 1) of a CalRGB space is the sum of its Matrix columns (ISO 32000-1:2008, 8.6.5.3), which need not be its WhitePoint, so its white is the colour whose XYZ is that.
  const whiteByXyz = source.kind === 'calRGB';
  const converter =
    (source: CompiledSource) =>
    (input: Float64Array, output: Float64Array): void => {
      if (input.length !== inputChannels || output.length < outputChannels) {
        throw new InvalidArgumentError('colour transform buffer dimensions differ from profile channels');
      }
      let white = true;
      for (let index = 0; index < inputChannels; index++) {
        const value = input[index] ?? 0;
        if (!Number.isFinite(value)) {
          throw new InvalidArgumentError('colour components must be finite');
        }
        white &&= value === 1;
      }
      if (whiteToNoInk && white && !whiteByXyz) {
        output.fill(0, 0, outputChannels);
        return;
      }
      source.evaluate(input, pcsValues);
      if (whiteToNoInk && whiteByXyz && isPcsWhite(pcsValues)) {
        output.fill(0, 0, outputChannels);
        return;
      }
      let space = source.space;
      if (scaling !== undefined) {
        if (space === 'Lab') {
          labToXyzInto(pcsValues, pcsValues);
          space = 'XYZ';
        }
        pcsValues[0] = ratioX * (pcsValues[0] ?? 0) + offsetX;
        pcsValues[1] = ratioY * (pcsValues[1] ?? 0) + offsetY;
        pcsValues[2] = ratioZ * (pcsValues[2] ?? 0) + offsetZ;
      } else if (absoluteIntent) {
        const connected = absolute({ space, values: [...pcsValues] }, sourceWhite, destinationWhite);
        space = connected.space;
        pcsValues[0] = connected.values[0] ?? 0;
        pcsValues[1] = connected.values[1] ?? 0;
        pcsValues[2] = connected.values[2] ?? 0;
      }
      toDevice.evaluate(pcsValues, space, device);
      for (let index = 0; index < outputChannels; index++) {
        output[index] = clipUnit(device[index] ?? 0);
      }
    };
  const convert = converter(fromDevice);
  // Row samples repeat the 256 values k / 255 of an 8-bit sample, so rows convert through a source whose first stage keeps each of them once evaluated; it is compiled on the first row converted, so a transform that converts no row holds none of it.
  let rowConvert: ((input: Float64Array, output: Float64Array) => void) | undefined;
  const convertRowValue = (input: Float64Array, output: Float64Array): void => {
    rowConvert ??= converter(compileSource(sourceProfile, options.intent, lut8LabEncoding, 'rows'));
    rowConvert(input, output);
  };
  return { inputChannels, outputChannels, convert, ...createRowConverters(convertRowValue, inputChannels, outputChannels) };
};
