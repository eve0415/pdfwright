import type { Group } from '../model/illustratorDocument.ts';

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
