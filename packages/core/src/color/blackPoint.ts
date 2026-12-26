import type { IccProfile } from '../icc/iccProfile.ts';
import type { RenderingIntent, Xyz } from '../icc/iccStructure.ts';
import type { Lut8LabEncoding } from './pcs.ts';
import type { PcsValue } from './profilePipeline.ts';

import { D50, XYZ_SCALE, labToXyz, xyzToLab } from './pcs.ts';
import { destinationEvaluator, intentIndex, sourceEvaluator } from './profilePipeline.ts';

// ICC.1:2022, 6.3.3.2 Table 16 gives the perceptual reference black. LittleCMS 2.16 uses these rounded XYZ constants.
const PERCEPTUAL_BLACK: Xyz = { x: 0.00336, y: 0.0034731, z: 0.00287 };
const ZERO: Xyz = { x: 0, y: 0, z: 0 };

/** Black-point compensation as a scaling of each PCSXYZ axis: a value v on axis i becomes `ratio[i] × v + offset[i]`. */
export interface BlackPointScaling {
  readonly ratio: readonly [number, number, number];
  readonly offset: readonly [number, number, number];
}

interface Scaling extends BlackPointScaling {
  readonly magnitude: number;
}

// What a black is measured for: a profile under a rendering intent, its lut8 Lab values scaled as given.
interface Measured {
  readonly profile: IccProfile;
  readonly intent: RenderingIntent;
  readonly lut8LabEncoding: Lut8LabEncoding;
}

const xyzArray = (point: Xyz): Array<number> => [point.x, point.y, point.z];
const xyzPoint = (values: ReadonlyArray<number>): Xyz => ({ x: values[0] ?? 0, y: values[1] ?? 0, z: values[2] ?? 0 });
const toLab = (value: PcsValue): Array<number> => (value.space === 'Lab' ? [...value.values] : xyzToLab(value.values));
const neutral = (lightness: number): Xyz => xyzPoint(labToXyz([lightness, 0, 0]));

const axisRatio = (sourceBlack: number, destinationBlack: number, referenceWhite: number): number =>
  (destinationBlack - referenceWhite) / (sourceBlack - referenceWhite);
const axisOffset = (sourceBlack: number, destinationBlack: number, referenceWhite: number): number =>
  (-referenceWhite * (destinationBlack - sourceBlack)) / (sourceBlack - referenceWhite);
const axisMagnitude = (ratio: number, offset: number): number => Math.abs(ratio - 1) + Math.abs(offset / XYZ_SCALE);

const scaling = (blackIn: Xyz, blackOut: Xyz): Scaling => {
  // LittleCMS 2.16 cmscnvrt.c:169–199: scale each XYZ axis so the source black maps to destination black while D50 stays fixed.
  const ratio = [axisRatio(blackIn.x, blackOut.x, D50.x), axisRatio(blackIn.y, blackOut.y, D50.y), axisRatio(blackIn.z, blackOut.z, D50.z)] as const;
  const offset = [axisOffset(blackIn.x, blackOut.x, D50.x), axisOffset(blackIn.y, blackOut.y, D50.y), axisOffset(blackIn.z, blackOut.z, D50.z)] as const;
  let magnitude = 0;
  magnitude += axisMagnitude(ratio[0], offset[0]);
  magnitude += axisMagnitude(ratio[1], offset[1]);
  magnitude += axisMagnitude(ratio[2], offset[2]);
  return { ratio, offset, magnitude };
};

const scale = (input: ReadonlyArray<number>, { ratio, offset }: BlackPointScaling): Array<number> => [
  ratio[0] * (input[0] ?? 0) + offset[0],
  ratio[1] * (input[1] ?? 0) + offset[1],
  ratio[2] * (input[2] ?? 0) + offset[2],
];

const usesMatrixTrc = (profile: IccProfile): boolean => {
  if (profile.header.colorSpace === 'RGB') {
    return profile.colorants !== undefined && profile.trc !== undefined && 'red' in profile.trc;
  }
  if (profile.header.colorSpace === 'Gray') {
    return profile.trc !== undefined && 'gray' in profile.trc;
  }
  return false;
};

const forcedV4 = (profile: IccProfile, intent: RenderingIntent): boolean =>
  profile.header.version.major >= 4 && (intent === 'perceptual' || intent === 'saturation');

const roundtrip = ({ profile, intent, lut8LabEncoding }: Measured): ((inputLab: ReadonlyArray<number>) => Array<number>) => {
  const perceptualScaling = scaling(ZERO, PERCEPTUAL_BLACK);
  const toDevice = destinationEvaluator(profile, intent, lut8LabEncoding);
  const fromDevice = sourceEvaluator(profile, 'relativeColorimetric', lut8LabEncoding);
  return inputLab => {
    let input: PcsValue = { space: 'Lab', values: inputLab };
    if (forcedV4(profile, intent)) {
      input = { space: 'XYZ', values: scale(labToXyz(inputLab), perceptualScaling) };
    }
    return toLab(fromDevice(toDevice(input)));
  };
};

