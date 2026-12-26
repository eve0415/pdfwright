import type { NativeData, NativeRuns } from '../container/privateData.ts';
import type { IllustratorDocument } from '../model/illustratorDocument.ts';
import type { PreparedDocument } from '../model/prepareDocument.ts';
import type { RasterPlaneStore } from '../model/rasterPlanes.ts';
import type { NativeCompatibility } from './nativeCompatibility.ts';
import type { NativeOrigin } from './nativeOrigin.ts';
import type { NativeWriter } from './nativeWriter.ts';
import type { TransparencyState } from './writeGroup.ts';

import { md5 } from '@pdfwright/core/codec';

import { coordinateNumber } from '../geometry/coordinateNumber.ts';
import { firstArtboard } from '../model/firstArtboard.ts';
import { prepareDocument } from '../model/prepareDocument.ts';
import { createRasterPlaneStore } from '../model/rasterPlanes.ts';
import { layerXmlIdentifiers } from '../syntax/nativeString.ts';

import { nameBasedUuidOfDigest } from './nameBasedUuid.ts';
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

const encoder = new TextEncoder();

// An identifier is 36 ASCII characters (RFC 9562, 4), so one can stand in the place of another that is known only later.
const PENDING_UUID = '00000000-0000-0000-0000-000000000000';

// The first artboard's identifier is derived with an empty path, as when the writer wrote one artboard, and each later one's with its index in the artboards.
const artboardUuid = (layersDigest: Uint8Array, index: number): string => nameBasedUuidOfDigest('artboard', layersDigest, index === 0 ? '' : String(index));

const writeLayers = (document: IllustratorDocument, options: WriteNativeOptions, prepared: PreparedDocument): NativeWriter => {
  const compatibility = options.compatibility ?? 'pdf';
  const planes = options.planes ?? createRasterPlaneStore();
  const writer = createNativeWriter();
  const yOffset = options.nativeOrigin === 'artboard-top-left' ? -number(firstArtboard(document).height) : 0;
  const xmlIdentifiers = layerXmlIdentifiers(document.layers.map(layer => layer.name));
  // Carry the last Xy across layers so a clipping path can reset it.
  const transparencyState: TransparencyState = { value: 'neutral' };
  for (const [index, layer] of document.layers.entries()) {
    writeLayer(writer, layer, {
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
  return writer;
};

// The whole native copy around the layers, with the identifiers given for the artboards, and where the layers and each identifier stand in it.
const writeCopy = (
  document: IllustratorDocument,
  options: WriteNativeOptions,
  prepared: PreparedDocument,
  { layers, layersDigest, artboardUuids }: { readonly layers: NativeWriter; readonly layersDigest?: Uint8Array; readonly artboardUuids: ReadonlyArray<string> },
): {
  readonly writer: NativeWriter;
  readonly metaDataLength: number;
  readonly layersOffset: number;
  readonly uuidOffsets: ReadonlyArray<number>;
} => {
  const writer = createNativeWriter();
  const metaDataLength = writeHeader(writer, document, { ...options, prepared });
  writer.line('%%BeginProlog');
  writer.line('%%EndProlog');
  writer.line('%%BeginSetup');
  writeGradientDefinitions(writer, prepared.gradients.definitions);
  writePalette(writer, document, prepared.colors);
  const uuidOffsets = writeDocumentData(
    writer,
    document,
    options.nativeOrigin === undefined ? { artboardUuids } : { artboardUuids, nativeOrigin: options.nativeOrigin },
  );
  writer.line('%%EndSetup');
  const layersOffset = writer.offset;
  writer.append(layers, layersDigest);
  writer.line('%%PageTrailer');
  writer.line('gsave annotatepage grestore showpage');
  writer.line('%%Trailer');
  writer.line('%%EOF');
  return { writer, metaDataLength, layersOffset, uuidOffsets };
};

export type Compatibility17NativeOptions = WriteNativeOptions & { readonly compatibility: 'illustrator-17' };

/** Writes the native layer copy of the form of compatibility 17 into a writer, and gives the length of its metadata prefix, which ends at `%%EndComments`. */
export const writeNativeCopy = (
  document: IllustratorDocument,
  options: Compatibility17NativeOptions,
  prepared: PreparedDocument,
): { readonly writer: NativeWriter; readonly metaDataLength: number } => {
  const layers = writeLayers(document, options, prepared);
  // This form digests the layers with each raster plane counted as its identity, the MD5 digest of its samples or, for a plane made without a digest, of its checksum and length, so that the identifier needs no second read of them.
  const layersDigest = layers.digest();
  const artboardUuids = document.artboards.map((_artboard, index) => artboardUuid(layersDigest, index));
  const { writer, metaDataLength } = writeCopy(document, options, prepared, { layers, layersDigest, artboardUuids });
  return { writer, metaDataLength };
};

// The form of PDFs saved with editing capabilities digests the layers' bytes, rasters included. They are digested where the one array of the copy holds them, so that they are not joined in a second array and no plane is decompressed again for the digest, and the identifiers, which stand before them, are then written over pending ones.
const writeEditableCopy = (document: IllustratorDocument, options: WriteNativeOptions, prepared: PreparedDocument): NativeData => {
  const layers = writeLayers(document, options, prepared);
  const pending = document.artboards.map(() => PENDING_UUID);
  const { writer, metaDataLength, layersOffset, uuidOffsets } = writeCopy(document, options, prepared, { layers, artboardUuids: pending });
  const bytes = writer.finish();
  const layersDigest = md5(bytes.subarray(layersOffset, layersOffset + layers.offset));
  for (const [index, offset] of uuidOffsets.entries()) {
    bytes.set(encoder.encode(artboardUuid(layersDigest, index)), offset);
  }
  return { bytes, metaDataLength };
};

/** Serializes the native layer copy in one array. */
export const writeNative = (
  document: IllustratorDocument,
  options: WriteNativeOptions = {},
  prepared: PreparedDocument = prepareDocument(document),
): NativeData => {
  const { compatibility } = options;
  if (compatibility !== 'illustrator-17') {
    return writeEditableCopy(document, options, prepared);
  }
  const { writer, metaDataLength } = writeNativeCopy(document, { ...options, compatibility }, prepared);
  return { bytes: writer.finish(), metaDataLength };
};

/** Serializes the native layer copy of the form of compatibility 17 as compressed runs, so that no array has to hold it, with its metadata prefix. */
export const writeNativeRuns = (document: IllustratorDocument, options: Compatibility17NativeOptions, prepared: PreparedDocument): NativeRuns => {
  const { writer, metaDataLength } = writeNativeCopy(document, options, prepared);
  return { metaData: writer.prefix(metaDataLength), runs: writer.runs() };
};
