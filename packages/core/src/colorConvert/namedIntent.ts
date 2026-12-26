import type { RenderingIntent } from '../icc/iccStructure.ts';

import { nameIs } from '../object/nameBytes.ts';

/** The rendering intent that a name in a file gives. */
export const namedIntent = (name: Uint8Array): RenderingIntent => {
  if (nameIs(name, 'Perceptual')) {
    return 'perceptual';
  }
  if (nameIs(name, 'Saturation')) {
    return 'saturation';
  }
  // ISO 32000-1:2008, 8.6.5.8: an unrecognised intent defaults to RelativeColorimetric.
  return nameIs(name, 'AbsoluteColorimetric') ? 'absoluteColorimetric' : 'relativeColorimetric';
};
