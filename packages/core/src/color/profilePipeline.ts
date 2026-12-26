import type { IccProfile, LutTag } from '../icc/iccProfile.ts';
import type { RenderingIntent } from '../icc/iccStructure.ts';
import type { Matrix3 } from '../icc/iccTags.ts';
import type { CurveInputs } from './curve.ts';
import type { Values } from './lutPipeline.ts';
import type { Lut8LabEncoding } from './pcs.ts';

import { InvalidProfileError } from '../error/invalidProfileError.ts';
import { colorSpaceChannels } from '../icc/iccStructure.ts';

import { compileCurve, compileInverse } from './curve.ts';
import { compileLutInPlace } from './lutPipeline.ts';
import { D50, decodePcsInto, encodePcsInto, labToXyzInto, xyzToLab, xyzToLabInto } from './pcs.ts';

export interface PcsValue {
  readonly space: 'XYZ' | 'Lab';
  readonly values: ReadonlyArray<number>;
}

const missing = (message: string): never => {
  throw new InvalidProfileError(message, 'missing-required-tag', { offset: 0 });
};

const pcs = (profile: IccProfile): 'XYZ' | 'Lab' => {
  if (profile.header.pcs === 'XYZ' || profile.header.pcs === 'Lab') {
    return profile.header.pcs;
  }
  return missing('ICC profile PCS must be XYZ or Lab for this transform');
};

export const intentIndex = (intent: RenderingIntent): 0 | 1 | 2 => {
  if (intent === 'perceptual') {
    return 0;
  }
  if (intent === 'saturation') {
    return 2;
  }
  return 1;
};

const selected = (profile: IccProfile, direction: 'deviceToPcs' | 'pcsToDevice', intent: RenderingIntent): LutTag | undefined => {
  const tags = profile[direction];
  return tags[intentIndex(intent)] ?? tags[0];
};

const colorantsMatrix = (profile: IccProfile): Matrix3 => {
  const colors = profile.colorants;
  if (colors === undefined) {
    return missing('ICC RGB colorants are missing');
  }
  return [colors.red.x, colors.green.x, colors.blue.x, colors.red.y, colors.green.y, colors.blue.y, colors.red.z, colors.green.z, colors.blue.z];
};

export const invertMatrix3 = (matrix: Matrix3): Matrix3 => {
  const [a, b, c, d, e, f, g, h, i] = matrix;
  const A = e * i - f * h;
  const B = c * h - b * i;
  const C = b * f - c * e;
  const D = f * g - d * i;
  const E = a * i - c * g;
  const F = c * d - a * f;
  const G = d * h - e * g;
  const H = b * g - a * h;
  const I = a * e - b * d;
  const determinant = a * A + b * D + c * G;
  if (Math.abs(determinant) < 1e-4) {
    throw new InvalidProfileError('ICC RGB colorant matrix is singular', 'singular-matrix', { offset: 0 });
  }
  return [
    A / determinant,
    B / determinant,
    C / determinant,
    D / determinant,
    E / determinant,
    F / determinant,
    G / determinant,
    H / determinant,
    I / determinant,
  ];
};

/** A device-to-PCS direction compiled once: `evaluate` writes the PCS value of a device colour into the three entries of `out`, in `space`. */
export interface CompiledSource {
  readonly space: 'XYZ' | 'Lab';
  readonly evaluate: (input: Values, out: Float64Array) => void;
}

/** Compiles the device-to-PCS direction of `profile`, its first stage's curves for `inputs`. */
export const compileSource = (profile: IccProfile, intent: RenderingIntent, lut8LabEncoding: Lut8LabEncoding, inputs: CurveInputs): CompiledSource => {
  const tag = selected(profile, 'deviceToPcs', intent);
  if (tag !== undefined) {
    const space = pcs(profile);
    const evaluate = compileLutInPlace(tag, 'tetrahedral', inputs);
    return {
      space,
      evaluate: (input, out) => {
        decodePcsInto(evaluate(input), space, { tag, lut8LabEncoding }, out);
      },
    };
  }
  if (profile.header.colorSpace === 'RGB') {
    const { trc } = profile;
    if (trc === undefined || !('red' in trc)) {
      return missing('ICC RGB TRCs are missing');
    }
    const matrix = colorantsMatrix(profile);
    const redCurve = compileCurve(trc.red, inputs);
    const greenCurve = compileCurve(trc.green, inputs);
    const blueCurve = compileCurve(trc.blue, inputs);
    return {
      space: 'XYZ',
      evaluate: (input, out) => {
        const red = redCurve(input[0] ?? 0);
        const green = greenCurve(input[1] ?? 0);
        const blue = blueCurve(input[2] ?? 0);
        // The + 0 is the zero offset applyMatrix adds, which turns a sum of -0 into +0.
        out[0] = matrix[0] * red + matrix[1] * green + matrix[2] * blue + 0;
        out[1] = matrix[3] * red + matrix[4] * green + matrix[5] * blue + 0;
        out[2] = matrix[6] * red + matrix[7] * green + matrix[8] * blue + 0;
      },
    };
  }
  if (profile.header.colorSpace === 'Gray') {
    const { trc } = profile;
    if (trc === undefined || !('gray' in trc)) {
      return missing('ICC gray TRC is missing');
    }
    const grayCurve = compileCurve(trc.gray, inputs);
    if (pcs(profile) === 'Lab') {
      return {
        space: 'Lab',
        evaluate: (input, out) => {
          out[0] = grayCurve(input[0] ?? 0) * 100;
          out[1] = 0;
          out[2] = 0;
        },
      };
    }
    // ICC.1:2022, 6.3.1: the media-relative PCS uses D50, independently of the media white point.
    return {
      space: 'XYZ',
      evaluate: (input, out) => {
        const gray = grayCurve(input[0] ?? 0);
        out[0] = D50.x * gray;
        out[1] = D50.y * gray;
        out[2] = D50.z * gray;
      },
    };
  }
  return missing('ICC device-to-PCS direction is missing');
};

