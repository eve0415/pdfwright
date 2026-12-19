import type { NativeData } from '../container/privateData.ts';
import type { IllustratorDocument } from '../model/illustratorDocument.ts';
import type { PreparedDocument } from '../model/prepareDocument.ts';
import type { NativeCompatibility } from './nativeCompatibility.ts';
import type { NativeOrigin } from './nativeOrigin.ts';

import { md5 } from '@pdfwright/core';

import { coordinateNumber } from '../model/coordinateNumber.ts';
import { firstArtboard } from '../model/firstArtboard.ts';
import { prepareDocument } from '../model/prepareDocument.ts';
import { refuseArtboards } from '../model/unwrittenFeatures.ts';

import { nameBasedUuidOfDigest } from './nameBasedUuid.ts';
import { layerXmlIdentifiers } from './nativeString.ts';
import { createNativeWriter } from './nativeWriter.ts';
import { writeDocumentData } from './writeDocumentData.ts';
import { writeHeader } from './writeHeader.ts';
import { writeLayer } from './writeLayer.ts';
import { writePalette } from './writePalette.ts';
import { createPointFormatter } from './writePath.ts';

export interface WriteNativeOptions {
  readonly creator?: string;
  readonly nativeOrigin?: NativeOrigin;
  /** `'pdf'` by default. */
  readonly compatibility?: NativeCompatibility;
}

const number = coordinateNumber;

/** Serializes the native layer copy with a metadata prefix ending at `%%EndComments`. */
export const writeNative = (
  document: IllustratorDocument,
  options: WriteNativeOptions = {},
  prepared: PreparedDocument = prepareDocument(document),
): NativeData => {
  refuseArtboards(document, prepared.admitted);
  const compatibility = options.compatibility ?? 'pdf';
  const layerWriter = createNativeWriter();
  const yOffset = options.nativeOrigin === 'artboard-top-left' ? -number(firstArtboard(document).height) : 0;
  const formatPoint = createPointFormatter();
  const xmlIdentifiers = layerXmlIdentifiers(document.layers.map(layer => layer.name));
  for (const [index, layer] of document.layers.entries()) {
    writeLayer(layerWriter, layer, { index, xmlIdentifier: xmlIdentifiers[index] ?? '', yOffset, formatPoint, compatibility });
  }
  const layers = layerWriter.finish();
  // The first artboard's identifier is derived with an empty path, as when the writer wrote one artboard, and each later one's with its index in the artboards.
  // The form of PDFs saved with editing capabilities digests the layers' bytes, rasters included; the form of compatibility 17 digests them with each raster plane counted as the MD5 digest of its samples, so that the identifier needs no second read of them.
  const layersDigest = compatibility === 'pdf' ? md5(layers) : layerWriter.digest();
  const artboardUuids = document.artboards.map((_artboard, index) => nameBasedUuidOfDigest('artboard', layersDigest, index === 0 ? '' : String(index)));
  const writer = createNativeWriter();
  const metaDataLength = writeHeader(writer, document, { ...options, prepared, formatPoint });
  writer.line('%%BeginProlog');
  writer.line('%%EndProlog');
  writer.line('%%BeginSetup');
  writePalette(writer, document, prepared.colors);
  writeDocumentData(writer, document, options.nativeOrigin === undefined ? { artboardUuids } : { artboardUuids, nativeOrigin: options.nativeOrigin });
  writer.line('%%EndSetup');
  writer.raw(layers);
  writer.line('%%PageTrailer');
  writer.line('gsave annotatepage grestore showpage');
  writer.line('%%Trailer');
  writer.line('%%EOF');
  return { bytes: writer.finish(), metaDataLength };
};
