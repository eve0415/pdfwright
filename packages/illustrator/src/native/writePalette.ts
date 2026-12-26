import type { DocumentColors } from '../model/documentColors.ts';
import type { IllustratorDocument } from '../model/illustratorDocument.ts';
import type { NativeWriter } from './nativeWriter.ts';

import { documentColors } from '../model/documentColors.ts';
import { DEFAULT_REGISTRATION_NAME } from '../model/documentLimits.ts';

import { writeRegistrationPaint } from './writePath.ts';
import { writeSpotPaint } from './writeSpotPaint.ts';
import { writeSwatchFill } from './writeSwatchFill.ts';

/** Writes the palette: the registration swatch under the document's registration name, only when a path paints registration, since Illustrator localizes that name and holds its own registration swatch in every document, then the process swatches that rasters tint and the spots. */
export const writePalette = (
  writer: NativeWriter,
  document: IllustratorDocument,
  { spots, swatches, registration }: Pick<DocumentColors, 'spots' | 'swatches' | 'registration'> = documentColors(document),
): void => {
  writer.line('%AI5_BeginPalette');
  writer.line('0 0 Pb');
  if (registration) {
    const name = document.registrationName ?? DEFAULT_REGISTRATION_NAME;
    writeRegistrationPaint(writer, name, 1, 'fill');
    writer.line({ utf8: name });
    writer.line('Pc');
  }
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