const darkerColorant = ({ profile, intent, lut8LabEncoding }: Measured): Xyz => {
  // LittleCMS 2.16 cmspcs.c, _cmsEndPointsBySpace: full ink is the darkest colorant of CMYK and CMY. It names none for an nCLR space, whose zeros here are no ink: white, which gives a zero black.
  let channels = [0, 0, 0];
  if (profile.header.colorSpace === 'CMYK') {
    channels = [1, 1, 1, 1];
  } else if (profile.header.colorSpace === 'CMY') {
    channels = [1, 1, 1];
  } else if (profile.header.colorSpace === 'Gray') {
    channels = [0];
  }
  const result = toLab(sourceEvaluator(profile, intent, lut8LabEncoding)(channels));
  const lightness = result[0] ?? 0;
  return neutral(lightness > 50 || lightness < 0 ? 0 : lightness);
};

const sourceBlack = (measured: Measured): Xyz => {
  const { profile, intent } = measured;
  // LittleCMS 2.16 cmssamp.c:191–274: v4 perceptual/saturation has a reference black except for matrix-shaper profiles.
  if (forcedV4(profile, intent) && !usesMatrixTrc(profile)) {
    return PERCEPTUAL_BLACK;
  }
  if (intent === 'relativeColorimetric' && profile.header.profileClass === 'output' && profile.header.colorSpace === 'CMYK') {
    // LittleCMS 2.16 cmssamp.c, BlackPointUsingPerceptualBlack: a profile that cannot make the perceptual round trip, having no BToA table, gives a zero black.
    if (profile.pcsToDevice[0] === undefined) {
      return ZERO;
    }
    const lightness = roundtrip({ ...measured, intent: 'perceptual' })([0, 0, 0])[0] ?? 0;
    return neutral(Math.min(50, lightness));
  }
  return darkerColorant({ ...measured, intent: forcedV4(profile, intent) ? 'relativeColorimetric' : intent });
};

const quadraticMoments = (points: ReadonlyArray<readonly [number, number]>): Array<Array<number>> => {
  let x1 = 0,
    x2 = 0,
    x3 = 0,
    x4 = 0,
    y0 = 0,
    y1 = 0,
    y2 = 0;
  for (const [x, y] of points) {
    const square = x * x;
    x1 += x;
    x2 += square;
    x3 += square * x;
    x4 += square * square;
    y0 += y;
    y1 += y * x;
    y2 += y * square;
  }
  return [
    [points.length, x1, x2, y0],
    [x1, x2, x3, y1],
    [x2, x3, x4, y2],
  ];
};

const pivotRow = (rows: Array<Array<number>>, column: number): Array<number> | undefined => {
  let pivot = column;
  for (let row = column + 1; row < 3; row++) {
    if (Math.abs(rows[row]?.[column] ?? 0) > Math.abs(rows[pivot]?.[column] ?? 0)) {
      pivot = row;
    }
  }
  const current = rows[column];
  const selected = rows[pivot];
  if (current === undefined || selected === undefined) {
    return undefined;
  }
  rows[pivot] = current;
  rows[column] = selected;
  const divisor = selected[column] ?? 0;
  if (Math.abs(divisor) < 1e-12) {
    return undefined;
  }
  for (let index = column; index < 4; index++) {
    selected[index] = (selected[index] ?? 0) / divisor;
  }
  return selected;
};

const eliminateColumn = (rows: Array<Array<number>>, column: number, selected: Array<number>): boolean => {
  for (let row = 0; row < 3; row++) {
    if (row === column) {
      continue;
    }
    const target = rows[row];
    if (target === undefined) {
      return false;
    }
    const factor = target[column] ?? 0;
    for (let index = column; index < 4; index++) {
      target[index] = (target[index] ?? 0) - factor * (selected[index] ?? 0);
    }
  }
  return true;
};

const quadraticCoefficients = (rows: Array<Array<number>>): readonly [number, number, number] | undefined => {
  for (let column = 0; column < 3; column++) {
    const selected = pivotRow(rows, column);
    if (selected === undefined || !eliminateColumn(rows, column, selected)) {
      return undefined;
    }
  }
  return [rows[0]?.[3] ?? 0, rows[1]?.[3] ?? 0, rows[2]?.[3] ?? 0];
};

const solveQuadratic = (points: ReadonlyArray<readonly [number, number]>): number => {
  if (points.length < 4) {
    return 0;
  }
  const coefficients = quadraticCoefficients(quadraticMoments(points));
  if (coefficients === undefined) {
    return 0;
  }
  const [constant, linear, quadratic] = coefficients;
  if (Math.abs(quadratic) < 1e-10) {
    return 0;
  }
  const discriminant = linear * linear - 4 * quadratic * constant;
  if (discriminant <= 0) {
    return 0;
  }
  return Math.max(0, Math.min(50, (-linear + Math.sqrt(discriminant)) / (2 * quadratic)));
};

