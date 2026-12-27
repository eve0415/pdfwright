import type { PagePaint, PaintColour } from '@pdfwright/core/inspect';

import { loadDocument } from '@pdfwright/core';
import { walkPaints } from '@pdfwright/core/inspect';

const isWhite = ({ space, components, alternate }: PaintColour): boolean => {
  switch (space.family) {
    case 'DeviceGray':
    case 'DeviceRGB': {
      return components.every(value => value === 1);
    }
    case 'DeviceCMYK': {
      return components.every(value => value === 0);
    }
    case 'Separation':
    case 'DeviceN': {
      return components.every(value => value === 0) && alternate !== undefined && isWhite(alternate);
    }
    default: {
      return false;
    }
  }
};

const leavesNoInk = (paint: PagePaint): boolean => paint.mark === 'none' || (paint.mark === 'colour' && isWhite(paint.colour));

export const paintsOnlyWhite = (input: Uint8Array, pageIndex: number): boolean => {
  const walk = walkPaints(loadDocument(input), pageIndex, paint => (leavesNoInk(paint) ? undefined : 'stop'), { annotations: 'printable' });
  return walk.complete && !walk.stopped;
};