export const sourceEvaluator = (profile: IccProfile, intent: RenderingIntent, lut8LabEncoding: Lut8LabEncoding): ((input: Values) => PcsValue) => {
  const { space, evaluate } = compileSource(profile, intent, lut8LabEncoding, 'values');
  return input => {
    const out = new Float64Array(3);
    evaluate(input, out);
    return { space, values: [...out] };
  };
};

/** The PCSLAB value of each device colour of `profile` under `intent`, whichever PCS the profile has. */
export const labEvaluator = (profile: IccProfile, intent: RenderingIntent, lut8LabEncoding: Lut8LabEncoding): ((input: Values) => ReadonlyArray<number>) => {
  const toPcs = sourceEvaluator(profile, intent, lut8LabEncoding);
  return input => {
    const { space, values } = toPcs(input);
    return space === 'Lab' ? values : xyzToLab(values);
  };
};

// Writes `input`, a PCS value in `from`, into `out` in `space`.
const toSpace = (input: Float64Array, from: 'XYZ' | 'Lab', space: 'XYZ' | 'Lab', out: Float64Array): void => {
  if (from === space) {
    out.set(input);
  } else if (space === 'Lab') {
    xyzToLabInto(input, out);
  } else {
    labToXyzInto(input, out);
  }
};

/** A PCS-to-device direction compiled once: `evaluate` writes the device colour of a PCS value in `from` into the `channels` entries of `out`, keeping three entries of scratch of its own. */
export interface CompiledDestination {
  readonly channels: number;
  readonly evaluate: (input: Float64Array, from: 'XYZ' | 'Lab', out: Float64Array) => void;
}

export const compileDestination = (profile: IccProfile, intent: RenderingIntent, lut8LabEncoding: Lut8LabEncoding): CompiledDestination => {
  const channels = colorSpaceChannels(profile.header.colorSpace);
  const scratch = new Float64Array(3);
  const tag = selected(profile, 'pcsToDevice', intent);
  if (tag !== undefined) {
    const space = pcs(profile);
    const evaluate = compileLutInPlace(tag, space === 'Lab' ? 'trilinear' : 'tetrahedral', 'values');
    return {
      channels,
      evaluate: (input, from, out) => {
        toSpace(input, from, space, scratch);
        encodePcsInto(scratch, space, { tag, lut8LabEncoding }, scratch);
        const device = evaluate(scratch);
        for (let index = 0; index < channels; index++) {
          out[index] = device[index] ?? 0;
        }
      },
    };
  }
  if (profile.header.colorSpace === 'RGB') {
    const { trc } = profile;
    if (trc === undefined || !('red' in trc)) {
      return missing('ICC RGB TRCs are missing');
    }
    const matrix = invertMatrix3(colorantsMatrix(profile));
    // Keep one inverse call site so a shared curve can be inlined across all three channels without boxing each input and result.
    const curves = [compileInverse(trc.red), compileInverse(trc.green), compileInverse(trc.blue)];
    return {
      channels,
      evaluate: (input, from, out) => {
        toSpace(input, from, 'XYZ', scratch);
        const x = scratch[0] ?? 0;
        const y = scratch[1] ?? 0;
        const z = scratch[2] ?? 0;
        // The + 0 is the zero offset applyMatrix adds, which turns a sum of -0 into +0.
        for (let index = 0; index < 3; index++) {
          const at = index * 3;
          const curve = curves[index];
          if (curve !== undefined) {
            out[index] = curve((matrix[at] ?? 0) * x + (matrix[at + 1] ?? 0) * y + (matrix[at + 2] ?? 0) * z + 0);
          }
        }
      },
    };
  }
  if (profile.header.colorSpace === 'Gray') {
    const { trc } = profile;
    if (trc === undefined || !('gray' in trc)) {
      return missing('ICC gray TRC is missing');
    }
    const space = pcs(profile);
    const gray = compileInverse(trc.gray);
    // ICC.1:2022, F.2: the inverse gray TRC reads the achromatic channel of the profile's own PCS, L* for PCSLAB and Y for PCSXYZ, normalized to its white.
    if (space === 'Lab') {
      return {
        channels,
        evaluate: (input, from, out) => {
          toSpace(input, from, space, scratch);
          out[0] = gray((scratch[0] ?? 0) / 100);
        },
      };
    }
    return {
      channels,
      evaluate: (input, from, out) => {
        toSpace(input, from, space, scratch);
        out[0] = gray((scratch[1] ?? 0) / D50.y);
      },
    };
  }
  return missing(`ICC ${String(colorSpaceChannels(profile.header.colorSpace))}-channel PCS-to-device direction is missing`);
};

export const destinationEvaluator = (
  profile: IccProfile,
  intent: RenderingIntent,
  lut8LabEncoding: Lut8LabEncoding,
): ((pcsValue: PcsValue) => Array<number>) => {
  const { channels, evaluate } = compileDestination(profile, intent, lut8LabEncoding);
  return input => {
    const values = Float64Array.of(input.values[0] ?? 0, input.values[1] ?? 0, input.values[2] ?? 0);
    const out = new Float64Array(channels);
    evaluate(values, input.space, out);
    return [...out];
  };
};
