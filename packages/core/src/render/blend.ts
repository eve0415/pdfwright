/** The standard blend modes (ISO 32000-1:2008, 11.3.5, Tables 136 and 137); the content interpreter reads Compatible as Normal. */
export type BlendMode =
  | 'Normal'
  | 'Multiply'
  | 'Screen'
  | 'Overlay'
  | 'Darken'
  | 'Lighten'
  | 'ColorDodge'
  | 'ColorBurn'
  | 'HardLight'
  | 'SoftLight'
  | 'Difference'
  | 'Exclusion'
  | 'Hue'
  | 'Saturation'
  | 'Color'
  | 'Luminosity';

const BLEND_MODES = {
  Normal: true,
  Multiply: true,
  Screen: true,
  Overlay: true,
  Darken: true,
  Lighten: true,
  ColorDodge: true,
  ColorBurn: true,
  HardLight: true,
  SoftLight: true,
  Difference: true,
  Exclusion: true,
  Hue: true,
  Saturation: true,
  Color: true,
  Luminosity: true,
} as const satisfies Record<BlendMode, true>;

const isBlendMode = (name: string): name is BlendMode => Object.hasOwn(BLEND_MODES, name);

/** The blend mode a name gives, Normal for a name that is not a standard blend mode (ISO 32000-1:2008, 11.3.5: an unrecognised name is treated as Normal). */
export const blendModeOf = (name: string): BlendMode => (isBlendMode(name) ? name : 'Normal');

const screen = (backdrop: number, source: number): number => backdrop + source - backdrop * source;

const hardLight = (backdrop: number, source: number): number => (source <= 0.5 ? backdrop * 2 * source : screen(backdrop, 2 * source - 1));

// ISO 32000-1:2008, 11.3.5.2, Table 136, SoftLight: D(x) = ((16x − 12)x + 4)x for x ≤ 0.25, else √x.
const softLightD = (value: number): number => (value <= 0.25 ? ((16 * value - 12) * value + 4) * value : Math.sqrt(value));

/**
 * A separable blend function B(cb, cs) of one component, backdrop and source from 0 to 1 (ISO 32000-1:2008, 11.3.5.2, Table 136).
 * ColorDodge and ColorBurn take the corner cases ISO 32000-2:2020, 11.3.5.2 adds: a backdrop of 0 dodges to 0 and a backdrop of 1 burns to 1, whatever the source, where ISO 32000-1 gives 1 and 0 at a source of 1 and 0.
 */
const separable = (mode: Exclude<BlendMode, 'Hue' | 'Saturation' | 'Color' | 'Luminosity'>, backdrop: number, source: number): number => {
  switch (mode) {
    case 'Multiply':
      return backdrop * source;
    case 'Screen':
      return screen(backdrop, source);
    case 'Overlay':
      return hardLight(source, backdrop);
    case 'Darken':
      return Math.min(backdrop, source);
    case 'Lighten':
      return Math.max(backdrop, source);
    case 'ColorDodge':
      return backdrop <= 0 ? 0 : source >= 1 ? 1 : Math.min(1, backdrop / (1 - source));
    case 'ColorBurn':
      return backdrop >= 1 ? 1 : source <= 0 ? 0 : 1 - Math.min(1, (1 - backdrop) / source);
    case 'HardLight':
      return hardLight(backdrop, source);
    case 'SoftLight':
      return source <= 0.5 ? backdrop - (1 - 2 * source) * backdrop * (1 - backdrop) : backdrop + (2 * source - 1) * (softLightD(backdrop) - backdrop);
    case 'Difference':
      return Math.abs(backdrop - source);
    case 'Exclusion':
      return backdrop + source - 2 * backdrop * source;
    case 'Normal':
      return source;
  }
};

// ISO 32000-1:2008, 11.3.5.3: Lum(C) = 0.3 Cred + 0.59 Cgreen + 0.11 Cblue.
const lum = (red: number, green: number, blue: number): number => 0.3 * red + 0.59 * green + 0.11 * blue;

