import type { SpotColor } from '../model/illustratorDocument.ts';

import { DEFAULT_FRACTION_DIGITS } from '@pdfwright/core';
import { readColorantName } from '@pdfwright/core/inspect';

import { isWritableSpotName } from '../model/spotName.ts';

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
  if (name === undefined || !isWritableSpotName(name.text, bytes)) {
    return undefined;
  }
  const alternate = { space: 'cmyk', components: full } as const;
  // Valid UTF-8 decodes and encodes back to the same bytes.
  return name.encoding === 'utf8' ? { name: name.text, alternate } : { name: name.text, nameBytes: bytes, alternate };
};
