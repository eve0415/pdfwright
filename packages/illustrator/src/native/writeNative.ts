import type { NativeData } from '../container/privateData.ts';
import type { IllustratorDocument } from '../model/illustratorDocument.ts';
import type { PreparedDocument } from '../model/prepareDocument.ts';
import type { NativeOrigin } from './nativeOrigin.ts';

import { coordinateNumber } from '../model/coordinateNumber.ts';
import { writtenArtboard } from '../model/firstArtboard.ts';
import { prepareDocument } from '../model/prepareDocument.ts';

import { nameBasedUuid } from './nameBasedUuid.ts';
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
}

const number = coordinateNumber;

/** Serializes the native layer copy with a metadata prefix ending at `%%EndComments`. */
export const writeNative = (
  document: IllustratorDocument,
  options: WriteNativeOptions = {},
  prepared: PreparedDocument = prepareDocument(document),
): NativeData => {
  const layerWriter = createNativeWriter();
  const yOffset = options.nativeOrigin === 'artboard-top-left' ? -number(writtenArtboard(document).height) : 0;
  const formatPoint = createPointFormatter();
  const xmlIdentifiers = layerXmlIdentifiers(document.layers.map(layer => layer.name));
  for (const [index, layer] of document.layers.entries()) {
    writeLayer(layerWriter, layer, { index, xmlIdentifier: xmlIdentifiers[index] ?? '', yOffset, formatPoint });
  }
  const layers = layerWriter.finish();
  const artboardUuid = nameBasedUuid('artboard', layers);
  const writer = createNativeWriter();
  const metaDataLength = writeHeader(writer, document, { ...options, prepared, formatPoint });
  writer.line('%%BeginProlog');
  writer.line('%%EndProlog');
  writer.line('%%BeginSetup');
  writePalette(writer, document, prepared.colors.spots);
  writeDocumentData(writer, document, options.nativeOrigin === undefined ? { artboardUuid } : { artboardUuid, nativeOrigin: options.nativeOrigin });
  writer.line('%%EndSetup');
  writer.raw(layers);
  writer.line('%%PageTrailer');
  writer.line('gsave annotatepage grestore showpage');
  writer.line('%%Trailer');
  writer.line('%%EOF');
  return { bytes: writer.finish(), metaDataLength };
};
