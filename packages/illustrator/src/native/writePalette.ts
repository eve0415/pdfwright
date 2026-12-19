import type { IllustratorDocument } from '../model/illustratorDocument.ts';
import type { NativeWriter } from './nativeWriter.ts';
import type { DocumentColors } from './writeHeader.ts';

import { documentColors } from './writeHeader.ts';
import { writeSpotPaint } from './writeSpotPaint.ts';
import { writeSwatchFill } from './writeSwatchFill.ts';

/** Writes the observed palette of process and spot swatches without a locale-specific registration swatch. */
export const writePalette = (
  writer: NativeWriter,
  document: IllustratorDocument,
  { spots, swatches }: Pick<DocumentColors, 'spots' | 'swatches'> = documentColors(document),
): void => {
  writer.line('%AI5_BeginPalette');
  writer.line('0 0 Pb');
  for (const swatch of swatches) {
    writeSwatchFill(writer, swatch);
    writer.line({ utf8: swatch.name });
    writer.line('Pc');
  }
  for (const spot of spots) {
    const name = { utf8: spot.name };
    writeSpotPaint(writer, spot, 1, 'fill');
    writer.line(name);
    writer.line('Pc');
  }
  writer.line('PB');
  writer.line('%AI5_EndPalette');
};
