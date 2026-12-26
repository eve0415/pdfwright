import type { OutputLimit } from './nativeWork.ts';
import type { Length, LoadOptions, LoadedDocument, PdfDictionaryEntries, PdfObject, StreamBytes } from '@pdfwright/core';

import {
  InvalidArgumentError,
  ParseError,
  ResourceLimitError,
  UnsupportedFeatureError,
  ValidationError,
  contiguousStreamBytes,
  createBudget,
  loadDocument,
  pdfName,
} from '@pdfwright/core';
import { inflateZlib, allocateBytes, isUint8Array } from '@pdfwright/core/codec';
import { listColorants } from '@pdfwright/core/inspect';

import { IllustratorParseError } from '../error/illustratorParseError.ts';
import { IllustratorResourceLimitError } from '../error/illustratorResourceLimitError.ts';
import { IllustratorUnsupportedFeatureError } from '../error/illustratorUnsupportedFeatureError.ts';
import { pageTrimSize } from '../model/artboardPages.ts';
import { spotNameKey } from '../model/spotName.ts';
import { contentSizeFieldSize, readFrameContentSize, walkFrameBlocks } from '../zstd/frameLayout.ts';

import { IllustratorContainerError } from './illustratorContainerError.ts';
import { NativeWork } from './nativeWork.ts';

/** Decodes one complete Zstandard frame (RFC 8878, 3.1.1) and returns its decompressed content. `maxOutputBytes` is the longest result the read accepts: `maxNativeBytes`, or what `maxHeldBytes` or `maxProcessedBytes` leaves room for where that is less. A longer result is refused, so a decoder that can stop at it, or throw, need not allocate more. The read keeps the returned array, as `native` and as the raster planes that are views of it, so the decoder must not write to it again. */
export type ZstandardDecompressor = (frame: Uint8Array, maxOutputBytes: number) => Uint8Array;

/** The compression the native payload's wrapper names; Zstandard reports the frame header's descriptor bytes. */
export type NativePayloadCompression =
  | {
      readonly kind: 'zstandard';
      /** RFC 8878, 3.1.1.1.1: the Frame_Header_Descriptor byte. */
      readonly frameHeaderDescriptor: number;
      /** RFC 8878, 3.1.1.1.2: the Window_Descriptor byte, absent when the Single_Segment_flag is set. */
      readonly windowDescriptor: number | undefined;
    }
  | { readonly kind: 'zlib' };

/** The integers of the Illustrator `/Private` dictionary that describe the file, each undefined where the entry is absent. */
export interface ContainerVersions {
  readonly containerVersion: number | undefined;
  readonly creatorVersion: number | undefined;
  readonly roundtripStreamType: number | undefined;
  readonly roundtripVersion: number | undefined;
}

export interface ContainerFacts {
  readonly privateKeys: ReadonlyArray<string>;
  /** Reads the version entries, which the native data does not need: they are read, and one that is not an integer refused, only when this is called. */
  readonly versions: () => ContainerVersions;
  readonly numBlock: number | undefined;
  readonly blockLengths: ReadonlyArray<number>;
  /** Block 1 when it holds only a text header and the compression wrapper starts block 2; `undefined` when the wrapper starts block 1. */
  readonly privateDataHeader: Uint8Array<ArrayBuffer> | undefined;
  readonly compression: NativePayloadCompression;
  readonly frameHeaderDescriptor: number | undefined;
  readonly windowDescriptor: number | undefined;
  readonly pageDate: Uint8Array;
  readonly applicationDate: Uint8Array;
  /** Decodes the `AIMetaData` stream, a copy of the native header that the native data does not need, only when this is called; undefined without the entry. If unfiltered, the bytes may be a view of the PDF. */
  readonly metaData: () => Uint8Array | undefined;
  readonly native: Uint8Array;
  /** The count of what decompressing the native data did, which parsing it adds to. */
  readonly work: NativeWork;
  readonly pageCount: number;
  /** The exact width and height of the page's TrimBox, reduced to its MediaBox and scaled by its UserUnit; the page is read only when this is called, and only for those boxes and the CropBox the TrimBox defaults to. */
  readonly pageTrimSize: (index: number) => readonly [width: Length, height: Length];
  /** The distinct spot colorant names, as bytes, that the given zero-based pages paint or declare, or none when one of them could not be read completely; the page content is read only when this is called. */
  readonly pageSpotColorants: (pages: ReadonlyArray<number>) => ReadonlyArray<Uint8Array>;
}

