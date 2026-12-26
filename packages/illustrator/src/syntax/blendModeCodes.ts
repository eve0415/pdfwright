import type { Group, ObjectTransparency } from '../model/illustratorDocument.ts';

import { IllustratorUnsupportedFeatureError } from '../error/illustratorUnsupportedFeatureError.ts';

import { formatNativeNumber } from './formatNativeNumber.ts';

/** A group's blend mode, one of the 16 standard blend modes of ISO 32000-1:2008, 11.3.5, Tables 136 and 137. */
export type GroupBlendMode = NonNullable<Group['blendMode']>;
/** The blend modes whose native code is not confirmed: codes 4, 5, 8 and 9 stand for them in an order not known. */
export type UnconfirmedBlendMode = 'Darken' | 'Lighten' | 'HardLight' | 'SoftLight';
/** A blend mode whose native code is known. */
export type CodedBlendMode = Exclude<GroupBlendMode, UnconfirmedBlendMode>;

// The blend mode code that is the first operand of a native Xy line.
const BLEND_MODE_CODES = {
  Normal: 0,
  Multiply: 1,
  Screen: 2,
  Overlay: 3,
  ColorDodge: 6,
  ColorBurn: 7,
  Difference: 10,
  Exclusion: 11,
  Hue: 12,
  Saturation: 13,
  Color: 14,
  Luminosity: 15,
} as const satisfies Record<CodedBlendMode, number>;
const UNCONFIRMED_BLEND_MODES = { Darken: true, Lighten: true, HardLight: true, SoftLight: true } as const satisfies Record<UnconfirmedBlendMode, true>;

/** Whether a value is a blend mode whose native code is known; the typeof check keeps out a non-string that converts to a mode's name. */
export const isCodedBlendMode = (value: unknown): value is CodedBlendMode => typeof value === 'string' && Object.hasOwn(BLEND_MODE_CODES, value);

/** Whether a value is a blend mode whose native code is not confirmed. */
export const isUnconfirmedBlendMode = (value: unknown): value is UnconfirmedBlendMode =>
  typeof value === 'string' && Object.hasOwn(UNCONFIRMED_BLEND_MODES, value);

/** The native code of a blend mode. */
export const blendModeCode = (mode: CodedBlendMode): number => BLEND_MODE_CODES[mode];

/** The blend mode a native code stands for, or undefined for a code whose mode is not confirmed or that is no code. */
export const blendModeOfCode = (code: number): CodedBlendMode | undefined =>
  Object.keys(BLEND_MODE_CODES)
    .filter(isCodedBlendMode)
    .find(mode => BLEND_MODE_CODES[mode] === code);

/** Whether an object composites as an opaque one in Normal mode, its opacity as the native copy writes it. Alpha as shape alone changes nothing outside a knockout group (ISO 32000-1:2008, 11.4.6). */
export const compositesNeutrally = (value: ObjectTransparency | undefined): boolean =>
  formatNativeNumber(value?.opacity ?? 1) === '1' && (value?.blendMode ?? 'Normal') === 'Normal';

/** Whether an object's transparency is written as the neutral `Xy` line. */
export const neutralObject = (value: ObjectTransparency | undefined): boolean => compositesNeutrally(value) && value?.alphaIsShape !== true;

// Files saved by Illustrator 28 to 31 use the last Xy operand for alpha as shape.
export const objectLine = (value: ObjectTransparency | undefined): string => {
  if (neutralObject(value)) {
    return '0 1 0 0 0 Xy';
  }
  const mode = value?.blendMode ?? 'Normal';
  if (!isCodedBlendMode(mode)) {
    throw new IllustratorUnsupportedFeatureError('blend mode has no confirmed native code', 'illustrator-blend-mode');
  }
  return `${String(blendModeCode(mode))} ${formatNativeNumber(value?.opacity ?? 1)} 0 0 ${value?.alphaIsShape === true ? '1' : '0'} Xy`;
};
