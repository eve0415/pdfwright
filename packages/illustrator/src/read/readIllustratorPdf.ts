import type { IllustratorDocument } from '../model/illustratorDocument.ts';
import type { NativeOrigin } from '../native/nativeOrigin.ts';
import type { ContainerFacts, ContainerLoadOptions, NativePayloadCompression, ZstandardDecompressor } from './readContainer.ts';
import type { NativeReadResult } from './readNative.ts';
import type { SkippedNativeContent, UnsupportedNativeContent } from './skippedNativeContent.ts';
import type { PdfDate } from '@pdfwright/core';

import { InvalidArgumentError, ParseError, parsePdfDate } from '@pdfwright/core';

import { limit } from '../convert/convertOptions.ts';
import { IllustratorValidationError } from '../error/illustratorValidationError.ts';
import { matchesArtboard } from '../model/artboardPages.ts';

import { withPageColorantBytes } from './pageColorantNames.ts';
import { readIllustratorContainer } from './readContainer.ts';
import { readNative } from './readNative.ts';

/** Options for `readIllustratorPdf`. */
export interface ReadIllustratorPdfOptions {
  /** Decodes the `%AI24_ZStandard_Data` payload's Zstandard frame; the package supplies no Zstandard decoder, and refuses such a payload with `IllustratorUnsupportedFeatureError` reason `zstandard-decoder` without one. A `%AI12_CompressedData` payload, such as the form of compatibility 17 holds, is zlib data and is inflated without it. */
  readonly zstandard?: ZstandardDecompressor;
  /** The largest decompressed native payload accepted, in bytes. Defaults to 256 MiB. A zlib payload stops inflating at the limit. A Zstandard payload whose frames declare more than the limit is refused before `zstandard` is called, which is given the limit, or what `maxHeldBytes` or `maxProcessedBytes` leaves room for where that is less, and any other is measured after it returns. The private-data blocks share this limit plus 1 MiB for unfiltered bytes and the output of all filter and predictor stages. Exceeding either limit raises `IllustratorResourceLimitError` with reason `max-native-bytes`. */
  readonly maxNativeBytes?: number;
  /** What the reader does with native content `IllustratorDocument` cannot hold, such as text: `'skip'`, the default, leaves it out of `document` and counts it in `skipped`; `'refuse'` raises `IllustratorUnsupportedFeatureError` at the first such construct, with the reason `native-<kind>` that names its `SkippedNativeKind`. */
  readonly unsupportedContent?: UnsupportedNativeContent;
  /**
   * The most bytes each part of the read may process, not the read as a whole (CWE-400): the load, the reads of each private-data block (two for a filtered block, its encoded data and its decode) and the read of the page colorants, which count as `LoadOptions.maxProcessedBytes` of `@pdfwright/core` does, and the read of the native data, which counts the bytes it decompresses and the lines it parses, are each capped on their own. Defaults to core's 1 GiB or 64 times the PDF's length, whichever is larger; the value is taken as given, so one above the default raises the cap. Past it, `ResourceLimitError` with reason `max-processed-bytes`. On Cloudflare Workers, where a clock does not advance during a call, this is the bound on the read's time that holds in every runtime.
   */
  readonly maxProcessedBytes?: number;
  /** Asked whether to stop, as `LoadOptions.shouldStop` of `@pdfwright/core` is asked, by the load and by every later read of the document, the read of the page colorants included, and by the read of the native data each time it has processed another 65,536 bytes; returning true stops the read with `ResourceLimitError` reason `stopped`. */
  readonly shouldStop?: () => boolean;
  /** The most bytes the load and each later read of the document that counts what it holds, the read of the page colorants among them, may hold at once, as `LoadOptions.maxHeldBytes` of `@pdfwright/core` counts them, and the most the read of the native data may hold in the joined blocks, the decompressed data, the buffers a zlib payload is inflated in and the document it builds, each object counted at a fixed size until it is left out (CWE-770); unbounded by default. Past it, `ResourceLimitError` with reason `max-held-bytes`. */
  readonly maxHeldBytes?: number;
}

