import { ValidationError } from '../error/validationError.ts';

/** A DeviceGray, DeviceRGB, or DeviceCMYK colour whose components are in 0–1; the constructors raise ValidationError without a reason outside that range under ISO 32000-1:2008, 8.6.8, Table 74. */
export type DeviceColor =
  | { readonly kind: 'DeviceCMYK'; readonly components: readonly [number, number, number, number] }
  | { readonly kind: 'DeviceRGB'; readonly components: readonly [number, number, number] }
  | { readonly kind: 'DeviceGray'; readonly components: readonly [number] };

/** How many components a colour of each device space has (ISO 32000-1:2008, 8.6.8, Table 74). */
export const DEVICE_COMPONENTS: Readonly<Record<DeviceColor['kind'], number>> = { DeviceGray: 1, DeviceRGB: 3, DeviceCMYK: 4 };

/** ISO 32000-1:2008, 8.6.8, Table 74 bounds DeviceGray, DeviceRGB, and DeviceCMYK operands to 0.0 through 1.0, and 8.6.5.5, Table 69 those of a Gray, RGB or CMYK ICCBased space. */
export const inColorRange = (component: number): boolean => Number.isFinite(component) && component >= 0 && component <= 1;

const validate = (components: ReadonlyArray<number>): void => {
  if (!components.every(component => inColorRange(component))) {
    throw new ValidationError('device colour components must be in [0, 1]');
  }
};

/** Creates a DeviceCMYK colour from four components in the range 0 to 1. */
export const cmyk = (...components: [number, number, number, number]): DeviceColor => {
  validate(components);
  return { kind: 'DeviceCMYK', components };
};

/** Creates a DeviceRGB colour from three components in the range 0 to 1. */
export const rgb = (...components: [number, number, number]): DeviceColor => {
  validate(components);
  return { kind: 'DeviceRGB', components };
};

/** Creates a DeviceGray colour from one component in the range 0 to 1. */
export const gray = (component: number): DeviceColor => {
  validate([component]);
  return { kind: 'DeviceGray', components: [component] };
};

/** A device colour with components of its own, checked as its constructor checks one, since an object literal can have the type of a colour with values no constructor accepts, and a caller without type checking can give one any number of components; a refusal carries reason `color-components`. */
export const copyColor = (color: DeviceColor): DeviceColor => {
  const given: unknown = color.components;
  // Spread first, so that a missing item is checked as undefined rather than skipped.
  if (!Array.isArray(given) || given.length !== DEVICE_COMPONENTS[color.kind] || ![...color.components].every(component => inColorRange(component))) {
    throw new ValidationError('a device colour needs as many components in [0, 1] as its colour space has', 'color-components');
  }
  if (color.kind === 'DeviceCMYK') {
    return cmyk(...color.components);
  }
  if (color.kind === 'DeviceRGB') {
    return rgb(...color.components);
  }
  return gray(color.components[0]);
};
