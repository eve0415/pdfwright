import type { IllustratorDocument, SpotColor } from '../model/illustratorDocument.ts';
import type { NativeWriter } from './nativeWriter.ts';

import { writtenArtboard } from '../model/firstArtboard.ts';
import { spotNameBytes } from '../model/spotName.ts';

import { documentColors } from './writeHeader.ts';
import { writeSpotPaint } from './writeSpotPaint.ts';

/** Writes the observed spot palette without a locale-specific registration swatch. */
export const writePalette = (writer: NativeWriter, document: IllustratorDocument, spots: ReadonlyArray<SpotColor> = documentColors(document).spots): void => {
  writtenArtboard(document);
  writer.line('%AI5_BeginPalette');
  writer.line('0 0 Pb');
  for (const spot of spots) {
    const name = { literalBytes: spotNameBytes(spot) };
    writeSpotPaint(writer, spot, 1, 'fill');
    writer.line(name);
    writer.line('Pc');
  }
  writer.line('PB');
  writer.line('%AI5_EndPalette');
};