/** What `readIllustratorPdf` recovers from the first page's Illustrator page-piece data. */
export interface IllustratorPdfContents {
  /** The layer artwork in model coordinates, measured from the first artboard's lower-left corner wherever the native copy puts it, with every artboard in page order, with artwork defaults materialized and every number at the native copy's precision; optional names remain absent when not needed, a spot carries `nameBytes` only for a page colorant that is not its name in UTF-8, and negative zero is read as zero. Linear ramps start on the dominant axis. Gradients carry their resolved names. Neutral object transparency and missing alpha planes stay absent. The samples and alpha plane of a raster are views of `native`, except the samples of a one-component raster of kind 2, which are inverted into an array of their own: writing to a view writes to `native`, and keeping `document` keeps the whole of `native` in memory. Copy a plane with `slice` to keep it alone. */
  readonly document: IllustratorDocument<Uint8Array>;
  /** The native content left out of `document` because the model cannot hold it, one entry per kind, ordered by first offset; empty when nothing was left out, as for this package's output. */
  readonly skipped: ReadonlyArray<SkippedNativeContent>;
  /** Where the native copy puts the first artboard: `'artboard-bottom-left'` or `'artboard-top-left'` when that corner is at the native origin, `undefined` when neither is. */
  readonly nativeOrigin: NativeOrigin | undefined;
  /** The native header comments through `%%EndComments`, keyed by the text before the first colon, each value the text after it without its leading white space, and `%AI5_FileFormat`, whose line has no colon, keyed by that name. Values are otherwise as written, so bounding boxes stay in native coordinates. */
  readonly header: ReadonlyMap<string, string>;
  /** The decompressed native data, which raster planes of `document` are views of. */
  readonly native: Uint8Array;
  /** The bytes of the page's and the Illustrator page-piece dictionary's `/LastModified` strings. */
  readonly lastModified: { readonly page: Uint8Array; readonly application: Uint8Array };
  /** The keys of the Illustrator `/Private` dictionary in file order. */
  readonly privateDataKeys: ReadonlyArray<string>;
  /** The length of each private-data block (`AIPDFPrivateData<n>` or `AIPrivateData<n>`) in block order, after any stream filter is removed. */
  readonly blockLengths: ReadonlyArray<number>;
  /** Block 1, after any stream filter is removed, when it holds a text header and the compression wrapper starts block 2, as in files saved by Illustrator 28 to 31 with ContainerVersion 11; `undefined` when the wrapper starts block 1. */
  readonly privateDataHeader: Uint8Array<ArrayBuffer> | undefined;
  /** The payload's compression and, for Zstandard, its frame header bytes. */
  readonly compression: NativePayloadCompression;
}

/** The container facts and the native read, for the public entry and the package's own tests. */
export interface IllustratorPdfRead {
  readonly facts: ContainerFacts;
  readonly read: NativeReadResult;
}

const decoder = new TextDecoder();

const pageDate = (bytes: Uint8Array): PdfDate => {
  const parsed = parsePdfDate(decoder.decode(bytes));
  if (parsed === undefined) {
    throw new ParseError('the page LastModified is not a PDF date', 0);
  }
  return parsed.date;
};

// Artboard i is page i, so native data with several artboards needs one page for each, each the size of its artboard; native data with one artboard is read whatever the pages are.
const checkPages = (facts: ContainerFacts, artboards: IllustratorDocument['artboards']): void => {
  if (artboards.length < 2) {
    return;
  }
  if (facts.pageCount !== artboards.length) {
    throw new IllustratorValidationError(`the PDF has ${String(facts.pageCount)} pages for ${String(artboards.length)} artboards`, 'illustrator-page-count');
  }
  for (const [index, artboard] of artboards.entries()) {
    const [width, height] = facts.pageTrimSize(index);
    if (!matchesArtboard(width, artboard.width) || !matchesArtboard(height, artboard.height)) {
      throw new IllustratorValidationError(`page ${String(index + 1)} is not the size of artboard ${String(index + 1)}`, 'illustrator-page-size');
    }
  }
};

/** Reads the container and its native data; every public refusal comes from here. */
export const readIllustratorPdfParts = (
  pdf: Uint8Array | ReadonlyArray<Uint8Array>,
  zstandard: ZstandardDecompressor | undefined,
  maxNativeBytes?: number,
  unsupportedContent?: UnsupportedNativeContent,
  load?: ContainerLoadOptions,
): IllustratorPdfRead => {
  const facts = readIllustratorContainer(pdf, zstandard, maxNativeBytes, load);
  const native = readNative(facts.native, pageDate(facts.pageDate), unsupportedContent, facts.work);
  checkPages(facts, native.document.artboards);
  // Artboard i is page i, so the colorants that can name a swatch are those of the artboards' pages; checkPages has found each of them.
  const artboardPages = native.document.artboards.map((_, index) => index);
  return { facts, read: { ...native, document: withPageColorantBytes(native.document, () => facts.pageSpotColorants(artboardPages)) } };
};