/** The limits of core's `LoadOptions` that the read forwards to its load, and through it to every operation on the loaded document. */
export type ContainerLoadOptions = Pick<LoadOptions, 'maxHeldBytes' | 'maxProcessedBytes' | 'shouldStop'>;

const decoder = new TextDecoder();
const key = (name: string): Uint8Array => pdfName(name).bytes;

const ZSTANDARD_WRAPPER = '%AI24_ZStandard_Data';
const ZLIB_WRAPPER = '%AI12_CompressedData';
const WRAPPER_LENGTH = 20;
// The largest native payload decompressed by default, 256 MiB, the default output limit of inflateZlib.
const DEFAULT_MAX_NATIVE_BYTES = 256 * 1024 * 1024;
// What the private-data blocks may total beyond maxNativeBytes: the 20-byte wrapper, the framing of incompressible native data (zlib stored blocks add 5 bytes per 65,535, about 20 KiB at the default limit, and raw Zstandard blocks 3 bytes per 128 KiB) and the text header of block 1.
const BLOCK_ALLOWANCE_BYTES = 1024 * 1024;
// No specification defines the private-data blocks. Two key spellings are observed: AIPDFPrivateData<n>, which files with ContainerVersion 9 carry and this package writes by default, and AIPrivateData<n>, which files saved by Illustrator 28 to 31 with ContainerVersion 11 and 12 carry and this package writes in the form of compatibility 17.
const BLOCK_KEY = /^(AIPDFPrivateData|AIPrivateData)(\d+)$/u;
// ISO 32000-1:2008, 7.3.5: a name is its sequence of bytes, so a block key is matched on every byte written, and a leading UTF-8 byte order mark is kept rather than dropped.
const blockKeyDecoder = new TextDecoder('utf-8', { fatal: false, ignoreBOM: true });
// ISO 32000-1:2008, Annex C, Table C.1: a name has at most 127 bytes.
const MAX_BLOCK_KEY_BYTES = 127;

const resolve = (loaded: LoadedDocument, value: PdfObject | undefined, what: string): PdfObject => {
  if (value === undefined) {
    throw new ParseError(`Illustrator ${what} is missing`, 0);
  }
  return value.kind === 'reference' ? loaded.get(value) : value;
};

const dictionary = (loaded: LoadedDocument, value: PdfObject | undefined, what: string): PdfDictionaryEntries => {
  const object = resolve(loaded, value, what);
  if (object.kind !== 'dictionary') {
    throw new ParseError(`Illustrator ${what} is not a dictionary`, 0);
  }
  return object.entries;
};

const stringBytes = (loaded: LoadedDocument, value: PdfObject | undefined, what: string): Uint8Array => {
  const object = resolve(loaded, value, what);
  if (object.kind !== 'string') {
    throw new ParseError(`Illustrator ${what} is not a string`, 0);
  }
  return object.bytes;
};

// The private-data entries other than the blocks are never required to read the native data, so none but NumBlock, which must count the blocks when it is present, is read with it.
const optionalInteger = (loaded: LoadedDocument, entries: PdfDictionaryEntries, name: string): number | undefined => {
  const value = entries.get(key(name));
  if (value === undefined) {
    return undefined;
  }
  const object = resolve(loaded, value, name);
  if (object.kind !== 'integer') {
    throw new ParseError(`Illustrator ${name} is not an integer`, 0);
  }
  return object.value;
};

const blockLimitError = (): ResourceLimitError =>
  new IllustratorResourceLimitError('max-native-bytes', `Illustrator private-data blocks exceed maxNativeBytes plus ${String(BLOCK_ALLOWANCE_BYTES)} bytes`);

interface PrivateStream {
  readonly data: StreamBytes;
  readonly charged: number;
}

