import type { Paint, SpotColor } from '../model/illustratorDocument.ts';
import type { Approximation, RefusedConstruct } from './pageItems.ts';
import type { GeometryPaint, PaintColor } from '@pdfwright/core/inspect';

import { DEFAULT_FRACTION_DIGITS } from '@pdfwright/core';
import { readColorantName } from '@pdfwright/core/inspect';

import { DEFAULT_REGISTRATION_NAME } from '../model/documentLimits.ts';
import { isWritableSpotName } from '../model/spotName.ts';
import { vanishesOnPage } from '../model/validateDocument.ts';

export type Cmyk = readonly [c: number, m: number, y: number, k: number];

/** The process colour the model holds for components in DeviceCMYK, or in DeviceGray as the black ISO 32000-1:2008, 10.3.3 gives a grey level; undefined in any other family. */
export const deviceCmyk = (family: string, components: ReadonlyArray<number>): Cmyk | undefined => {
  if (family === 'DeviceGray') {
    const [gray = 0] = components;
    return [0, 0, 0, 1 - gray];
  }
  if (family === 'DeviceCMYK') {
    const [c = 0, m = 0, y = 0, k = 0] = components;
    return [c, m, y, k];
  }
  return undefined;
};

/** Half a unit in the last decimal place the writer's default `fractionDigits` keeps, below which a visible page written at the default cannot show a difference. */
export const TINT_TOLERANCE: number = 0.5 / Array.from({ length: DEFAULT_FRACTION_DIGITS }).reduce<number>(scale => scale * 10, 1);

/** Whether `painted` is `tint` times the alternate at tint 1.0, `full`, as the writer's tint transform gives it, within `TINT_TOLERANCE` (ISO 32000-1:2008, 8.6.6.4). */
export const linearTint = (painted: Cmyk, full: Cmyk, tint: number): boolean =>
  painted.every((component, index) => Math.abs(component - tint * (full[index] ?? 0)) <= TINT_TOLERANCE);

/** The spot of the colorant whose name is `bytes` and whose alternate at tint 1.0 is `full`, named by `readColorantName` with the bytes as `nameBytes` where they are not the name in UTF-8; undefined where the writer cannot hold the name. */
export const spotColour = (bytes: Uint8Array, full: Cmyk): SpotColor | undefined => {
  const name = readColorantName(bytes);
  // The writers hold a registration swatch of that name in every document.
  if (name === undefined || name.text === DEFAULT_REGISTRATION_NAME || !isWritableSpotName(name.text, bytes)) {
    return undefined;
  }
  const alternate = { space: 'cmyk', components: full } as const;
  // Valid UTF-8 decodes and encodes back to the same bytes.
  return name.encoding === 'utf8' ? { name: name.text, alternate } : { name: name.text, nameBytes: bytes, alternate };
};

const processCmyk = ({ space, components }: PaintColor): Cmyk | undefined => deviceCmyk(space.family, components);

/** The paints a page colour converts to: the converter refuses a Separation of All, which registration would paint, as an unsupported colour space. */
export type ConvertedPaint = Extract<Paint, { readonly kind: 'process' | 'spot' }>;

// A paint's colour as the model holds it, with the approximations made, or the construct that refuses it.
type Converted = { readonly paint: ConvertedPaint; readonly approximations: ReadonlyArray<Approximation> } | { readonly construct: RefusedConstruct };

/** The colour a paint deposits before a blend mode mixes it with what lies below, where the walk resolves it. */
export const paintedColour = (paint: GeometryPaint): PaintColor | undefined =>
  paint.mark === 'color' || (paint.mark === 'unknown' && paint.unknownBecause === 'blend-mode') ? paint.color : undefined;

/** The colour of a paint as the model holds it, or the construct that refuses it. */
export const convertColour = (paint: GeometryPaint, colour: PaintColor): Converted => {
  const { overprint, overprintMode } = paint;
  const { space } = colour;
  const icc = space.family === 'ICCBased' && space.components === 4;
  const process = icc ? [...colour.components] : processCmyk(colour);
  // An ICCBased space's Range can admit components outside 0 to 1 (ISO 32000-1:2008, 8.6.5.5, Table 66), which no process colour holds.
  if (process?.some(component => component < 0 || component > 1)) {
    return { construct: 'color-space' };
  }
  if (process !== undefined) {
    // ISO 32000-1:2008, 8.6.7 applies overprint mode 1 to DeviceCMYK and, through 8.6.5.7, to a CIE-based space converted to it, not to DeviceGray.
    if (overprint && (space.family === 'DeviceGray' || overprintMode === 0)) {
      return { construct: 'overprint-mode' };
    }
    // The writer refuses a paint that mode 1 leaves on no plate, its components those the page writes as 0.
    if (overprint && process.every(component => component === 0 || vanishesOnPage(component))) {
      return { construct: 'overprint-mode' };
    }
    const [c = 0, m = 0, y = 0, k = 0] = process;
    // ISO 32000-1:2008, 8.6.5.7 and 8.6.7: overprint mode 1 leaves the plate of a component of 0 where the ICCBased space is converted implicitly to the device's CMYK, which the reader decides, and always where the paint is in DeviceCMYK.
    const doubted = icc && overprint && process.includes(0);
    return {
      paint: { kind: 'process', cmyk: [c, m, y, k] },
      approximations: [...(icc ? (['icc-profile-dropped'] as const) : []), ...(doubted ? (['icc-overprint-assumed'] as const) : [])],
    };
  }
  if (space.family !== 'Separation') {
    return { construct: 'color-space' };
  }
  // The walk gives no alternate at tint 1.0 for the colorants All and None, which 8.6.6.4 gives special meanings.
  const full = paint.fullTintAlternate === undefined ? undefined : processCmyk(paint.fullTintAlternate);
  const painted = colour.alternate === undefined ? undefined : processCmyk(colour.alternate);
  if (full === undefined || painted === undefined) {
    return { construct: 'color-space' };
  }
  const spot = spotColour(space.colorantBytes, full);
  if (spot === undefined) {
    return { construct: 'spot-name' };
  }
  const [tint = 1] = colour.components;
  // ISO 32000-1:2008, 8.6.6.4: the writer's tint transform gives tint × the alternate at 1.0, compared in the process colour the model holds.
  return { paint: { kind: 'spot', spot, tint }, approximations: linearTint(painted, full, tint) ? [] : ['tint-transform-linearized'] };
};
