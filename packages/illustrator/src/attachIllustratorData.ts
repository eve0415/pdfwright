import type { IllustratorDocument } from './model/illustratorDocument.ts';
import type { LoadedDocument, LoadedPage, PdfReference } from '@pdfwright/core';
import type { DeflateOptions } from '@pdfwright/core/codec';

import { InvalidArgumentError, ParseError, PdfDictionaryEntries, pdfDateString, pdfDictionary, pdfName, pdfString } from '@pdfwright/core';

import { addContainerObjects, compatibility17Content } from './container/privateData.ts';
import { requireLoaded } from './convert/convertOptions.ts';
import { IllustratorUnsupportedFeatureError } from './error/illustratorUnsupportedFeatureError.ts';
import { IllustratorValidationError } from './error/illustratorValidationError.ts';
import { matchesArtboard, pageTrimSize } from './model/artboardPages.ts';
import { prepareDocument } from './model/prepareDocument.ts';
import { createRasterPlaneStore } from './model/rasterPlanes.ts';
import { writeNativeCopy } from './native/writeNative.ts';

/** Options for `attachIllustratorData`. */
export interface AttachIllustratorDataOptions {
  /** ASCII Creator comment in the native header; `Adobe Illustrator(R) 17.0` by default, as the form of compatibility 17 writes. */
  readonly creator?: string;
  /** Deflate level, 0 to 9, of the native copy's text and of the raster planes the call compresses from arrays; 6 by default. An ImagePlane keeps its run when its samples already have the native packing. */
  readonly level?: DeflateOptions['level'];
}

/** What `attachIllustratorData` gives back. */
export interface AttachIllustratorDataResult {
  /** 16 bytes, the MD5 digest of the native copy, with its layers counted as their own MD5 digest and in it each raster plane counted as the MD5 digest of its samples, or, for a plane made with `md5: false`, of its Adler-32 checksum and byte length (RFC 1950, 2.2), for the second string of the file identifier (ISO 32000-1:2008, 14.4). */
  readonly digest: Uint8Array<ArrayBuffer>;
}

const LEVELS = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9] as const;

const key = (name: string): Uint8Array => pdfName(name).bytes;

// The streams the latest call added to each document, the only objects a later call on the same document deletes.
const addedStreams = new WeakMap<LoadedDocument, ReadonlyArray<PdfReference>>();

interface CheckedOptions {
  readonly creator?: string;
  readonly level?: DeflateOptions['level'];
}

// Unknown keys are ignored, as writeIllustratorPdf ignores them.
const checkOptions = (options: unknown): CheckedOptions => {
  if (options === undefined) {
    return {};
  }
  if (typeof options !== 'object' || options === null) {
    throw new InvalidArgumentError('attachIllustratorData: options must be an object', undefined, 'options');
  }
  const level: unknown = 'level' in options ? options.level : undefined;
  const checkedLevel = LEVELS.find(candidate => candidate === level);
  if (level !== undefined && checkedLevel === undefined) {
    throw new InvalidArgumentError('attachIllustratorData: level must be from 0 to 9', undefined, 'options.level');
  }
  const creator: unknown = 'creator' in options ? options.creator : undefined;
  // The rule writeHeader applies, checked here so that the options are refused before the model is read.
  if (creator !== undefined && (typeof creator !== 'string' || /[^ -~]/u.test(creator))) {
    throw new InvalidArgumentError('attachIllustratorData: creator requires printable ASCII', undefined, 'options.creator');
  }
  return { ...(creator === undefined ? null : { creator }), ...(checkedLevel === undefined ? null : { level: checkedLevel }) };
};

interface PieceInfo {
  readonly entries: PdfDictionaryEntries;
  /** The object the page's PieceInfo names, or undefined when the dictionary is direct or absent. */
  readonly reference: PdfReference | undefined;
}

// ISO 32000-1:2008, 14.5 and 7.7.3.3, Table 30: PieceInfo is a dictionary, direct or indirect; 7.3.10: a reference to an object that does not exist is null, so null and such a reference are no PieceInfo.
// A PieceInfo that names the page itself or the page's resource dictionary, its own or inherited (7.7.3.4), is not a page-piece dictionary of its own, and writing the Illustrator entry into it would change the page.
const readPieceInfo = (document: LoadedDocument, page: LoadedPage, pageEntries: PdfDictionaryEntries): PieceInfo => {
  const value = pageEntries.get(key('PieceInfo'));
  if (value?.kind === 'reference') {
    const resources = page.resourcesEntry().value;
    if (value.objectNumber === page.reference.objectNumber || (resources?.kind === 'reference' && value.objectNumber === resources.objectNumber)) {
      throw new ParseError('the page PieceInfo is the page or its resources', 0);
    }
  }
  const object = value?.kind === 'reference' ? document.get(value) : value;
  if (object === undefined || object.kind === 'null') {
    return { entries: new PdfDictionaryEntries(), reference: undefined };
  }
  if (object.kind !== 'dictionary') {
    throw new ParseError('the page PieceInfo is not a dictionary', 0);
  }
  return { entries: object.entries, reference: value?.kind === 'reference' ? value : undefined };
};