/** Reads the bytes of a private-data stream and how much of the allowance it used. */
export const readPrivateStream = (loaded: LoadedDocument, value: PdfObject | undefined, what: string, limit: number): PrivateStream => {
  // ISO 32000-1:2008, 7.3.8.1: a stream is an indirect object.
  if (value?.kind !== 'reference') {
    throw new IllustratorContainerError(`Illustrator ${what} is not a stream`, 'stream-type');
  }
  try {
    const encoded = loaded.encodedStream(value);
    // Unfiltered data and input passed through by a leading Identity Crypt must fit before any copying or decoding.
    if (encoded.data.byteLength > limit && (encoded.filters.length === 0 || encoded.filters[0]?.name === 'Crypt')) {
      throw blockLimitError();
    }
    if (encoded.filters.length > 0) {
      // The sum bounds every stage that produces bytes. Resolution of indirect objects still uses the document's own limit.
      const { data, filterOutputBytes } = loaded.decodeStream(value, { maxDecodedBytes: Number.MAX_SAFE_INTEGER, maxFilterOutputBytes: limit });
      // Identity Crypt passes its input through without producing any bytes, but the bytes joined as a block still count.
      return { data, charged: Math.max(data.length, filterOutputBytes) };
    }
    return { data: encoded.data, charged: encoded.data.byteLength };
  } catch (error: unknown) {
    if (error instanceof ResourceLimitError && error.reason === 'max-filter-output-bytes') {
      throw blockLimitError();
    }
    if (error instanceof InvalidArgumentError && error.reason === 'not-a-stream') {
      throw new IllustratorContainerError(`Illustrator ${what} is not a stream`, 'stream-type');
    }
    if (error instanceof UnsupportedFeatureError) {
      throw new UnsupportedFeatureError(`Illustrator ${what}: ${error.message}`, error.reason === 'crypt-filter' ? 'stream-filter' : error.reason);
    }
    throw error;
  }
};

// The object a value is written in: its own when it is a reference, or else the object that holds it.
const objectNumberOf = (value: PdfObject | undefined, holder: number): number => (value?.kind === 'reference' ? value.objectNumber : holder);

const join = (chunks: ReadonlyArray<StreamBytes>): Uint8Array<ArrayBuffer> => {
  const size = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
  const output = allocateBytes(size, 'the joined Illustrator private-data blocks');
  let offset = 0;
  for (const chunk of chunks) {
    for (const span of isUint8Array(chunk) ? [chunk] : chunk.spans) {
      output.set(span, offset);
      offset += span.length;
    }
  }
  return output;
};

/** What decompressing the native payload needs beside its bytes. */
interface PayloadReader {
  readonly zstandard: ZstandardDecompressor | undefined;
  readonly maxNativeBytes: number;
  readonly work: NativeWork;
}

interface Decoded {
  readonly native: Uint8Array;
  readonly compression: NativePayloadCompression;
}

interface FrameHeader {
  /** Where the content size field starts and how many bytes it has, 0 for a frame that declares none. */
  readonly sizeStart: number;
  readonly sizeBytes: number;
  readonly checksumBytes: 0 | 4;
}

// RFC 8878, 3.1.1.1.1: bit 5 of the Frame_Header_Descriptor is the Single_Segment_flag, and a single-segment frame has no Window_Descriptor.
const isSingleSegment = (descriptor: number): boolean => (descriptor & 32) !== 0;

const frameHeaderAt = (payload: Uint8Array, start: number): FrameHeader | undefined => {
  const descriptor = payload[start + 4];
  // RFC 8878, 3.1.1 and 3.1.2: only the ordinary frame magic is followed by this header layout.
  if (descriptor === undefined || payload[start] !== 0x28 || payload[start + 1] !== 0xb5 || payload[start + 2] !== 0x2f || payload[start + 3] !== 0xfd) {
    return undefined;
  }
  // RFC 8878, 3.1.1.1.3: the dictionary ID occupies 0, 1, 2 or 4 bytes before the content size.
  const dictionaryFlag = descriptor & 3;
  const dictionaryBytes = dictionaryFlag === 0 ? 0 : 2 ** (dictionaryFlag - 1);
  return {
    sizeStart: start + (isSingleSegment(descriptor) ? 5 : 6) + dictionaryBytes,
    sizeBytes: contentSizeFieldSize(descriptor),
    checksumBytes: (descriptor & 4) === 0 ? 0 : 4,
  };
};

const singleFrameContentSize = (frame: Uint8Array, frameOffset: number): bigint | undefined => {
  const header = frameHeaderAt(frame, 0);
  if (header === undefined || header.sizeBytes === 0) {
    return undefined;
  }
  const contentSize = readFrameContentSize(frame, header.sizeStart, header.sizeBytes);
  if (contentSize === undefined) {
    throw new ParseError('Zstandard frame header is truncated', frameOffset + frame.length);
  }
  // RFC 8878, 3.1.1: the last block and optional four-byte checksum must end the payload for this size to describe the whole output.
  const blockEnd = walkFrameBlocks(frame, header.sizeStart + header.sizeBytes);
  return typeof blockEnd === 'number' && blockEnd + header.checksumBytes === frame.length ? contentSize : undefined;
};

