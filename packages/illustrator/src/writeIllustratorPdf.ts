import type { IllustratorDocument } from './model/illustratorDocument.ts';
import type { NativeCompatibility } from './native/nativeCompatibility.ts';
import type { NativeOrigin } from './native/nativeOrigin.ts';
import type { NativeCompression } from './zstd/frame.ts';
import type { BufferedSavedPdf, DocumentInfo, SuppliedMetadata } from '@pdfwright/core';

import { saveIllustratorFile } from './writeIllustratorFile.ts';

/** Options for `writeIllustratorPdf`. */
export interface WriteIllustratorPdfOptions {
  /** The form of the native copy and its container, `'pdf'` by default. */
  readonly compatibility?: NativeCompatibility;
  /** Native-data compression or a caller-supplied complete Zstandard frame encoder, for `compatibility` `'pdf'` only. */
  readonly compression?: NativeCompression;
  /** ASCII Creator comment in the native header. */
  readonly creator?: string;
  /** Origin of the native layer copy's coordinates, `'artboard-bottom-left'` by default. The visible page is the same for both. */
  readonly nativeOrigin?: NativeOrigin;
  /** Values for the PDF's document information dictionary, written with an agreeing XMP packet; `modificationDate` defaults to the model's `lastModified`. Without `info` the PDF has neither. */
  readonly info?: DocumentInfo;
  /** A complete XMP packet, as `createDocument` takes one in its own `metadata`, written as given and not checked in place of the one `info` brings, so `InvalidArgumentError` refuses it beside `info`. Properties of a namespace of the caller's own were still in the packet after Illustrator 31.0 had opened and saved a file, while page-piece data of another application was not. */
  readonly metadata?: SuppliedMetadata;
  /** Fractional digits, 0 to 10, for the reals written on the visible page, such as coordinates and spot alternate components; 5 by default. The native copy uses its own number formatting. */
  readonly fractionDigits?: number;
}

/**
 * Saves one PDF page for each artboard with each visible layer as optional content, and the Illustrator-native layer copy in the page-piece data every page names.
 * A document of several artboards raises IllustratorUnsupportedFeatureError with reason `illustrator-artboards` under `nativeOrigin` `'artboard-top-left'`.
 * Use attachIllustratorData for gradients that mix process colours and spots or several spots, non-neutral object transparency, gray rasters and RGB-alternate spot rasters.
 * These raise IllustratorUnsupportedFeatureError with reasons illustrator-gradient, illustrator-object-transparency, illustrator-raster-gray and illustrator-raster-spot-alternate respectively.
 * A shown layer with `printable` `false` raises IllustratorUnsupportedFeatureError with reason `illustrator-layer-print`, because the page cannot mark a layer as not printing; `attachIllustratorData` writes such a layer.
 * Artwork nested deeper than the 28 graphics state levels of a PDF page allow raises IllustratorValidationError with reason `illustrator-page-nesting`: a path can be drawn inside 8 nested groups or 26 nested clipping groups.
 * `toStream()` gives the file in chunks, so that it can be sent on without one array that holds it; leave the chunks unchanged, as `BufferedSavedPdf` describes.
 */
export const saveIllustratorPdf = (model: IllustratorDocument, options: WriteIllustratorPdfOptions = {}): BufferedSavedPdf =>
  saveIllustratorFile(model, options);

/** The bytes `saveIllustratorPdf` saves, joined in one array. */
export const writeIllustratorPdf = (model: IllustratorDocument, options: WriteIllustratorPdfOptions = {}): Uint8Array<ArrayBuffer> =>
  saveIllustratorPdf(model, options).toBytes();