/**
 * Writes the Illustrator-native copy of `model` into the page-piece data of the document's only page, in the form of files saved by Illustrator at compatibility 17, and sets the page's `LastModified` to the model's `lastModified`, which the Illustrator entry carries too (ISO 32000-1:2008, 14.5).
 *
 * The native copy accepts linear and centred radial gradients, path and raster transparency, gray rasters and RGB-alternate spot rasters. All rasters may omit alpha.
 * The function draws nothing and reads neither the page's content nor its resources; it reads only the boxes the size check needs, and changes none of them. The caller keeps the page and the artwork the same, since a PDF reader shows the page and Illustrator edits the native copy. A spot whose `nameBytes` are not its name in UTF-8 is recovered by `readIllustratorPdf` only from a page that paints it under those bytes.
 *
 * Every check runs before the document changes, in this order: the options, where a value other than an object or undefined, a `level` that is not an integer from 0 to 9 and a `creator` that is not printable ASCII raise `InvalidArgumentError`; the document, which must be one `loadDocument` returned, or `InvalidArgumentError` with reason `document-handle` is raised; the model, which `IllustratorValidationError` with reason `illustrator-model` refuses as `writeIllustratorPdf` does, with miter limits and dashes judged at ten fractional digits, since no page is drawn; a model of more than one artboard, `IllustratorUnsupportedFeatureError` with reason `illustrator-artboards`; a document of other than one page, `IllustratorValidationError` with reason `illustrator-page-count`; a page whose TrimBox, reduced to its MediaBox and scaled by its UserUnit, differs from the artboard by more than 0.005 pt on a side, `IllustratorValidationError` with reason `illustrator-page-size`; and a page PieceInfo that is not a dictionary, or that names the page or its resource dictionary, its own or inherited, `ParseError`. Unknown option keys are ignored.
 *
 * The Illustrator entry of the page's PieceInfo is replaced and other applications' entries are kept as written, an indirect PieceInfo keeping its object number. The objects of an earlier entry that came from the source file are left as unreferenced objects, since the page or the document can use them too, so a document loaded, attached and saved in full again and again keeps the earlier copies' objects in each save. The streams an earlier call added to the same `LoadedDocument` are deleted, except any the caller has since deleted or set to an object that is not a stream.
 *
 * The caller saves, and passes `digest` as the second string of the file identifier, `document.save({ fileIdentifier: [first, digest] })`, where `first` is the first string of the `ID` in `document.structure.trailer`, or the digest itself when the source has no `ID` (ISO 32000-1:2008, 14.4).
 */
export const attachIllustratorData = (
  document: LoadedDocument,
  model: IllustratorDocument,
  options?: AttachIllustratorDataOptions,
): AttachIllustratorDataResult => {
  const { creator, level } = checkOptions(options);
  requireLoaded(document, 'attachIllustratorData');
  const prepared = prepareDocument(model, 10);
  const [artboard] = model.artboards;
  if (artboard === undefined || model.artboards.length > 1) {
    throw new IllustratorUnsupportedFeatureError('attaching more than one artboard is unsupported', 'illustrator-artboards');
  }
  if (document.pageCount !== 1) {
    throw new IllustratorValidationError(`the PDF has ${String(document.pageCount)} pages for one artboard`, 'illustrator-page-count');
  }
  const page = document.page(0);
  const [width, height] = pageTrimSize(page);
  if (!matchesArtboard(width, artboard.width) || !matchesArtboard(height, artboard.height)) {
    throw new IllustratorValidationError('the page is not the size of the artboard', 'illustrator-page-size');
  }
  const pageObject = document.get(page.reference);
  if (pageObject.kind !== 'dictionary') {
    throw new ParseError('the page is not a dictionary', 0);
  }
  const pieceInfo = readPieceInfo(document, page, pageObject.entries);
  const deflate = level === undefined ? {} : { level };
  const { writer, metaDataLength } = writeNativeCopy(
    model,
    { compatibility: 'illustrator-17', planes: createRasterPlaneStore(deflate), ...(creator === undefined ? null : { creator }) },
    prepared,
  );
  const content = compatibility17Content({ metaData: writer.prefix(metaDataLength), runs: writer.runs(deflate) });
  const digest = writer.digest();
  const date = pdfString(new TextEncoder().encode(pdfDateString(model.lastModified)));

  // Only now does the document change.
  const added = addContainerObjects(value => document.object(value), content);
  pieceInfo.entries.set(
    key('Illustrator'),
    pdfDictionary(
      new PdfDictionaryEntries([
        [key('LastModified'), date],
        [key('Private'), added.private],
      ]),
    ),
  );
  if (pieceInfo.reference === undefined) {
    pageObject.entries.set(key('PieceInfo'), pdfDictionary(pieceInfo.entries));
  } else {
    document.set(pieceInfo.reference, pdfDictionary(pieceInfo.entries));
  }
  pageObject.entries.set(key('LastModified'), date);
  document.set(page.reference, pageObject);
  // A stream the caller has deleted since reads as null and is left alone, so no delete can throw after the changes above.
  for (const reference of addedStreams.get(document) ?? []) {
    if (document.read(reference, { streamData: 'omit' }).kind === 'stream') {
      document.delete(reference);
    }
  }
  addedStreams.set(document, added.streams);
  return { digest };
};