// The content sizes the payload's frames declare together, up to the first frame whose end cannot be found: what a decoder may allocate before it decodes a block. A frame that declares none counts as 0.
const declaredContentSize = (payload: Uint8Array): bigint => {
  let total = 0n;
  let start = 0;
  while (start < payload.length) {
    // RFC 8878, 3.1.2: a skippable frame's magic, 0x184D2A50 to 0x184D2A5F, is followed by the size of what it holds, and decodes to nothing.
    if (((payload[start] ?? 0) & 0xf0) === 0x50 && payload[start + 1] === 0x2a && payload[start + 2] === 0x4d && payload[start + 3] === 0x18) {
      const [a = 0, b = 0, c = 0, d = 0] = payload.subarray(start + 4, start + 8);
      start += 8 + a + b * 256 + c * 65_536 + d * 16_777_216;
      continue;
    }
    const header = frameHeaderAt(payload, start);
    if (header === undefined) {
      break;
    }
    total += readFrameContentSize(payload, header.sizeStart, header.sizeBytes) ?? 0n;
    const end = walkFrameBlocks(payload, header.sizeStart + header.sizeBytes);
    if (typeof end !== 'number') {
      break;
    }
    start = end + header.checksumBytes;
  }
  return total;
};

const nativeLimitError = (maxNativeBytes: number): ResourceLimitError =>
  new IllustratorResourceLimitError('max-native-bytes', `Illustrator native data exceeds maxNativeBytes (${String(maxNativeBytes)} bytes)`);

// The longest native data the read accepts: maxNativeBytes, or less where the read's other limits leave less room.
const outputLimit = ({ maxNativeBytes, work }: PayloadReader): OutputLimit => {
  const room = work.room();
  return room.bytes < maxNativeBytes ? room : { bytes: maxNativeBytes, option: 'maxNativeBytes', refusal: () => nativeLimitError(maxNativeBytes) };
};

const decompressZstandard = (frame: Uint8Array, wrapperOffset: number, reader: PayloadReader): Decoded => {
  const { zstandard, maxNativeBytes, work } = reader;
  if (zstandard === undefined) {
    throw new IllustratorUnsupportedFeatureError(
      'Illustrator native data is compressed with Zstandard, which options.zstandard must decode',
      'zstandard-decoder',
    );
  }
  const frameOffset = wrapperOffset + WRAPPER_LENGTH;
  // RFC 8878, 3.1.1: a four-byte magic number precedes the Frame_Header_Descriptor, which the Window_Descriptor follows.
  const frameHeaderDescriptor = frame.at(4);
  const windowDescriptor = frame.at(5);
  if (frameHeaderDescriptor === undefined) {
    throw new ParseError('Zstandard frame header is truncated', frameOffset + frame.length);
  }
  const singleSegment = isSingleSegment(frameHeaderDescriptor);
  // RFC 8878, 3.1.1.1.2: without the Single_Segment_flag, a Window_Descriptor byte follows the Frame_Header_Descriptor.
  if (!singleSegment && windowDescriptor === undefined) {
    throw new ParseError('Zstandard frame header is truncated', frameOffset + frame.length);
  }
  const contentSize = singleFrameContentSize(frame, frameOffset);
  const declared = declaredContentSize(frame);
  if (declared > BigInt(maxNativeBytes)) {
    throw nativeLimitError(maxNativeBytes);
  }
  const limit = outputLimit(reader);
  // What the frames declare is counted before the decoder allocates it, and the rest once it is known.
  const expected = Number(declared);
  work.hold(expected);
  work.charge(expected);
  let native: unknown;
  try {
    native = zstandard(frame, limit.bytes);
  } catch (error: unknown) {
    throw new IllustratorParseError(
      `could not decode Illustrator native Zstandard data into at most ${String(limit.bytes)} bytes, as ${limit.option} allows`,
      frameOffset,
      'native-zstandard',
      { cause: error },
    );
  }
  if (!isUint8Array(native)) {
    throw new InvalidArgumentError('zstandard must return a Uint8Array');
  }
  // A frame need not declare its size, and a decoder need not heed the limit it is given.
  if (native.length > limit.bytes) {
    throw limit.refusal();
  }
  if (contentSize !== undefined && BigInt(native.length) !== contentSize) {
    throw new IllustratorParseError('Zstandard decoder output length differs from the frame content size', frameOffset, 'native-zstandard');
  }
  work.release(expected);
  work.hold(native.length);
  work.charge(Math.max(0, native.length - expected));
  return { native, compression: { kind: 'zstandard', frameHeaderDescriptor, windowDescriptor: singleSegment ? undefined : windowDescriptor } };
};

