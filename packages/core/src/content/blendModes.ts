/** The standard blend modes of ISO 32000-1:2008, 11.3.5.2 and 11.3.5.3, Tables 136 and 137, as the case-sensitive names a graphics state gives (7.3.5). */
export const BLEND_MODES = [
  'Normal',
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
] as const;

export type BlendMode = (typeof BLEND_MODES)[number];