interface LightnessRamp {
  readonly input: Array<number>;
  readonly output: Array<number>;
  readonly minimum: number;
  readonly maximum: number;
}

const sampleRamp = (measured: Measured, initialLab: ReadonlyArray<number>): LightnessRamp => {
  const inputRamp: Array<number> = [];
  const outputRamp: Array<number> = [];
  const chromaA = Math.max(-50, Math.min(50, initialLab[1] ?? 0));
  const chromaB = Math.max(-50, Math.min(50, initialLab[2] ?? 0));
  const evaluate = roundtrip(measured);
  for (let index = 0; index < 256; index++) {
    const lightness = (index * 100) / 255;
    inputRamp.push(lightness);
    const returned = evaluate([lightness, chromaA, chromaB]);
    outputRamp.push(returned[0] ?? 0);
  }
  for (let index = 254; index > 0; index--) {
    outputRamp[index] = Math.min(outputRamp[index] ?? 0, outputRamp[index + 1] ?? 0);
  }
  return { input: inputRamp, output: outputRamp, minimum: outputRamp[0] ?? 0, maximum: outputRamp[255] ?? 0 };
};

const shadowPoints = (ramp: LightnessRamp, intent: RenderingIntent): Array<[number, number]> => {
  const lower = intent === 'relativeColorimetric' ? 0.1 : 0.03;
  const upper = intent === 'relativeColorimetric' ? 0.5 : 0.25;
  const points: Array<[number, number]> = [];
  for (let index = 0; index < 256; index++) {
    const normalized = ((ramp.output[index] ?? 0) - ramp.minimum) / (ramp.maximum - ramp.minimum);
    if (normalized >= lower && normalized < upper) {
      points.push([ramp.input[index] ?? 0, normalized]);
    }
  }
  return points;
};

const fittedBlack = (measured: Measured): Xyz => {
  const { intent } = measured;
  const initialLab = intent === 'relativeColorimetric' ? xyzToLab(xyzArray(sourceBlack(measured))) : [0, 0, 0];
  const ramp = sampleRamp(measured, initialLab);
  const { minimum, maximum } = ramp;
  if (minimum >= maximum) {
    return ZERO;
  }
  if (intent === 'relativeColorimetric') {
    const straight = ramp.input.every((value, index) => value <= minimum + 0.2 * (maximum - minimum) || Math.abs(value - (ramp.output[index] ?? 0)) < 4);
    if (straight) {
      return xyzPoint(labToXyz(initialLab));
    }
  }
  const points = shadowPoints(ramp, intent);
  if (points.length < 3) {
    return ZERO;
  }
  return xyzPoint(labToXyz([solveQuadratic(points), initialLab[1] ?? 0, initialLab[2] ?? 0]));
};

const detectDestinationBlack = (measured: Measured): Xyz => {
  const { profile, intent } = measured;
  // LittleCMS 2.16 cmssamp.c:352–552: v4 perceptual is fixed; LUT destinations use a 256-step roundtrip and a shadow fit.
  if (forcedV4(profile, intent) && !usesMatrixTrc(profile)) {
    return PERCEPTUAL_BLACK;
  }
  const tag = profile.pcsToDevice[intentIndex(intent)] ?? profile.pcsToDevice[0];
  if (tag === undefined || ('clut' in tag && tag.clut === undefined)) {
    return sourceBlack(measured);
  }
  return fittedBlack(measured);
};

// The black points of each destination by intent and lut8 encoding, at most six for a profile object: a profile is read-only, and a black depends on nothing else, so every source converted into one destination shares its 256-step round trip.
const destinationBlacks = new WeakMap<IccProfile, Map<string, Xyz>>();

const destinationBlack = (measured: Measured): Xyz => {
  const { profile, intent, lut8LabEncoding } = measured;
  let blacks = destinationBlacks.get(profile);
  if (blacks === undefined) {
    blacks = new Map();
    destinationBlacks.set(profile, blacks);
  }
  const key = `${intent}:${lut8LabEncoding}`;
  let black = blacks.get(key);
  if (black === undefined) {
    black = detectDestinationBlack(measured);
    blacks.set(key, black);
  }
  return black;
};

/** The black-point compensation a transform from `source` to `destination` applies, undefined where it applies none. */
export const blackPointScaling = (
  source: IccProfile,
  destination: IccProfile,
  config: { intent: RenderingIntent; requested: boolean; lut8LabEncoding: Lut8LabEncoding },
): BlackPointScaling | undefined => {
  const { intent, requested, lut8LabEncoding } = config;
  if (intent === 'absoluteColorimetric' || (!requested && !forcedV4(destination, intent))) {
    return undefined;
  }
  const compensation = scaling(sourceBlack({ profile: source, intent, lut8LabEncoding }), destinationBlack({ profile: destination, intent, lut8LabEncoding }));
  return compensation.magnitude < 0.002 ? undefined : compensation;
};
