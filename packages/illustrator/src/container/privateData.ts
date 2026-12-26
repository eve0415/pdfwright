import type { NativeCompression } from '../zstd/frame.ts';
import type { PdfDate, PdfDocument, PdfObject, PdfPage, PdfReference, StreamBytes } from '@pdfwright/core';
import type { FlateRun } from '@pdfwright/core/codec';

import { InvalidArgumentError, PdfDictionaryEntries, pdfDateString, pdfDictionary, pdfInteger, pdfName, pdfString } from '@pdfwright/core';
import { joinFlateRuns, allocateBytes, isUint8Array } from '@pdfwright/core/codec';

import { encodeRawFrame, encodeZstandardFrame, normalizeZstandardFrame } from '../zstd/frame.ts';

import { ZLIB_WRAPPER, ZSTANDARD_WRAPPER } from './compressionWrapper.ts';
import { thumbnailBlock } from './thumbnailBlock.ts';

export interface NativeData {
  readonly bytes: Uint8Array;
  /** Offset after the CR that closes %%EndComments. */
  readonly metaDataLength: number;
}

/** Native data as compressed runs whose bytes joined are the native copy. */
export interface NativeRuns {
  /** The native copy through the CR that closes %%EndComments. */
  readonly metaData: Uint8Array;
  readonly runs: ReadonlyArray<FlateRun>;
}

export interface PrivateDataOptions {
  readonly compression: NativeCompression;
  /** Internal diagnostic frame, written without header normalization. */
  readonly frameOverride?: Uint8Array;
}

export interface PrivateDataInput {
  readonly native: NativeData;
  readonly lastModified: PdfDate;
  readonly options: PrivateDataOptions;
}

export interface PrivateDataLayout {
  readonly blockLengths: ReadonlyArray<number>;
  readonly frame: { readonly headerDescriptor: number; readonly windowDescriptor: number };
}

const ZSTANDARD_WRAPPER_BYTES = new TextEncoder().encode(ZSTANDARD_WRAPPER);
const ZLIB_WRAPPER_BYTES = new TextEncoder().encode(ZLIB_WRAPPER);
const CHUNK_SIZE = 65_536;
const compress = (bytes: Uint8Array, compression: NativeCompression): Uint8Array => {
  if (compression === 'zstandard') {
    return encodeZstandardFrame(bytes);
  }
  if (compression === 'zstandard-raw-blocks') {
    return encodeRawFrame(bytes);
  }
  const frame: unknown = compression.zstandard(bytes);
  if (!isUint8Array(frame)) {
    throw new InvalidArgumentError('compression.zstandard must return a Uint8Array');
  }
  return normalizeZstandardFrame(frame);
};

// Data divided into blocks of CHUNK_SIZE bytes and a last one of at most as many, each block views of the spans given.
const chunked = (spans: ReadonlyArray<Uint8Array>): Array<StreamBytes> => {
  const blocks: Array<StreamBytes> = [];
  let views: Array<Uint8Array> = [];
  let byteLength = 0;
  const close = (): void => {
    const [only] = views;
    if (only !== undefined) {
      blocks.push(views.length === 1 ? only : { byteLength, spans: views });
    }
    views = [];
    byteLength = 0;
  };
  for (const span of spans) {
    for (let offset = 0; offset < span.length;) {
      const view = span.subarray(offset, offset + CHUNK_SIZE - byteLength);
      views.push(view);
      byteLength += view.length;
      offset += view.length;
      if (byteLength === CHUNK_SIZE) {
        close();
      }
    }
  }
  close();
  return blocks;
};

/** The keys that tell one form of the container from another. */
export interface ContainerForm {
  readonly blockKey: 'AIPDFPrivateData' | 'AIPrivateData';
  readonly containerVersion: number;
  readonly creatorVersion: number;
  readonly roundtripStreamType: number;
  readonly roundtripVersion: number;
  /** Whether a container of one block has a NumBlock. */
  readonly countsOneBlock: boolean;
}

const PDF_FORM = {
  blockKey: 'AIPDFPrivateData',
  containerVersion: 9,
  creatorVersion: 30,
  roundtripStreamType: 2,
  roundtripVersion: 30,
  countsOneBlock: false,
} as const satisfies ContainerForm;

const COMPATIBILITY_17_FORM = {
  blockKey: 'AIPrivateData',
  containerVersion: 11,
  creatorVersion: 30,
  roundtripStreamType: 1,
  roundtripVersion: 17,
  countsOneBlock: true,
} as const satisfies ContainerForm;

/** What a container holds, apart from the date the page-piece data carries. */
export interface ContainerContent {
  readonly metaData: Uint8Array;
  readonly form: ContainerForm;
  readonly blocks: ReadonlyArray<StreamBytes>;
}

/** Adds an indirect object to the document that will hold it, as `PdfDocument.object` and `LoadedDocument.object` do. */
export type AddObject = (value: PdfObject) => PdfReference;