const isWrapperAt = (joined: Uint8Array, offset: number): boolean => {
  const wrapper = decoder.decode(joined.subarray(offset, offset + WRAPPER_LENGTH));
  return wrapper === ZSTANDARD_WRAPPER || wrapper === ZLIB_WRAPPER;
};

const PERCENT_SIGN = 0x25;

// The wrapper starts the joined blocks, or, as observed in files saved by Illustrator 28 to 31 with ContainerVersion 11, block 1 holds only a text header of comment lines (bounding-box comments and an %AI7_Thumbnail) and the wrapper starts block 2. Only those two block boundaries are compared, so the data is never searched and a wrapper named inside the header is not mistaken for one. Block 1 must start with the % of a comment line, and block 2 must not be empty, so that the wrapper starts block 2 itself rather than a later block.
const wrapperOffset = (joined: Uint8Array, blockLengths: ReadonlyArray<number>): number => {
  if (isWrapperAt(joined, 0)) {
    return 0;
  }
  const headerLength = blockLengths[0] ?? 0;
  if (joined[0] === PERCENT_SIGN && (blockLengths[1] ?? 0) > 0 && isWrapperAt(joined, headerLength)) {
    return headerLength;
  }
  throw new UnsupportedFeatureError('Illustrator native data has an unsupported compression wrapper');
};

// The inflater's buffers are held as it reserves them, which leaves the returned data held.
const inflateNative = (data: Uint8Array, { maxNativeBytes, work }: PayloadReader): Uint8Array => {
  let charged = 0;
  const { data: native } = inflateZlib(data, {
    maxOutputBytes: maxNativeBytes,
    onOutput: inflatedBytes => {
      work.charge(inflatedBytes - charged);
      charged = inflatedBytes;
    },
    memory: {
      reserve: bytes => {
        work.hold(bytes);
      },
      release: bytes => {
        work.release(bytes);
      },
    },
  });
  work.charge(native.length - charged);
  return native;
};

const decodeWrapped = (joined: Uint8Array, offset: number, reader: PayloadReader): Decoded => {
  const data = joined.subarray(offset + WRAPPER_LENGTH);
  if (decoder.decode(joined.subarray(offset, offset + WRAPPER_LENGTH)) === ZSTANDARD_WRAPPER) {
    return decompressZstandard(data, offset, reader);
  }
  try {
    return { native: inflateNative(data, reader), compression: { kind: 'zlib' } };
  } catch (error: unknown) {
    // inflateZlib reports offsets in the zlib data, which starts after the wrapper.
    if (error instanceof ParseError) {
      throw new ParseError(error.message, offset + WRAPPER_LENGTH + error.offset, error.reason);
    }
    // The inflater's own cap is maxNativeBytes here, so its refusal reports the reader's limit.
    if (error instanceof ResourceLimitError && error.reason === 'max-output-bytes') {
      throw nativeLimitError(reader.maxNativeBytes);
    }
    throw error;
  }
};

// The native data is read outside every call on the loaded document, under limits of the document's own that are counted apart from each call's. An entry of a budget on the document asks its shouldStop as a call on it does.
const nativeWork = (loaded: LoadedDocument, { shouldStop }: ContainerLoadOptions): NativeWork => {
  const { maxProcessedBytes, maxHeldBytes } = loaded.limits;
  if (shouldStop === undefined) {
    return new NativeWork({ maxProcessedBytes, maxHeldBytes, stop: undefined });
  }
  const budget = createBudget([loaded]);
  const stop = (): void => {
    budget.run(() => undefined);
  };
  return new NativeWork({ maxProcessedBytes, maxHeldBytes, stop });
};

