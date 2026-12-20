import type { IllustratorDocument } from './model/illustratorDocument.ts';
import type { WriteNativeOptions } from './native/writeNative.ts';
import type { WriteIllustratorPdfOptions } from './writeIllustratorPdf.ts';
import type { BufferedSavedPdf, DocumentOptions } from '@pdfwright/core';

import { InvalidArgumentError, UnsupportedFeatureError, ValidationError, createDocument } from '@pdfwright/core';

import { attachCompatibility17Data, attachPrivateData } from './container/privateData.ts';
import { prepareDocument } from './model/prepareDocument.ts';
import { createRasterPlaneStore } from './model/rasterPlanes.ts';
import { writeNative, writeNativeRuns } from './native/writeNative.ts';
import { drawPage } from './page/drawPage.ts';

const checkFractionDigits = (fractionDigits: number | undefined): void => {
  if (fractionDigits !== undefined && (!Number.isInteger(fractionDigits) || fractionDigits < 0 || fractionDigits > 10)) {
    throw new InvalidArgumentError('fractionDigits must be an integer from 0 to 10');
  }
};

const documentOptions = (model: IllustratorDocument, options: WriteIllustratorPdfOptions): DocumentOptions => {
  const { compatibility, info, fractionDigits } = options;
  return {
    // Files saved by Illustrator at compatibility 17 are PDF 1.5, which has everything the page uses: optional content without locked groups (ISO 32000-1:2008, 8.11) and soft-masked images.
    ...(compatibility === 'illustrator-17' ? { version: '1.5' } : null),
    // ISO 32000-1:2008, 14.3.3, Table 317: ModDate is the date the document was most recently modified, which is the model's lastModified unless the caller says otherwise.
    ...(info === undefined ? null : { info: { ...info, modificationDate: info.modificationDate ?? model.lastModified } }),
    ...(fractionDigits === undefined ? null : { fractionDigits }),
  };
};

const nativeOptions = (options: WriteIllustratorPdfOptions): WriteNativeOptions => {
  const origin: unknown = options.nativeOrigin;
  if (origin !== undefined && origin !== 'artboard-bottom-left' && origin !== 'artboard-top-left') {
    throw new ValidationError('nativeOrigin must be artboard-bottom-left or artboard-top-left', 'illustrator-model');
  }
  const { compatibility, creator, nativeOrigin } = options;
  return {
    ...(compatibility === undefined ? null : { compatibility }),
    ...(creator === undefined ? null : { creator }),
    ...(nativeOrigin === undefined ? null : { nativeOrigin }),
  };
};

const checkCompatibility = ({ compatibility, compression }: WriteIllustratorPdfOptions): void => {
  const value: unknown = compatibility;
  if (value !== undefined && value !== 'pdf' && value !== 'illustrator-17') {
    throw new ValidationError('compatibility must be pdf or illustrator-17', 'illustrator-model');
  }
  if (compatibility === 'illustrator-17' && compression !== undefined) {
    throw new ValidationError('compression applies to the pdf compatibility only', 'illustrator-model');
  }
};

// Several artboards are confirmed in Illustrator in the default form alone. No save of several has been compared with the form of compatibility 17, and under a top-left origin the writer's RulerOrigin, from which each artboard's corners are measured, differs from the one Illustrator writes.
const refuseArtboards = (model: IllustratorDocument, { compatibility, nativeOrigin }: WriteIllustratorPdfOptions): void => {
  if (model.artboards.length > 1 && (compatibility === 'illustrator-17' || nativeOrigin === 'artboard-top-left')) {
    throw new UnsupportedFeatureError(
      'writing more than one artboard is unsupported with compatibility illustrator-17 or nativeOrigin artboard-top-left',
      'illustrator-artboards',
    );
  }
};

/** Saves the PDF `saveIllustratorPdf` saves. */
export const saveIllustratorFile = (model: IllustratorDocument, options: WriteIllustratorPdfOptions): BufferedSavedPdf => {
  const { compression, fractionDigits } = options;
  const supplied: unknown = compression;
  if (
    supplied !== undefined &&
    supplied !== 'zstandard' &&
    supplied !== 'zstandard-raw-blocks' &&
    (typeof supplied !== 'object' || supplied === null || !('zstandard' in supplied) || typeof supplied.zstandard !== 'function')
  ) {
    throw new ValidationError('compression must be a supported mode or a Zstandard encoder', 'illustrator-model');
  }
  checkCompatibility(options);
  checkFractionDigits(fractionDigits);
  const prepared = prepareDocument(model, fractionDigits);
  refuseArtboards(model, options);
  const compatibility = options.compatibility ?? 'pdf';
  const planes = createRasterPlaneStore();
  const document = createDocument(documentOptions(model, options));
  const pages = drawPage(document, model, prepared, { planes, compatibility, ...(fractionDigits === undefined ? null : { fractionDigits }) });
  const native = { ...nativeOptions(options), planes };
  const { lastModified } = model;
  if (compatibility === 'illustrator-17') {
    attachCompatibility17Data(document, pages, { native: writeNativeRuns(model, native, prepared), lastModified });
  } else {
    attachPrivateData(document, pages, { native: writeNative(model, native, prepared), lastModified, options: { compression: compression ?? 'zstandard' } });
  }
  return document.save();
};
