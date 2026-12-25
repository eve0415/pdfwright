import type { LutTag } from '../icc/iccProfile.ts';
import type { Xyz } from '../icc/iccStructure.ts';
import type { Values } from './lutPipeline.ts';

import { deterministicCbrt } from '../number/ieeeMath.ts';

export const D50: Xyz = { x: 0.9642, y: 1, z: 0.8249 };
export const XYZ_SCALE: number = 1 + 32_767 / 32_768;
const DELTA = 6 / 29;
const CUBE_THRESHOLD = DELTA * DELTA * DELTA;
const LINEAR_DIVISOR = 3 * DELTA * DELTA;

const labForward = (value: number): number => (value > CUBE_THRESHOLD ? deterministicCbrt(value) : value / LINEAR_DIVISOR + 4 / 29);
const labInverse = (value: number): number => (value > DELTA ? value * value * value : LINEAR_DIVISOR * (value - 4 / 29));

/** Writes the PCSLAB value of `xyz` into the first three entries of `out`, which may be `xyz` itself. */
export const xyzToLabInto = (xyz: Values, out: Float64Array | Array<number>): void => {
  // ICC.1:2022, Annex A Equations A.4–A.6 express PCSLAB through the D50 PCS white.
  const fx = labForward((xyz[0] ?? 0) / D50.x);
  const fy = labForward((xyz[1] ?? 0) / D50.y);
  const fz = labForward((xyz[2] ?? 0) / D50.z);
  out[0] = 116 * fy - 16;
  out[1] = 500 * (fx - fy);
  out[2] = 200 * (fy - fz);
};

export const xyzToLab = (xyz: Values): Array<number> => {
  const out = [0, 0, 0];
  xyzToLabInto(xyz, out);
  return out;
};

/** Writes the PCSXYZ value of `lab` into the first three entries of `out`, which may be `lab` itself. */
export const labToXyzInto = (lab: Values, out: Float64Array | Array<number>): void => {
  const fy = ((lab[0] ?? 0) + 16) / 116;
  const fx = fy + (lab[1] ?? 0) / 500;
  const fz = fy - (lab[2] ?? 0) / 200;
  out[0] = D50.x * labInverse(fx);
  out[1] = D50.y * labInverse(fy);
  out[2] = D50.z * labInverse(fz);
};

export const labToXyz = (lab: Values): Array<number> => {
  const out = [0, 0, 0];
  labToXyzInto(lab, out);
  return out;
};

const clamp = (value: number): number => Math.min(1, Math.max(0, value));
const adobeLut8 = (tag: LutTag, option: 'icc' | 'adobe'): boolean => tag.kind === 'lut8' && option === 'adobe';

/** Writes the encoding of the PCS value `values` for `config.tag` into the three entries of `out`, which may be `values` itself. */
export const encodePcsInto = (values: Values, pcs: 'XYZ' | 'Lab', config: { tag: LutTag; option: 'icc' | 'adobe' }, out: Float64Array): void => {
  // ICC.1:2022, 6.3.4.2 Tables 11–13 and 10.10: mft2 uses legacy PCSLAB (FFFF/FF00 conversion) even inside v4 profiles.
  const v0 = values[0] ?? 0;
  const v1 = values[1] ?? 0;
  const v2 = values[2] ?? 0;
  if (pcs === 'XYZ') {
    out[0] = clamp(v0 / XYZ_SCALE);
    out[1] = clamp(v1 / XYZ_SCALE);
    out[2] = clamp(v2 / XYZ_SCALE);
    return;
  }
  if (config.tag.kind === 'lut16') {
    out[0] = clamp((v0 * 652.8) / 65_535);
    out[1] = clamp(((v1 + 128) * 256) / 65_535);
    out[2] = clamp(((v2 + 128) * 256) / 65_535);
    return;
  }
  const divisor = adobeLut8(config.tag, config.option) ? 256 : 255;
  out[0] = clamp(v0 / 100);
  out[1] = clamp((v1 + 128) / divisor);
  out[2] = clamp((v2 + 128) / divisor);
};

export const encodePcs = (values: ReadonlyArray<number>, pcs: 'XYZ' | 'Lab', config: { tag: LutTag; option: 'icc' | 'adobe' }): Array<number> => {
  if (pcs === 'XYZ') {
    return values.map(value => clamp(value / XYZ_SCALE));
  }
  const out = new Float64Array(3);
  encodePcsInto(values, pcs, config, out);
  return [...out];
};

/** Writes the PCS value that `values`, as `config.tag` encodes it, stands for into the three entries of `out`, which may be `values` itself. */
export const decodePcsInto = (values: Values, pcs: 'XYZ' | 'Lab', config: { tag: LutTag; option: 'icc' | 'adobe' }, out: Float64Array): void => {
  const v0 = values[0] ?? 0;
  const v1 = values[1] ?? 0;
  const v2 = values[2] ?? 0;
  if (pcs === 'XYZ') {
    out[0] = v0 * XYZ_SCALE;
    out[1] = v1 * XYZ_SCALE;
    out[2] = v2 * XYZ_SCALE;
    return;
  }
  if (config.tag.kind === 'lut16') {
    out[0] = (v0 * 65_535) / 652.8;
    out[1] = (v1 * 65_535) / 256 - 128;
    out[2] = (v2 * 65_535) / 256 - 128;
    return;
  }
  const multiplier = adobeLut8(config.tag, config.option) ? 256 : 255;
  out[0] = v0 * 100;
  out[1] = v1 * multiplier - 128;
  out[2] = v2 * multiplier - 128;
};

export const decodePcs = (values: ReadonlyArray<number>, pcs: 'XYZ' | 'Lab', config: { tag: LutTag; option: 'icc' | 'adobe' }): Array<number> => {
  if (pcs === 'XYZ') {
    return values.map(value => value * XYZ_SCALE);
  }
  const out = new Float64Array(3);
  decodePcsInto(values, pcs, config, out);
  return [...out];
};
