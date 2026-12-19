import type { NativeCompression } from '../zstd/frame.ts';
import type { PdfDate, PdfDocument, PdfPage, PdfReference } from '@pdfwright/core';

import { InvalidArgumentError, PdfDictionaryEntries, deflateZlib, pdfDictionary, pdfInteger, pdfName } from '@pdfwright/core';

import { allocateBytes } from '../allocateBytes.ts';
import { isUint8Array } from '../isUint8Array.ts';
import { encodeRawFrame, encodeZstandardFrame, normalizeZstandardFrame } from '../zstd/frame.ts';

import { thumbnailBlock } from './thumbnailBlock.ts';

export interface NativeData {
  readonly bytes: Uint8Array;
  /** Offset after the CR that closes %%EndComments. */
  readonly metaDataLength: number;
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

const ZSTANDARD_WRAPPER = new TextEncoder().encode('%AI24_ZStandard_Data');
const ZLIB_WRAPPER = new TextEncoder().encode('%AI12_CompressedData');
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

// Data behind a 20-byte wrapper that names its compression.
const wrap = (wrapper: Uint8Array, data: Uint8Array, what: string): Uint8Array<ArrayBuffer> => {
  const wrapped = allocateBytes(wrapper.length + data.length, what);
  wrapped.set(wrapper);
  wrapped.set(data, wrapper.length);
  return wrapped;
};

const chunked = (data: Uint8Array): Array<Uint8Array> =>
  Array.from({ length: Math.ceil(data.length / CHUNK_SIZE) }, (_, index) => data.slice(index * CHUNK_SIZE, (index + 1) * CHUNK_SIZE));

/** The keys that tell one form of the container from another. */
interface ContainerForm {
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

interface Container {
  readonly native: NativeData;
  readonly lastModified: PdfDate;
  readonly form: ContainerForm;
  readonly blocks: ReadonlyArray<Uint8Array>;
}

const attachContainer = (document: PdfDocument, page: PdfPage, { native, lastModified, form, blocks }: Container): ReadonlyArray<number> => {
  const stream = (data: Uint8Array): PdfReference => document.object({ kind: 'stream', dictionary: new PdfDictionaryEntries(), data });
  const entries = new PdfDictionaryEntries();
  entries.set(pdfName('AIMetaData').bytes, stream(native.bytes.slice(0, native.metaDataLength)));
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

  // ISO 32000-1:2008, 14.5: the page and application entry share one LastModified value for equality comparison.
  const privateReference = document.object(pdfDictionary(entries));
  page.pieceInfo({ lastModified, data: { Illustrator: { private: privateReference } } });
  return blocks.map(block => block.length);
};

const checkMetaData = ({ bytes, metaDataLength }: NativeData): void => {
  if (!Number.isInteger(metaDataLength) || metaDataLength < 0 || metaDataLength > bytes.length) {
    throw new InvalidArgumentError('metadata length must be within native data');
  }
};

/** Adds Illustrator page-piece data, including one unfiltered metadata stream and 65536-byte private chunks. */
export const attachPrivateData = (document: PdfDocument, page: PdfPage, input: PrivateDataInput): PrivateDataLayout => {
  const { native, lastModified, options } = input;
  checkMetaData(native);
  const frame = options.frameOverride ?? compress(native.bytes, options.compression);
  const blocks = chunked(wrap(ZSTANDARD_WRAPPER, frame, 'the wrapped Zstandard frame'));
  const blockLengths = attachContainer(document, page, { native, lastModified, form: PDF_FORM, blocks });
  return { blockLengths, frame: { headerDescriptor: frame[4] ?? 0, windowDescriptor: frame[5] ?? 0 } };
};

/** Adds the page-piece data of a file saved by Illustrator at compatibility 17: a block of header text with a thumbnail, then zlib data behind `%AI12_CompressedData` in 65536-byte chunks, all unfiltered. */
export const attachCompatibility17Data = (document: PdfDocument, page: PdfPage, { native, lastModified }: Omit<PrivateDataInput, 'options'>): void => {
  checkMetaData(native);
  const data = chunked(wrap(ZLIB_WRAPPER, deflateZlib(native.bytes), 'the wrapped zlib data'));
  attachContainer(document, page, { native, lastModified, form: COMPATIBILITY_17_FORM, blocks: [thumbnailBlock(native), ...data] });
};