/** Resolves the first page's Illustrator page-piece data, joins its private-data blocks and decompresses the native payload they wrap, limiting the blocks' stored or filter-produced bytes to `maxNativeBytes` plus 1 MiB and the payload to `maxNativeBytes`; `load` is given to `loadDocument`, so its limits bound the load and every later read of the document. */
export const readIllustratorContainer = (
  pdf: Uint8Array | ReadonlyArray<Uint8Array>,
  zstandard: ZstandardDecompressor | undefined,
  maxNativeBytes: number = DEFAULT_MAX_NATIVE_BYTES,
  load: ContainerLoadOptions = {},
): ContainerFacts => {
  if (!Number.isSafeInteger(maxNativeBytes) || maxNativeBytes < 0) {
    throw new InvalidArgumentError('maxNativeBytes must be a non-negative safe integer');
  }
  const loaded = loadDocument(pdf, load);
  if (loaded.pageCount === 0) {
    throw new ValidationError('the PDF has no page');
  }
  const page = loaded.page(0);
  // ISO 32000-1:2008, 14.5: page-piece data lives in the page's PieceInfo dictionary, keyed by the conforming product's name.
  const pieceInfo = page.pieceInfo();
  if (pieceInfo === undefined) {
    throw new ValidationError('the first page has no page-piece data');
  }
  const pieces = dictionary(loaded, pieceInfo, 'PieceInfo');
  const illustratorEntry = pieces.get(key('Illustrator'));
  if (illustratorEntry === undefined) {
    throw new ValidationError('the first page has no Illustrator page-piece data');
  }
  const illustrator = dictionary(loaded, illustratorEntry, 'page-piece dictionary');
  const privateEntry = illustrator.get(key('Private'));
  // The page's PieceInfo value comes with one reference resolved, so the object that reference named is read from the page's own entry, and a value that is still a reference names the object itself.
  const pageObject = loaded.get(page.reference);
  const writtenPieceInfo = pageObject.kind === 'dictionary' ? pageObject.entries.get(key('PieceInfo')) : undefined;
  const piecesObject = objectNumberOf(pieceInfo, objectNumberOf(writtenPieceInfo, page.reference.objectNumber));
  const privateObject = objectNumberOf(privateEntry, objectNumberOf(illustratorEntry, piecesObject));
  const pageDate = stringBytes(loaded, page.lastModified(), 'page LastModified');
  const applicationDate = stringBytes(loaded, illustrator.get(key('LastModified')), 'application LastModified');
  const privateData = dictionary(loaded, privateEntry, 'Private dictionary');
  const privateKeys: Array<string> = [];
  const indexed: Array<{ name: string; spelling: string | undefined; index: number; value: PdfObject }> = [];
  for (const [bytes, value] of privateData.entries()) {
    const name = blockKeyDecoder.decode(bytes);
    privateKeys.push(name);
    const match = BLOCK_KEY.exec(name);
    if (match !== null) {
      indexed.push({ name, spelling: match[1], index: Number(match[2]), value });
    }
  }
  indexed.sort((left, right) => left.index - right.index);
  if (indexed.length === 0) {
    throw new ValidationError('the Illustrator page-piece data has no native private-data blocks');
  }
  const spelling = indexed[0]?.spelling;
  // The two spellings do not share one numbering, so blocks under both leave the order of the payload unknown, whatever NumBlock says.
  if (indexed.some(block => block.spelling !== spelling)) {
    throw new IllustratorContainerError('Illustrator private-data blocks mix the AIPDFPrivateData and AIPrivateData key spellings', 'block-spelling');
  }
  const numBlock = optionalInteger(loaded, privateData, 'NumBlock');
  // The dictionary as read keeps only the last value of a repeated key, so a block key repeated in the object that holds Private leaves the blocks NumBlock counts unknown.
  const { warnings } = loaded;
  const repeats = warnings.filter(warning => warning.code === 'duplicate-key' && warning.objectNumber === privateObject);
  const repeatedBlock = repeats.some(warning => warning.key !== undefined && BLOCK_KEY.test(blockKeyDecoder.decode(warning.key)));
  // A NumBlock entry counts the blocks, which are numbered from 1, so a gap, an extra block, two keys for one number, such as 1 and 01, or a repeated block key is refused before a block is read or decoded.
  if (numBlock !== undefined && (repeatedBlock || indexed.length !== numBlock || indexed.some((block, position) => block.index !== position + 1))) {
    throw new IllustratorContainerError(
      `Illustrator ${spelling ?? 'private-data'} blocks are not numbered 1 to NumBlock ${String(numBlock)}`,
      'block-numbering',
    );
  }
  // Every byte of a matching name is ASCII, so the decoded name's length counts its bytes.
  if (indexed.some(({ name }) => name.length > MAX_BLOCK_KEY_BYTES)) {
    throw new IllustratorContainerError(
      `an Illustrator ${spelling ?? 'private-data'} block key exceeds ${String(MAX_BLOCK_KEY_BYTES)} bytes`,
      'block-numbering',
    );
  }
  // Each block is its own stream object, so two keys that name one object would join that stream twice and multiply the work a small file asks for.
  const references = indexed.flatMap(({ value }) => (value.kind === 'reference' ? [value.objectNumber] : []));
  if (new Set(references).size !== references.length) {
    throw new IllustratorContainerError('Illustrator private-data blocks name one stream object under two keys', 'block-reference');
  }
  // The blocks are read in order against what remains of one total, so the first block to cross it stops the work and no later block is read.
  const blockLimit = Math.min(maxNativeBytes + BLOCK_ALLOWANCE_BYTES, Number.MAX_SAFE_INTEGER);
  let remaining = blockLimit;
  const blocks: Array<StreamBytes> = [];
  for (const { name, value } of indexed) {
    const { data, charged } = readPrivateStream(loaded, value, name, remaining);
    blocks.push(data);
    remaining -= charged;
  }
  // A warning list cut short may have left out the warning for a repeated block key, so blocks that NumBlock counts are not joined then either; the key checks and the reads of the blocks, which need no warnings, have kept their own refusals by now.
  if (numBlock !== undefined && warnings.some(warning => warning.code === 'warnings-truncated')) {
    throw new IllustratorContainerError(
      `the PDF reports more than ${String(warnings.length - 1)} load warnings, so a repeated Illustrator ${spelling ?? 'private-data'} block key cannot be ruled out`,
      'warnings-truncated',
    );
  }
  const blockLengths = blocks.map(block => block.byteLength);
  const work = nativeWork(loaded, load);
  work.hold(blockLengths.reduce((sum, length) => sum + length, 0));
  const joined = join(blocks);
  const offset = wrapperOffset(joined, blockLengths);
  // The returned header owns its bytes even when the unfiltered block is a view of the PDF.
  work.hold(offset);
  const privateDataHeader = offset === 0 ? undefined : joined.slice(0, offset);
  const { native, compression } = decodeWrapped(joined, offset, { zstandard, maxNativeBytes, work });
  work.release(joined.length);
  return {
    privateKeys,
    versions: () => ({
      containerVersion: optionalInteger(loaded, privateData, 'ContainerVersion'),
      creatorVersion: optionalInteger(loaded, privateData, 'CreatorVersion'),
      roundtripStreamType: optionalInteger(loaded, privateData, 'RoundtripStreamType'),
      roundtripVersion: optionalInteger(loaded, privateData, 'RoundtripVersion'),
    }),
    numBlock,
    blockLengths,
    privateDataHeader,
    compression,
    frameHeaderDescriptor: compression.kind === 'zstandard' ? compression.frameHeaderDescriptor : undefined,
    windowDescriptor: compression.kind === 'zstandard' ? compression.windowDescriptor : undefined,
    pageDate,
    applicationDate,
    metaData: () => {
      const value = privateData.get(key('AIMetaData'));
      return value === undefined ? undefined : contiguousStreamBytes(readPrivateStream(loaded, value, 'AIMetaData', blockLimit).data);
    },
    native,
    work,
    pageCount: loaded.pageCount,
    pageTrimSize: index => pageTrimSize(loaded.page(index)),
    pageSpotColorants: indexes => {
      const names = new Map<string, Uint8Array>();
      const pages = listColorants(loaded, { pages: indexes });
      // A colorant missing from a page read in part could be the one that spells a name, so no colorant is offered then.
      if (pages.some(page => !page.complete)) {
        return [];
      }
      for (const page of pages) {
        for (const colorant of page.colorants) {
          if (colorant.kind === 'spot') {
            names.set(spotNameKey(colorant.name), colorant.name);
          }
        }
      }
      return [...names.values()];
    },
  };
};