/**
 * Reads the Illustrator-native layer copy of a PDF's first page back into an `IllustratorDocument`, with its native header and container facts. The PDF may be one array or an ordered array of input segments.
 *
 * Conflicting alternate colours for the same spot name bytes, and different native literal bytes that decode to the same spot name, in retained artwork raise IllustratorParseError with reason 'native-spot-identity' in either unsupported-content mode. A spot whose native name is not printable ASCII takes as `nameBytes` the one page colorant that spells it in Shift_JIS or in lossy UTF-8 when the page does not hold it in UTF-8 and every page that holds an artboard can be read completely, which reads the content of those pages with `listColorants` from `@pdfwright/core`. Empty groups and groups containing only a clipping path are retained; groups emptied by skipped content are omitted and counted as 'emptied-group'.
 *
 * Zstandard data without `options.zstandard` raises `IllustratorUnsupportedFeatureError` with reason `zstandard-decoder` before its frame is read, so the refusals of a frame below need a decoder. When the Zstandard decoder throws, the reader raises `IllustratorParseError` with reason `native-zstandard` and the original thrown value as its cause. The same reason identifies a decoder result whose length differs from the declared content size of a payload containing exactly one ordinary frame. A truncated content-size field in an ordinary frame header raises `ParseError` at the end of the payload.
 * A PDF without Illustrator page-piece data, and native data with several artboards whose PDF has another number of pages or a page whose TrimBox is not its artboard's size, raise `ValidationError`; malformed container objects, dates, native bytes and numbers raise `ParseError`; an unknown compression wrapper, an external-file stream, an unsupported stream filter and native grammar the reader does not support raise `UnsupportedFeatureError`; native data larger than `options.maxNativeBytes` and groups and clipping groups nested deeper than 128 levels in the native data or recovered model, more than 1000 artboards and a line of more than 33,554,432 bytes in the native data raise `ResourceLimitError`, and joined private-data blocks the engine cannot allocate raise it with reason `allocation-failed`, an operation of the read past `options.maxProcessedBytes` or `options.maxHeldBytes` raises it with reason `max-processed-bytes` or `max-held-bytes`, and `options.shouldStop` returning true raises it with reason `stopped`; and an `options.zstandard` that is not a function or returns something other than a `Uint8Array`, an `options.maxNativeBytes` that is not a non-negative safe integer, an `options.unsupportedContent` other than `'skip'` and `'refuse'`, or an `options.maxProcessedBytes`, `options.maxHeldBytes` or `options.shouldStop` that `loadDocument` of `@pdfwright/core` refuses raises `InvalidArgumentError`. Native content the model cannot hold is left out of `document` and counted in `skipped`, or refused under `options.unsupportedContent: 'refuse'`.
 */
export const readIllustratorPdf = (pdf: Uint8Array | ReadonlyArray<Uint8Array>, options: ReadIllustratorPdfOptions): IllustratorPdfContents => {
  const supplied: unknown = options;
  if (typeof supplied !== 'object' || supplied === null) {
    throw new InvalidArgumentError('readIllustratorPdf: options must be an object', undefined, 'options');
  }
  if ('zstandard' in supplied && supplied.zstandard !== undefined && typeof supplied.zstandard !== 'function') {
    throw new InvalidArgumentError('readIllustratorPdf: options.zstandard must be a Zstandard frame decoder', undefined, 'options.zstandard');
  }
  const unsupportedContent: unknown = 'unsupportedContent' in supplied ? supplied.unsupportedContent : undefined;
  if (unsupportedContent !== undefined && unsupportedContent !== 'skip' && unsupportedContent !== 'refuse') {
    throw new InvalidArgumentError("readIllustratorPdf: options.unsupportedContent must be 'skip' or 'refuse'", undefined, 'options.unsupportedContent');
  }
  // Only these limits reach the load, so that no other load option an untyped caller passes changes how the PDF is read.
  const { shouldStop } = options;
  const maxProcessedBytes = limit(options.maxProcessedBytes, 'maxProcessedBytes', 'readIllustratorPdf', 0);
  // The load takes Infinity for a bound it does not hold what it reads to.
  const maxHeldBytes =
    options.maxHeldBytes === Number.POSITIVE_INFINITY ? options.maxHeldBytes : limit(options.maxHeldBytes, 'maxHeldBytes', 'readIllustratorPdf', 0);
  const load: ContainerLoadOptions = {
    ...(maxProcessedBytes === undefined ? null : { maxProcessedBytes }),
    ...(shouldStop === undefined ? null : { shouldStop }),
    ...(maxHeldBytes === undefined ? null : { maxHeldBytes }),
  };
  const { facts, read } = readIllustratorPdfParts(pdf, options.zstandard, options.maxNativeBytes, options.unsupportedContent, load);
  return {
    document: read.document,
    skipped: read.skipped,
    nativeOrigin: read.nativeOrigin,
    header: read.header,
    native: facts.native,
    lastModified: { page: facts.pageDate, application: facts.applicationDate },
    privateDataKeys: facts.privateKeys,
    blockLengths: facts.blockLengths,
    privateDataHeader: facts.privateDataHeader,
    compression: facts.compression,
  };
};