/** The objects a container adds: its Private dictionary and each stream it names. */
export interface ContainerObjects {
  readonly private: PdfReference;
  readonly streams: ReadonlyArray<PdfReference>;
}

/** Adds the container's streams, metadata first and then each block in order, and the Private dictionary that names them. */
export const addContainerObjects = (object: AddObject, { metaData, form, blocks }: ContainerContent): ContainerObjects => {
  const streams: Array<PdfReference> = [];
  const stream = (data: StreamBytes): PdfReference => {
    const reference = object({ kind: 'stream', dictionary: new PdfDictionaryEntries(), data });
    streams.push(reference);
    return reference;
  };
  const entries = new PdfDictionaryEntries();
  entries.set(pdfName('AIMetaData').bytes, stream(metaData));
  for (const [index, block] of blocks.entries()) {
    entries.set(pdfName(`${form.blockKey}${String(index + 1)}`).bytes, stream(block));
  }
  entries.set(pdfName('ContainerVersion').bytes, pdfInteger(form.containerVersion));
  entries.set(pdfName('CreatorVersion').bytes, pdfInteger(form.creatorVersion));
  if (blocks.length > 1 || form.countsOneBlock) {
    entries.set(pdfName('NumBlock').bytes, pdfInteger(blocks.length));
  }
  entries.set(pdfName('RoundtripStreamType').bytes, pdfInteger(form.roundtripStreamType));
  entries.set(pdfName('RoundtripVersion').bytes, pdfInteger(form.roundtripVersion));
  return { private: object(pdfDictionary(entries)), streams };
};

const attachContainer = (document: PdfDocument, pages: ReadonlyArray<PdfPage>, content: ContainerContent, lastModified: PdfDate): ReadonlyArray<number> => {
  // ISO 32000-1:2008, 14.5: the page and application entry share one LastModified value for equality comparison.
  const privateReference = addContainerObjects(value => document.object(value), content).private;
  // Illustrator 31.0.1 opened a file of three artboards as editable only when every page referred to one application data dictionary, as its own saves do; with an equal dictionary written on each page it offered to import the pages instead.
  const application =
    pages.length > 1
      ? document.object(
          pdfDictionary(
            new PdfDictionaryEntries([
              [pdfName('LastModified').bytes, pdfString(new TextEncoder().encode(pdfDateString(lastModified)))],
              [pdfName('Private').bytes, privateReference],
            ]),
          ),
        )
      : { private: privateReference };
  for (const page of pages) {
    page.pieceInfo({ lastModified, data: { Illustrator: application } });
  }
  return content.blocks.map(block => block.byteLength);
};

/** Adds Illustrator page-piece data, which every page names, including one unfiltered metadata stream and 65536-byte private chunks. */
export const attachPrivateData = (document: PdfDocument, pages: ReadonlyArray<PdfPage>, input: PrivateDataInput): PrivateDataLayout => {
  const { native, lastModified, options } = input;
  if (!Number.isInteger(native.metaDataLength) || native.metaDataLength < 0 || native.metaDataLength > native.bytes.length) {
    throw new InvalidArgumentError('metadata length must be within native data');
  }
  const frame = options.frameOverride ?? compress(native.bytes, options.compression);
  const wrapped = allocateBytes(ZSTANDARD_WRAPPER_BYTES.length + frame.length, 'the wrapped Zstandard frame');
  wrapped.set(ZSTANDARD_WRAPPER_BYTES);
  wrapped.set(frame, ZSTANDARD_WRAPPER_BYTES.length);
  const metaData = native.bytes.slice(0, native.metaDataLength);
  const blockLengths = attachContainer(document, pages, { metaData, form: PDF_FORM, blocks: chunked([wrapped]) }, lastModified);
  return { blockLengths, frame: { headerDescriptor: frame[4] ?? 0, windowDescriptor: frame[5] ?? 0 } };
};

/** The container of a file saved by Illustrator at compatibility 17: a block of header text with a thumbnail, then zlib data behind `%AI12_CompressedData` in 65536-byte chunks, all unfiltered. The chunks are views of the runs. */
export const compatibility17Content = ({ metaData, runs }: NativeRuns): ContainerContent => {
  const zlib = joinFlateRuns(runs);
  const data = chunked([ZLIB_WRAPPER_BYTES, ...('spans' in zlib ? zlib.spans : [zlib])]);
  return { metaData, form: COMPATIBILITY_17_FORM, blocks: [thumbnailBlock(metaData), ...data] };
};

/** Adds the page-piece data of a file saved by Illustrator at compatibility 17, as `compatibility17Content` makes it, which every page names. */
export const attachCompatibility17Data = (
  document: PdfDocument,
  pages: ReadonlyArray<PdfPage>,
  { native, lastModified }: { readonly native: NativeRuns; readonly lastModified: PdfDate },
): void => {
  attachContainer(document, pages, compatibility17Content(native), lastModified);
};
