import type { IllustratorDocument } from './model/illustratorDocument.ts';
import type { AdmittedFeature } from './model/unwrittenFeatures.ts';
import type { WriteNativeOptions } from './native/writeNative.ts';
import type { WriteIllustratorPdfOptions } from './writeIllustratorPdf.ts';
import type { DocumentOptions } from '@pdfwright/core';

import { InvalidArgumentError, ValidationError, createDocument } from '@pdfwright/core';

import { attachPrivateData } from './container/privateData.ts';
import { prepareDocument } from './model/prepareDocument.ts';
import { writeNative } from './native/writeNative.ts';
import { drawPage } from './page/drawPage.ts';

const checkFractionDigits = (fractionDigits: number | undefined): void => {
  if (fractionDigits !== undefined && (!Number.isInteger(fractionDigits) || fractionDigits < 0 || fractionDigits > 10)) {
    throw new InvalidArgumentError('fractionDigits must be an integer from 0 to 10');
  }
};

const documentOptions = (model: IllustratorDocument, options: WriteIllustratorPdfOptions): DocumentOptions => {
  const { info, fractionDigits } = options;
  // ISO 32000-1:2008, 14.3.3, Table 317: ModDate is the date the document was most recently modified, which is the model's lastModified unless the caller says otherwise.
  const dated = info === undefined ? undefined : { ...info, modificationDate: info.modificationDate ?? model.lastModified };
  if (dated === undefined) {
    return fractionDigits === undefined ? {} : { fractionDigits };
  }
  return fractionDigits === undefined ? { info: dated } : { info: dated, fractionDigits };
};

const nativeOptions = (options: WriteIllustratorPdfOptions): WriteNativeOptions => {
  const origin: unknown = options.nativeOrigin;
  if (origin !== undefined && origin !== 'artboard-bottom-left' && origin !== 'artboard-top-left') {
    throw new ValidationError('nativeOrigin must be artboard-bottom-left or artboard-top-left', 'illustrator-model');
  }
  const { creator, nativeOrigin } = options;
  if (creator === undefined) {
    return nativeOrigin === undefined ? {} : { nativeOrigin };
  }
  return nativeOrigin === undefined ? { creator } : { creator, nativeOrigin };
};

/** Writes the PDF `writeIllustratorPdf` writes, refusing every value the writer does not write except the `admitted` ones. */
export const writeIllustratorFile = (
  model: IllustratorDocument,
  options: WriteIllustratorPdfOptions,
  admitted: ReadonlyArray<AdmittedFeature>,
): Uint8Array<ArrayBuffer> => {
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
  checkFractionDigits(fractionDigits);
  const prepared = prepareDocument(model, fractionDigits, admitted);
  const native = writeNative(model, nativeOptions(options), prepared);
  const document = createDocument(documentOptions(model, options));
  const page = drawPage(document, model, prepared);
  attachPrivateData(document, page, { native, lastModified: model.lastModified, options: { compression: options.compression ?? 'zstandard' } });
  return document.save().toBytes();
};