// ISO 32000-1:2008, 11.3.5.3, SetLum(C, l) with ClipColor(C): the colour moved to luminosity `l`, then brought inside 0 to 1 along the line through its luminosity.
const setLum = (red: number, green: number, blue: number, luminosity: number, out: Float64Array): void => {
  const shift = luminosity - lum(red, green, blue);
  let r = red + shift;
  let g = green + shift;
  let b = blue + shift;
  const l = lum(r, g, b);
  const least = Math.min(r, g, b);
  const most = Math.max(r, g, b);
  // A component below 0 or above 1 means the components differ, so l lies strictly between the least and the most and neither divisor is 0; the guards keep a rounding error from dividing by 0.
  if (least < 0 && l - least > 0) {
    const scale = l / (l - least);
    r = l + (r - l) * scale;
    g = l + (g - l) * scale;
    b = l + (b - l) * scale;
  }
  if (most > 1 && most - l > 0) {
    const scale = (1 - l) / (most - l);
    r = l + (r - l) * scale;
    g = l + (g - l) * scale;
    b = l + (b - l) * scale;
  }
  out[0] = r;
  out[1] = g;
  out[2] = b;
};

// ISO 32000-1:2008, 11.3.5.3, SetSat(C, s): the colour's greatest component set to s, its least to 0 and the middle one scaled between them, or every component 0 for a grey; with two components equal, either order gives the same colour.
const setSat = (red: number, green: number, blue: number, saturation: number, out: Float64Array): void => {
  const most = Math.max(red, green, blue);
  const least = Math.min(red, green, blue);
  const range = most - least;
  const scaled = (value: number): number => (range > 0 ? ((value - least) * saturation) / range : 0);
  out[0] = scaled(red);
  out[1] = scaled(green);
  out[2] = scaled(blue);
};

const SCRATCH = new Float64Array(3);

/**
 * Writes the blend function B(Cb, Cs) of `mode` into `out`, its red, green and blue from 0 to 1, for a backdrop and a source colour whose components run from 0 to 1, in an additive blending colour space (ISO 32000-1:2008, 11.3.5): Table 136's separable functions component by component, and Table 137's Hue, Saturation, Color and Luminosity on the whole colour.
 * Normal gives the source colour as it is; every step uses only + − × ÷, minimum, maximum, absolute value and square root.
 */
export const blendColour = (
  mode: BlendMode,
  backdropRed: number,
  backdropGreen: number,
  backdropBlue: number,
  sourceRed: number,
  sourceGreen: number,
  sourceBlue: number,
  out: Float64Array,
): void => {
  switch (mode) {
    case 'Hue':
      setSat(
        sourceRed,
        sourceGreen,
        sourceBlue,
        Math.max(backdropRed, backdropGreen, backdropBlue) - Math.min(backdropRed, backdropGreen, backdropBlue),
        SCRATCH,
      );
      setLum(SCRATCH[0] ?? 0, SCRATCH[1] ?? 0, SCRATCH[2] ?? 0, lum(backdropRed, backdropGreen, backdropBlue), out);
      return;
    case 'Saturation':
      setSat(backdropRed, backdropGreen, backdropBlue, Math.max(sourceRed, sourceGreen, sourceBlue) - Math.min(sourceRed, sourceGreen, sourceBlue), SCRATCH);
      setLum(SCRATCH[0] ?? 0, SCRATCH[1] ?? 0, SCRATCH[2] ?? 0, lum(backdropRed, backdropGreen, backdropBlue), out);
      return;
    case 'Color':
      setLum(sourceRed, sourceGreen, sourceBlue, lum(backdropRed, backdropGreen, backdropBlue), out);
      return;
    case 'Luminosity':
      setLum(backdropRed, backdropGreen, backdropBlue, lum(sourceRed, sourceGreen, sourceBlue), out);
      return;
    default:
      out[0] = separable(mode, backdropRed, sourceRed);
      out[1] = separable(mode, backdropGreen, sourceGreen);
      out[2] = separable(mode, backdropBlue, sourceBlue);
  }
};
