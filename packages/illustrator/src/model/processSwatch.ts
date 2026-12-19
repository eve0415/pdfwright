import type { ProcessSwatch, SpotColor } from './illustratorDocument.ts';

import { spotNameKey } from './spotName.ts';

/** The process colorants in the order of DeviceCMYK components, by the names a Separation space gives them (ISO 32000-1:2008, 8.6.6.4). */
export const PROCESS_PLATES = ['Cyan', 'Magenta', 'Yellow', 'Black'] as const;

export type ProcessPlate = (typeof PROCESS_PLATES)[number];

const encoder = new TextEncoder();

/** The one plate a swatch prints at full tint, or undefined for a swatch of any other colour, which no Separation of a process colorant paints. */
export const swatchPlate = (cmyk: ProcessSwatch['cmyk']): ProcessPlate | undefined => {
  const plate = cmyk.indexOf(1);
  return cmyk.every((component, index) => component === (index === plate ? 1 : 0)) ? PROCESS_PLATES[plate] : undefined;
};

/** The spot a page paints a raster of a process swatch with: the Separation of the swatch's plate, whose tint transform gives the swatch's colour. */
export const plateSpot = ({ cmyk }: ProcessSwatch, plate: ProcessPlate): SpotColor => ({ name: plate, alternate: { space: 'cmyk', components: cmyk } });

/** The UTF-8 bytes of a swatch name in hexadecimal, which tell native names apart and order them. */
export const swatchNameKey = (name: string): string => spotNameKey(encoder.encode(name));
