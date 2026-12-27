import type { PaintPath } from '@pdfwright/core/inspect';

import { loadDocument } from '@pdfwright/core';
import { walkGeometry } from '@pdfwright/core/inspect';

export interface CutLines {
  readonly paths: ReadonlyArray<PaintPath>;
  readonly complete: boolean;
}

export const cutLines = (input: Uint8Array, pageIndex: number): CutLines => {
  const paths: Array<PaintPath> = [];
  const walk = walkGeometry(loadDocument(input), pageIndex, paint => {
    // Clip nodes come as events of their own, beside the paints.
    if (paint.operation === 'clip') {
      return undefined;
    }
    const space = paint.mark === 'none' ? undefined : paint.colour?.space;
    if (paint.operation === 'stroke' && paint.path !== undefined && space?.family === 'Separation' && space.colorant === 'CutContour') {
      paths.push(paint.path);
    }
    return undefined;
  });
  return { paths, complete: walk.complete };
};
