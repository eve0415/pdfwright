import type { NativeData, NativeRuns } from '../container/privateData.ts';
import type { IllustratorDocument } from '../model/illustratorDocument.ts';
import type { PreparedDocument } from '../model/prepareDocument.ts';
import type { RasterPlaneStore } from '../model/rasterPlanes.ts';
import type { NativeCompatibility } from './nativeCompatibility.ts';
import type { NativeOrigin } from './nativeOrigin.ts';
import type { NativeWriter } from './nativeWriter.ts';
import type { TransparencyState } from './writeGroup.ts';

import { md5 } from '@pdfwright/core';

import { coordinateNumber } from '../model/coordinateNumber.ts';
import { firstArtboard } from '../model/firstArtboard.ts';
import { prepareDocument } from '../model/prepareDocument.ts';
import { createRasterPlaneStore } from '../model/rasterPlanes.ts';

import { nameBasedUuidOfDigest } from './nameBasedUuid.ts';
import { layerXmlIdentifiers } from './nativeString.ts';
import { createNativeWriter } from './nativeWriter.ts';
import { writeDocumentData } from './writeDocumentData.ts';
import { writeGradientDefinitions } from './writeGradient.ts';
import { writeHeader } from './writeHeader.ts';
import { writeLayer } from './writeLayer.ts';
import { writePalette } from './writePalette.ts';

export interface WriteNativeOptions {
  readonly creator?: string;
  readonly nativeOrigin?: NativeOrigin;
  /** `'pdf'` by default. */
  readonly compatibility?: NativeCompatibility;
  /** The compressed planes of the write, shared with the page; a fresh store is used when omitted. */
  readonly planes?: RasterPlaneStore;
}

const number = coordinateNumber;

/** Writes the native layer copy into a writer, and gives the length of its metadata prefix, which ends at `%%EndComments`. */
export const writeNativeCopy = (
  document: IllustratorDocument,
  options: WriteNativeOptions,
  prepared: PreparedDocument,
): { readonly writer: NativeWriter; readonly metaDataLength: number } => {
  const compatibility = options.compatibility ?? 'pdf';
  const planes = options.planes ?? createRasterPlaneStore();
  const layerWriter = createNativeWriter();
  const yOffset = options.nativeOrigin === 'artboard-top-left' ? -number(firstArtboard(document).height) : 0;
  const xmlIdentifiers = layerXmlIdentifiers(document.layers.map(layer => layer.name));
  // Which object Illustrator applies a transparency line to is not known, so one state follows the whole stream, across layers.
  const transparencyState: TransparencyState = { value: 'neutral' };
  for (const [index, layer] of document.layers.entries()) {
    writeLayer(layerWriter, layer, {
      index,
      xmlIdentifier: xmlIdentifiers[index] ?? '',
      yOffset,
      compatibility,
      planes,
      transparencyState,
      registrationName: document.registrationName,
      gradientNames: prepared.gradients.names,
    });
  }
  // The first artboard's identifier is derived with an empty path, as when the writer wrote one artboard, and each later one's with its index in the artboards.
  // The form of PDFs saved with editing capabilities digests the layers' bytes, rasters included; the form of compatibility 17 digests them with each raster plane counted as its identity, the MD5 digest of its samples or, for a plane made without a digest, of its checksum and length, so that the identifier needs no second read of them.
  const layers = compatibility === 'pdf' ? layerWriter.finish() : undefined;
  const layersDigest = layers === undefined ? layerWriter.digest() : md5(layers);
  const artboardUuids = document.artboards.map((_artboard, index) => nameBasedUuidOfDigest('artboard', layersDigest, index === 0 ? '' : String(index)));
  const writer = createNativeWriter();
  const metaDataLength = writeHeader(writer, document, { ...options, prepared });
  writer.line('%%BeginProlog');
  writer.line('%%EndProlog');
  writer.line('%%BeginSetup');
  writeGradientDefinitions(writer, prepared.gradients.definitions);
  writePalette(writer, document, prepared.colors);
  writeDocumentData(writer, document, options.nativeOrigin === undefined ? { artboardUuids } : { artboardUuids, nativeOrigin: options.nativeOrigin });
  writer.line('%%EndSetup');
  if (layers === undefined) {
    writer.append(layerWriter);
  } else {
    writer.raw(layers);
  }
  writer.line('%%PageTrailer');
  writer.line('gsave annotatepage grestore showpage');
  writer.line('%%Trailer');
  writer.line('%%EOF');
  return { writer, metaDataLength };
};

/** Serializes the native layer copy in one array. */
export const writeNative = (
  document: IllustratorDocument,
  options: WriteNativeOptions = {},
  prepared: PreparedDocument = prepareDocument(document),
): NativeData => {
  const { writer, metaDataLength } = writeNativeCopy(document, options, prepared);
  return { bytes: writer.finish(), metaDataLength };
};

/** Serializes the native layer copy as compressed runs, so that no array has to hold it, with its metadata prefix. */
export const writeNativeRuns = (document: IllustratorDocument, options: WriteNativeOptions, prepared: PreparedDocument): NativeRuns => {
  const { writer, metaDataLength } = writeNativeCopy(document, options, prepared);
  return { metaData: writer.prefix(metaDataLength), runs: writer.runs() };
};
